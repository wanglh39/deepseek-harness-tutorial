# 第 12 章：mini MCP Server（Part 2 加分）

> **目标**：把 mini-dsh 的工具暴露为 MCP（Model Context Protocol）协议。MCP 是 Anthropic 的开放协议，让任意 LLM 客户端（如 Claude Desktop）能调 mini-dsh 的工具。实现 JSON-RPC over stdio 的 MCP server。
>
> 产出：`mcp-server.ts`（`handleMcpRequest` 纯函数 + stdio 插件），新增 12 个测试。

---

## 1. MCP 协议

MCP (Model Context Protocol) 是 Anthropic 2024 年发布的开放协议。它定义了 LLM 客户端如何与外部工具服务器通信——**让任何 LLM 都能用你的工具**。

通信方式：**JSON-RPC over stdio**（每行一条 JSON-RPC 消息）。

核心方法：

| 方法 | 说明 |
|---|---|
| `initialize` | 握手，交换能力 |
| `tools/list` | 列出可用工具 |
| `tools/call` | 调用工具 |
| `notifications/initialized` | 客户端就绪通知 |

---

## 2. JSON-RPC 格式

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

---

## 3. MCP 工具格式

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

## 4. 设计：纯函数 + 薄 I/O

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

`handleMcpRequest` 是**纯函数**——不碰 I/O，直接测。stdio 插件是薄包装——从 stdin 读、往 stdout 写、调纯函数。这样核心逻辑可单测，I/O 隔离。

---

## 5. 用法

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

## 6. Python 类比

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

## 7. 运行

```sh
pnpm --filter @tutorial/mini-dsh test  # 含 MCP 12 个测试
```

关键测试用例（`test/mcp-server.test.ts`，12 个）：
- **initialize**：返回 capabilities + serverInfo
- **tools/list**：列出工具含 inputSchema、无参数工具默认空 object
- **tools/call**：调用 calc/echo、工具不存在 → error、schema 验证失败 → error、缺 name → INVALID_PARAMS
- **未知方法**：METHOD_NOT_FOUND
- **通知**：无 id → null、notifications/initialized 有 id → 空结果
- **插件构造**：createMcpServerPlugin 返回正确 Plugin 对象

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

**第 13 章：极简 Web UI**——React + Vite 聊天界面，调 mini-dsh 的 HTTP API（第 11 章）。流式渲染助手回复，显示工具调用过程。这是 mini-dsh 的"面子"——让用户有可视化界面。