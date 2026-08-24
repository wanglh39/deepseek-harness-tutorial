# 第 12 章：mini MCP Server（Part 2 加分）

> **目标**：把 mini-dsh 的工具暴露为 MCP（Model Context Protocol）协议。MCP 是 Anthropic 的开放协议，让任意 LLM 客户端（如 Claude Desktop）能调 mini-dsh 的工具。实现 JSON-RPC over stdio 的 MCP server。
>
> 产出：`mcp-server.ts`（`handleMcpRequest` 纯函数 + stdio 插件），新增 12 个测试。

---

## 1. 设计动机：为什么需要 MCP

### 1.1 问题：工具孤岛

你写了一堆好工具（calc、readFile、writeFile...），但只有 mini-dsh 的 agent loop 能用它们。如果你想让 **Claude Desktop**、**Cursor**、或其他 LLM 客户端也能用这些工具——每个客户端都要单独集成，工作量巨大。

```
没有 MCP（工具孤岛）：
  mini-dsh 工具 ──→ 只有 mini-dsh agent 能用
  Claude Desktop ──→ 要单独写集成
  Cursor ──→ 要单独写集成
  其他客户端 ──→ 每个都要单独集成

有 MCP（USB 标准）：
  mini-dsh 工具 ──→ MCP 协议 ──→ 任何 MCP 客户端都能用
                                ├─ Claude Desktop ✅
                                ├─ Cursor ✅
                                └─ 其他 ✅
```

### 1.2 MCP：工具的 USB 标准

MCP（Model Context Protocol）是 Anthropic 2024 年发布的开放协议——**工具的 USB 标准**。你的工具实现 MCP 协议，任何支持 MCP 的客户端都能即插即用：

```
mini-dsh 工具（MCP server）
    ↑ JSON-RPC over stdio
    │
Claude Desktop / Cursor / 任意 MCP 客户端
```

### 1.3 心智模型：USB 标准

MCP 之于工具，就像 USB 之于硬件：

```
USB 标准：
  任何 USB 设备（鼠标、键盘、U盘）→ USB 接口 → 任何电脑能用
  
MCP 标准：
  任何工具（calc、readFile、...）→ MCP 协议 → 任何 LLM 客户端能用
```

实现 MCP 协议后，你的工具不再是"mini-dsh 专属"——Claude Desktop、Cursor 等都能即插即用。

### 1.4 为什么用 stdio 而非 HTTP？

```
HTTP（第 11 章）：
  起 server → 监听端口 → 客户端发 HTTP 请求
  优点：可远程、可多个客户端
  缺点：要管理端口、可能冲突

stdio（MCP）：
  客户端启动 server 进程 → 通过 stdin/stdout 通信
  优点：无端口管理、进程隔离、简单
  缺点：1 对 1（一个客户端一个进程）
```

MCP 选 stdio 因为 LLM 客户端（如 Claude Desktop）通常本地启动 server 进程——不需要远程，stdio 最简单。

---

## 2. MCP 协议

### 2.1 通信方式

**JSON-RPC over stdio**（每行一条 JSON-RPC 消息）：

```
客户端进程的 stdin ←→ server 进程的 stdout
每行一条 JSON 消息，换行分隔
```

### 2.2 核心方法

| 方法 | 说明 | 有响应？ |
|---|---|---|
| `initialize` | 握手，交换能力 | ✅ |
| `tools/list` | 列出可用工具 | ✅ |
| `tools/call` | 调用工具 | ✅ |
| `notifications/initialized` | 客户端就绪通知 | ❌（通知无响应） |

### 2.3 JSON-RPC 格式

**请求**：
```json
{"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
```

**响应**：
```json
{"jsonrpc": "2.0", "id": 1, "result": {"tools": [...]}}
```

**通知**（无 id，无响应）：
```json
{"jsonrpc": "2.0", "method": "notifications/initialized"}
```

**错误**：
```json
{"jsonrpc": "2.0", "id": 1, "error": {"code": -32601, "message": "Method not found"}}
```

### 2.4 MCP 工具格式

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

**格式转换**：
- 内部 `ToolSpec.parameters` → MCP `inputSchema`（重命名）
- 内部 `executeCall` 结果 → MCP `content[0].text`（包装成 content 数组）

**图示：MCP 通信流程**

