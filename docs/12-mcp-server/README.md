# 第 12 章：mini MCP Server（Part 2 加分）

> **目标**：把 mini-dsh 的工具暴露为 MCP（Model Context Protocol）协议。MCP 是 Anthropic 的开放协议，让任意 LLM 客户端（如 Claude Desktop）能调 mini-dsh 的工具。实现 JSON-RPC over stdio 的 MCP server。
>
> 产出：`mcp-server.ts`（`handleMcpRequest` 纯函数 + stdio 插件），新增 12 个测试。

---

## 1. 设计动机：为什么需要 MCP

### 1.1 问题：工具孤岛

你写了一堆好工具（calc、readFile、writeFile...），但只有 mini-dsh 的 agent loop 能用它们。如果你想让 **Claude Desktop**、**Cursor**、或其他 LLM 客户端也能用这些工具——每个客户端都要单独集成，工作量巨大。

### 1.2 MCP：工具的 USB 标准

MCP（Model Context Protocol）是 Anthropic 2024 年发布的开放协议——**工具的 USB 标准**。你的工具实现 MCP 协议，任何支持 MCP 的客户端都能即插即用：

```
mini-dsh 工具（MCP server）
    ↑ JSON-RPC over stdio
    │
Claude Desktop / Cursor / 任意 MCP 客户端
```

### 1.3 心智模型

MCP 就像 HTTP 之于 Web——一个标准协议让客户端和服务器解耦。不同的是，MCP 用 **JSON-RPC over stdio**（每行一条 JSON 消息，通过标准输入/输出通信），不需要起 HTTP server。

```
客户端（Claude Desktop）
  │
  ├─ 启动你的 MCP server 进程（npx tsx mcp-cli.ts）
  ├─ 通过 stdin 发 JSON-RPC 请求
  ├─ 从 stdout 读 JSON-RPC 响应
  └─ 调用你的工具
```

---

## 2. MCP 协议

通信方式：**JSON-RPC over stdio**（每行一条 JSON-RPC 消息）。

核心方法：

| 方法 | 说明 |
|---|---|
| `initialize` | 握手，交换能力 |
| `tools/list` | 列出可用工具 |
| `tools/call` | 调用工具 |
| `notifications/initialized` | 客户端就绪通知 |

### JSON-RPC 格式

请求：
```json
{"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
```

响应：
```json
{"jsonrpc": "2.0", "id": 1, "result": {"tools": [...]}}
```

通知（无 id，无响应）：
```json
{"jsonrpc": "2.0", "method": "notifications/initialized"}
```

错误：
```json
{"jsonrpc": "2.0", "id": 1, "error": {"code": -32601, "message": "Method not found"}}
```

### MCP 工具格式

`tools/list` 响应：
```json
{
  "tools": [{
    "name": "calc",
    "description": "算术计算器",
    "inputSchema": { "type": "object", "properties": { "expr": { "type": "string" } }, "required": ["expr"] }
  }]
}
```

`tools/call` 请求 → 响应：
```json
// 请求
{"method": "tools/call", "params": {"name": "calc", "arguments": {"expr": "1+1"}}}

// 响应
{"result": {"content": [{"type": "text", "text": "2"}]}}
```

**格式转换**：内部 `ToolSpec.parameters` → MCP `inputSchema`；内部 `executeCall` 结果 → MCP `content[0].text`。

---

## 3. 设计：纯函数 + 薄 I/O

这是本章的关键设计决策：

```
handleMcpRequest(request, registry)   ← 纯函数，可单测
       │
       ├─ initialize    → capabilities
       ├─ tools/list    → registry.specs() → MCP 格式
       ├─ tools/call     → registry.executeCall() → MCP content
       └─ 未知方法       → error

createMcpServerPlugin()               ← stdio 薄包装
       └─ readline 每行 → JSON.parse → handleMcpRequest → JSON.stringify → stdout
```

**为什么纯函数 + 薄 I/O**：

- `handleMcpRequest` 是**纯函数**——不碰 I/O，直接测（传请求对象，断言响应对象）
- stdio 插件是**薄包装**——从 stdin 读、往 stdout 写、调纯函数
- 核心逻辑可单测，I/O 隔离——不需要真的起进程来测协议逻辑