```
Claude Desktop                    mini-dsh MCP server
──────────────                    ────────────────────
启动子进程 ──→  npx tsx mcp-cli.ts
                    │
                    │  stdin → {"jsonrpc":"2.0","id":1,"method":"initialize"}
                    │         ↓ handleMcpRequest
                    │  stdout ← {"jsonrpc":"2.0","id":1,"result":{capabilities...}}
                    │
                    │  stdin → {"jsonrpc":"2.0","id":2,"method":"tools/list"}
                    │         ↓ registry.specs()
                    │  stdout ← {"jsonrpc":"2.0","id":2,"result":{tools:[calc,echo,...]}}
                    │
用户问"算 1+1" ──→ Claude 选 calc 工具
                    │  stdin → {"method":"tools/call","params":{name:"calc",arguments:{expr:"1+1"}}}
                    │         ↓ registry.executeCall → 2
                    │  stdout ← {"result":{content:[{type:"text",text:"2"}]}}
                    │
Claude 收到 "2" ──→ 回复用户 "1+1=2"
```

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

### 3.1 为什么纯函数 + 薄 I/O？

| 方案 | 问题 |
|---|---|
| 逻辑和 I/O 混在一起 | 测试要真的起进程、管道 stdin/stdout，复杂 |
| **纯函数 + 薄 I/O**（本方案） | ✅ `handleMcpRequest` 不碰 I/O，直接测 |
| | ✅ 传请求对象，断言响应对象——不需要进程 |
| | ✅ I/O 隔离在插件里，核心逻辑可单测 |

这是"可测试性设计"的体现——把业务逻辑和 I/O 分离。

### 3.2 `handleMcpRequest` 逐行讲解

```ts
export async function handleMcpRequest(
  request: JsonRpcRequest,
  registry: ToolRegistry,
): Promise<JsonRpcResponse | null> {
  const { id, method, params } = request

  // 通知（无 id）→ 无响应
  if (id === undefined) {
    return null
  }
```

- `async`——因为 `tools/call` 需要调 `registry.executeCall`（异步）
- 返回 `null`——通知（无 id）不需要响应，返回 null 告诉调用者别写 stdout
- `request` 和 `registry` 都是参数——纯函数，不依赖全局状态

```ts
  try {
    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: '2024-11-05',        // MCP 协议版本
            capabilities: { tools: {} },           // 声明支持 tools 能力
            serverInfo: { name: 'mini-dsh', version: '0.0.0' },
          },
        }
```

- `initialize`——握手，告诉客户端我们支持什么能力
- `capabilities: { tools: {} }`——声明支持 tools（tools/list 和 tools/call）

```ts
      case 'tools/list':
        return {
          jsonrpc: '2.0', id,
          result: {
            tools: registry.specs().map((spec) => ({
              name: spec.name,
              description: spec.description,
              inputSchema: spec.parameters ?? { type: 'object', properties: {} },
            })),
          },
        }
```

- `registry.specs()`——第 7 章的方法，列出有权限的工具
- `inputSchema: spec.parameters`——**格式转换**：内部叫 `parameters`，MCP 叫 `inputSchema`
- `?? { type: 'object', properties: {} }`——无 schema 的工具默认空对象

```ts
      case 'tools/call': {
        const p = params as { name: string; arguments?: unknown }
        if (typeof p?.name !== 'string') {
          return errorResponse(id, MCP_ERRORS.INVALID_PARAMS, 'missing "name" in params')
        }
        const { formatted } = await registry.executeCall({
          id: `mcp-${Date.now()}`,     // 生成唯一 ID
          name: p.name,
          args: p.arguments ?? {},
        })
        return {
          jsonrpc: '2.0', id,
          result: {
            content: [{ type: 'text', text: formatted }],  // MCP content 格式
          },
        }
      }
```

- `registry.executeCall`——第 7 章的统一入口，含 schema 验证 + 权限 + 格式化
- `content: [{ type: 'text', text: formatted }]`——**格式转换**：MCP 要求 content 数组，每项有 type 和 text
- `Date.now()` 生成 ID——MCP 调用没有传 id，自己生成一个给 SessionLog