这是"可测试性设计"的体现——把业务逻辑和 I/O 分离。

---

## 4. 用法

### 作为 MCP server 启动

```ts
import { createMiniDsh, createMcpServerPlugin } from '@tutorial/mini-dsh'

const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY! })
await dsh.host.mount(createMcpServerPlugin())
// mini-dsh 现在作为 MCP server 监听 stdin/stdout
```

### 在 Claude Desktop 里配置

```json
{
  "mcpServers": {
    "mini-dsh": {
      "command": "npx",
      "args": ["tsx", "packages/mini-dsh/src/mcp-cli.ts"]
    }
  }
}
```

配好后，Claude Desktop 能调 mini-dsh 的 calc/echo/readFile 等工具。

---

## 5. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| JSON-RPC | `jsonrpcserver` 库 |
| stdio 通信 | `for line in sys.stdin: handle(json.loads(line))` |
| MCP 协议 | Anthropic 的 `mcp` Python SDK |
| 纯函数 + 薄 I/O | handler 逻辑与传输分离 |

Python 类似实现：

```python
import json, sys
from mcp import Server

server = Server("mini-dsh")

@server.tool("calc", description="计算器")
async def calc(expr: str) -> str:
    return str(eval(expr))

# MCP SDK 处理 stdio
server.run_stdio()
```

我们的实现手动做了 MCP SDK 内部的事——教学目的就是看到协议背后做了什么。

---

## 6. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test  # 含 MCP 12 个测试
```

关键测试用例（12 个）：
- **initialize**：返回 capabilities + serverInfo
- **tools/list**：列出工具含 inputSchema、无参数工具默认空 object
- **tools/call**：调用 calc/echo、工具不存在 → error、schema 验证失败 → error
- **未知方法**：METHOD_NOT_FOUND
- **通知**：无 id → null、notifications/initialized 有 id → 空结果
- **插件构造**：createMcpServerPlugin 返回正确 Plugin 对象

### 调试技巧

**手动测试 MCP**：在终端直接发 JSON-RPC：

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | npx tsx packages/mini-dsh/src/mcp-cli.ts
```

会看到 tools/list 响应。

---

## 7. 常见陷阱与 FAQ

### Q1: MCP server mount 时会创建 readline，干扰 vitest stdin？

是的！MCP server 插件 mount 时会 `process.stdin` readline，在 vitest 环境下会干扰测试输入。所以测试里**只测 `handleMcpRequest` 纯函数**，不 mount 插件。这是"纯函数 + 薄 I/O"设计的好处——核心逻辑不依赖 I/O。

### Q2: MCP 和 HTTP API（第 11 章）有什么区别？

- HTTP API：起 HTTP server，Python/Web 通过 HTTP 调
- MCP：通过 stdio 通信，LLM 客户端（Claude Desktop）通过子进程调

两者都是"把 mini-dsh 工具暴露出去"，但面向不同消费者：HTTP 面向应用代码，MCP 面向 LLM 客户端。

### Q3: 一个 mini-dsh 实例能同时挂 HTTP server 和 MCP server 吗？

能。两者是不同插件，可以同时 mount。HTTP server 监听端口，MCP server 监听 stdin/stdout，互不干扰。

### Q4: MCP 的 `inputSchema` 和内部 `ToolSpec.parameters` 一样吗？

结构一样（都是 JSON Schema），但字段名不同：内部叫 `parameters`，MCP 叫 `inputSchema`。格式转换层负责重命名。

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 万物皆插件 | MCP server 是插件 | dsh 的 MCP server 包 |
| 可逆 effect | unmount 关 readline | install/unmount 对称 |
| 纯函数 + 薄 I/O | handleMcpRequest 可单测 | 可测试性设计 |
| 协议适配 | 内部 ToolSpec → MCP inputSchema | 适配器模式 |
| 开放生态 | 任何 MCP 客户端能调 | dsh 的 MCP 集成 |

---

## 9. 下一章预告

**第 13 章：极简 Web UI**——单 HTML 文件聊天界面，调 mini-dsh 的 HTTP API（第 11 章）。显示聊天消息 + 事件流 + 工具列表。