```ts
      default:
        return errorResponse(id, MCP_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`)
    }
  } catch (err) {
    return errorResponse(id, MCP_ERRORS.INTERNAL_ERROR, (err as Error).message)
  }
}
```

- `default`——未知方法返回 METHOD_NOT_FOUND 错误
- `catch`——executeCall 抛错（如工具不存在、schema 验证失败）时返回 INTERNAL_ERROR

### 3.3 stdio 插件逐行讲解

```ts
export function createMcpServerPlugin(): Plugin {
  return definePlugin(
    'plugin:mcp-server',
    (ctx) => {
      const registry = ctx.consume(ToolRegistryKey)  // 取 ToolRegistry

      const rl = readline.createInterface({
        input: process.stdin,     // 标准输入
        output: process.stdout,   // 标准输出
        terminal: false,          // 非终端模式（不回显输入）
      })
```

- `terminal: false`——不把输入回显到输出，否则会干扰 JSON-RPC 通信
- readline 逐行读 stdin——每行是一条 JSON-RPC 消息

```ts
      rl.on('line', async (line) => {
        try {
          const request = JSON.parse(line) as JsonRpcRequest    // 解析 JSON
          const response = await handleMcpRequest(request, registry)  // 调纯函数
          if (response !== null) {                                // 非通知才写
            process.stdout.write(JSON.stringify(response) + '\n') // 写响应
          }
        } catch {
          process.stdout.write(                                   // JSON 解析失败
            JSON.stringify({
              jsonrpc: '2.0', id: null,
              error: { code: MCP_ERRORS.PARSE_ERROR, message: 'Parse error' },
            }) + '\n',
          )
        }
      })

      ctx.onDispose(() => rl.close())   // 可逆 effect：卸载时关 readline
    },
    ['core/tools'],                      // 依赖 ToolRegistry
  )
}
```

- `rl.on('line', ...)`——每读到一行就处理
- `if (response !== null)`——通知（无 id）返回 null，不写 stdout
- `catch`——JSON 解析失败（客户端发了非法 JSON）返回 PARSE_ERROR
- `ctx.onDispose(() => rl.close())`——**可逆 effect**：插件卸载时关 readline

---

## 4. 用法

### 4.1 作为 MCP server 启动

```ts
import { createMiniDsh, createMcpServerPlugin } from '@tutorial/mini-dsh'

const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY! })
await dsh.host.mount(createMcpServerPlugin())
// mini-dsh 现在作为 MCP server 监听 stdin/stdout
```

### 4.2 在 Claude Desktop 里配置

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
| `inputSchema` | `pydantic` 模型的 `.model_json_schema()` |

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

```
handleMcpRequest 纯函数（10 个）：
  ├─ initialize：返回 capabilities + serverInfo
  ├─ tools/list：列出工具含 inputSchema
  ├─ tools/list：无参数工具默认空 object
  ├─ tools/call：调用 calc → 正确结果
  ├─ tools/call：调用 echo → 正确结果
  ├─ tools/call：工具不存在 → error
  ├─ tools/call：schema 验证失败 → error
  ├─ 未知方法 → METHOD_NOT_FOUND
  ├─ 通知（无 id）→ null
  └─ notifications/initialized 有 id → 空结果

插件构造（2 个）：
  ├─ createMcpServerPlugin 返回正确 Plugin 对象
  └─ requires 声明 core/tools
```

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

```
HTTP API（第 11 章）：
  起 HTTP server → 监听端口 → Python/Web 通过 HTTP 调
  面向：应用代码（Python SDK、Web UI）

MCP（第 12 章）：
  通过 stdio 通信 → LLM 客户端通过子进程调
  面向：LLM 客户端（Claude Desktop、Cursor）
```

两者都是"把 mini-dsh 工具暴露出去"，但面向不同消费者：HTTP 面向应用代码，MCP 面向 LLM 客户端。

### Q3: 一个 mini-dsh 实例能同时挂 HTTP server 和 MCP server 吗？

能。两者是不同插件，可以同时 mount。HTTP server 监听端口，MCP server 监听 stdin/stdout，互不干扰。

### Q4: MCP 的 `inputSchema` 和内部 `ToolSpec.parameters` 一样吗？

结构一样（都是 JSON Schema），但字段名不同：内部叫 `parameters`，MCP 叫 `inputSchema`。格式转换层负责重命名。

```ts
// 内部格式
{ name: 'calc', parameters: { type: 'object', ... } }

// MCP 格式
{ name: 'calc', inputSchema: { type: 'object', ... } }
//                    ↑ 重命名
```

### Q5: 为什么 `handleMcpRequest` 是 async？

因为 `tools/call` 需要调 `registry.executeCall`——工具 handler 是异步的（可能读文件、调 API）。`initialize` 和 `tools/list` 本身是同步的，但统一用 async 简化接口。

### Q6: MCP 错误码是什么意思？

```ts
MCP_ERRORS = {
  PARSE_ERROR: -32700,        // JSON 解析失败
  INVALID_REQUEST: -32600,    // 不是合法的 JSON-RPC 请求
  METHOD_NOT_FOUND: -32601,   // 方法不存在（如调了 "foo/bar"）
  INVALID_PARAMS: -32602,     // 参数不合法（如缺 name）
  INTERNAL_ERROR: -32603,     // 内部错误（如工具执行失败）
}
```

这些是 JSON-RPC 2.0 规范定义的标准错误码——和 XML-RPC 的错误码一脉相承。

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 万物皆插件 | MCP server 是插件 | dsh 的 MCP server 包 |
| 可逆 effect | unmount 关 readline | install/unmount 对称 |
| 纯函数 + 薄 I/O | handleMcpRequest 可单测 | 可测试性设计 |
| 协议适配 | 内部 ToolSpec → MCP inputSchema | 适配器模式 |
| 开放生态 | 任何 MCP 客户端能调 | dsh 的 MCP 集成 |
| 零依赖 | 原生 readline + JSON | 教学项目原则 |

---

## 8.5 补充：MCP 协议深入

### JSON-RPC 2.0 规范要点

MCP 基于 JSON-RPC 2.0。理解几个关键规范点：

**请求 vs 通知**：
```
请求（有 id，必须有响应）：
  {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
  → {"jsonrpc": "2.0", "id": 1, "result": {...}}

通知（无 id，无响应）：
  {"jsonrpc": "2.0", "method": "notifications/initialized"}
  → （不回复）
```

`id` 的存在与否区分请求和通知。mini-dsh 的 `handleMcpRequest` 用 `if (id === undefined) return null` 处理——返回 null 告诉 stdio 层别写 stdout。

**id 的类型**：
```ts
id?: number | string  // 可以是数字或字符串
```

有些客户端用字符串 id（如 UUID），有些用递增数字。mini-dsh 两种都支持（`id?: number | string`）。

**批量请求**（JSON-RPC 2.0 支持，但 MCP 不用）：
```json
[
  {"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
  {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {...}}
]
```

MCP 协议规定每行一条消息，不支持批量——简化实现。

### MCP 工具格式 vs 内部格式 vs OpenAI 格式

三种格式对比：

```
内部 ToolSpec（Ch 06-07）：
  { name: 'calc', description: '...', parameters: { type: 'object', ... } }

MCP 格式（Ch 12）：
  { name: 'calc', description: '...', inputSchema: { type: 'object', ... } }
  //                                    ↑ 重命名 parameters → inputSchema

OpenAI/DeepSeek 格式（Ch 08）：
  { type: 'function', function: { name: 'calc', description: '...', parameters: {...} } }
  //                    ↑ 包一层 function
```

每种格式都做了微调——适配器模式（Ch 05/08）的核心就是隔离这些差异。

### MCP content 格式

工具调用的返回值在 MCP 里包装成 `content` 数组：

```json
{
  "content": [
    { "type": "text", "text": "1035" }
  ]
}
```

为什么是数组？因为 MCP 支持多种内容类型——text、image、resource。mini-dsh 只用 text，但格式上预留了扩展空间：

```
content: [
  { type: 'text', text: '计算结果：' },
  { type: 'text', text: '1035' },
  // 未来可加：{ type: 'image', data: 'base64...' }
]
```

### initialize 握手详解

```
客户端 → server: initialize 请求
  { method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {...} } }

server → 客户端: initialize 响应
  { result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mini-dsh', version: '0.0.0' } } }

客户端 → server: initialized 通知
  { method: 'notifications/initialized' }
  // 无响应，表示握手完成
```

握手过程交换双方的能力（capabilities）——客户端告诉 server 它支持什么，server 告诉客户端它支持什么。mini-dsh 声明 `capabilities: { tools: {} }`——只支持 tools 能力。

### stdio 通信的细节

```
客户端进程                    server 进程（mini-dsh）
──────────                    ─────────────────────
  stdin  ──────────────────→  stdout（server 读这里）
  stdout ←──────────────────  stdin（server 写这里）
```

等等，方向反了？实际上：
- 客户端往 server 的 **stdin** 写请求
- 客户端从 server 的 **stdout** 读响应

在 mini-dsh 的 MCP 插件里：
```ts
const rl = readline.createInterface({
  input: process.stdin,    // 读客户端发来的请求
  output: process.stdout,  // （terminal: false 时不回显）
  terminal: false,
})
rl.on('line', (line) => {
  // 处理请求
  process.stdout.write(JSON.stringify(response) + '\n')  // 往 stdout 写响应
})
```

### Q7: 为什么 `terminal: false`？

`terminal: true`（默认）时，readline 会把输入回显到 output——这在终端交互时有用（你打字能看到），但在 JSON-RPC 通信时会干扰：每收到一行请求，都会把请求回显到 stdout，客户端会收到多余的文本。`terminal: false` 关闭回显，保证 stdout 只有响应。

### Q8: MCP server 能同时处理多个请求吗？

`rl.on('line', async (line) => { ... })` 的回调是 async 的——如果客户端快速发多条请求，多个回调可能并发执行。但 mini-dsh 的 ToolRegistry 不是并发安全的（共享状态）。MCP 协议规定客户端应等上一个响应再发下一个——所以实践中不会并发。

### Q9: 如何调试 MCP 通信？

用 `echo` 管道手动发请求：

```sh
# 列工具
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | npx tsx mcp-cli.ts

# 调用 calc
echo '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"calc","arguments":{"expr":"1+1"}}}' | npx tsx mcp-cli.ts

# 未知方法（看错误响应）
echo '{"jsonrpc":"2.0","id":3,"method":"foo/bar","params":{}}' | npx tsx mcp-cli.ts
```

### Q10: MCP 协议版本是什么？

mini-dsh 用 `2024-11-05` 版本——这是 MCP 的第一个正式版本。Anthropic 可能会发布新版本，但 JSON-RPC 基础不变。`initialize` 握手时交换 `protocolVersion` 确保双方兼容。

### Q11: MCP server 和 HTTP server 能同时挂吗？

能——两者是不同插件，可同时 mount。HTTP server 监听端口，MCP server 监听 stdin/stdout，互不干扰。一个 mini-dsh 实例可以同时服务 Python SDK（HTTP）和 Claude Desktop（MCP）。

### Q12: MCP 支持资源（resources）和提示（prompts）吗？

MCP 协议有三种能力：tools、resources、prompts。mini-dsh 只实现了 tools——最常用的能力。resources（如文件内容暴露）和 prompts（如预设提示模板）是 MCP 的扩展，mini-dsh 简化了。

### Q13: 为什么 MCP 用 stdio 而非 Unix socket？

stdio 更简单——不需要路径、端口管理。客户端启动 server 进程，stdin/stdout 自动连接。Unix socket 需要路径管理、权限控制。MCP 选 stdio 因为 LLM 客户端通常本地启动 server——stdio 最简单。

### Q14: MCP 和 HTTP API 有什么区别？

| 方面 | HTTP API（第 11 章） | MCP server（本章） |
|---|---|---|
| 传输 | HTTP + JSON | stdio + JSON-RPC |
| 调用方 | Python SDK / Web UI | Claude Desktop / 其他 LLM 客户端 |
| 发现 | 硬编码端点 | `tools/list` 动态发现 |
| 握手 | 无 | `initialize` 握手 |
| 生命周期 | server 长驻 | client 启动/关闭 server 进程 |

两者暴露同一个 ToolRegistry——不同协议适配不同消费者。

### Q15: MCP server 能暴露非工具能力吗？

MCP 协议有三种能力：tools、resources、prompts。mini-dsh 只实现 tools。resources 可以暴露 session log（让客户端读历史），prompts 可以暴露预设模板（如"代码审查"提示词）。mini-dsh 简化了——tools 是最常用的能力。

### MCP 的生态意义

MCP 是 Anthropic 2024 年发布的开放协议——目标是让 LLM 客户端（Claude Desktop、Cursor 等）能统一调用外部工具。之前每个客户端有自己的工具格式，工具开发者要为每个客户端写适配。MCP 统一了接口——写一个 MCP server，所有支持 MCP 的客户端都能用。

mini-dsh 的 MCP server 让 mini-dsh 的工具能被 Claude Desktop 调用——这就是"接入生态"的价值。虽然 mini-dsh 是教学项目，但它的 MCP server 是协议兼容的，真的能和 Claude Desktop 对话。

### JSON-RPC 的简洁性

MCP 用 JSON-RPC 2.0——一个极简的 RPC 协议：

```json
// 请求
{"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
// 响应
{"jsonrpc": "2.0", "id": 1, "result": { "tools": [...] }}
// 错误
{"jsonrpc": "2.0", "id": 1, "error": { "code": -32601, "message": "Method not found" }}
```

四个字段：`jsonrpc`（版本）、`id`（请求ID）、`method`/`params`（方法+参数）、`result`/`error`（结果或错误）。比 REST API 更简单——没有 HTTP 方法、URL 路径、状态码。

---

## 9. 下一章预告

**第 13 章：极简 Web UI**——单 HTML 文件聊天界面，调 mini-dsh 的 HTTP API（第 11 章）。显示聊天消息 + 事件流 + 工具列表。
