# 第 11 章：Python SDK 接入（Part 2 加分）

> **目标**：让 Python 也能调 mini-dsh。mini-dsh 加 HTTP server 插件（零依赖，原生 `http` 模块），暴露 REST API。Python SDK 用标准库 `urllib`（零依赖）调这些 API。用户是 Python 开发者——这一章让你在 Python 里用 mini-dsh。
>
> 产出：`http-server.ts`（HTTP server 插件），`packages/python-sdk/`（Python SDK），新增 8 个测试。

---

## 1. 设计动机：为什么需要 Python SDK

### 1.1 用户的痛点

你是 Python 开发者。前 10 章用 TypeScript 写了 mini-dsh，但你想在**熟悉的 Python 环境**里用它——用 Python 的数据处理、Python 的测试框架、Python 的部署流程。

两个选择：

| 方案 | 优点 | 缺点 |
|---|---|---|
| **HTTP API**（本方案） | 简单、语言无关、可远程 | 需起 server、序列化开销 |
| WebSocket / gRPC | 流式、双向 | 复杂、需额外依赖 |

教学项目选 HTTP——最简单、零依赖、够用。真实 dsh 的 Python SDK 也走 HTTP。

### 1.2 心智模型

```
Python 代码                        mini-dsh (TypeScript)
──────────                        ─────────────────────
MiniDshClient ──HTTP──→  http-server 插件
  .chat(msg)              │
  .tools()                ├─ AgentLoop.turn(msg)
  .health()               ├─ SessionLog.events
                          └─ ToolRegistry.specs()
```

Python 端只发 HTTP 请求，不知道 mini-dsh 内部结构。TypeScript 端起 HTTP server，把请求转给 AgentLoop/SessionLog/ToolRegistry。**前后端通过 HTTP 解耦**。

### 1.3 HTTP server 本身是插件

HTTP server 不是一个"特殊组件"——它是一个**插件**（第 1 章"万物皆插件"的延续）。install 时起服务，unmount 时关服务（可逆 effect）。这让你能动态挂载/卸载 HTTP 能力。

---

## 2. HTTP API

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/health` | — | `{ ok: true }` |
| POST | `/chat` | `{ message: string }` | `{ reply: string }` |
| POST | `/chat/log` | `{ message: string }` | `{ reply, events: SessionEvent[] }` |
| GET | `/tools` | — | `{ tools: ToolSpec[] }` |

带 CORS 头，外部网页也能调。

---

## 3. HTTP Server 插件

```ts
import { createMiniDsh, createHttpServerPlugin } from '@tutorial/mini-dsh'

const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY! })
await dsh.host.mount(createHttpServerPlugin({ port: 3000 }))
// HTTP server on http://localhost:3000
```

- 零依赖：用 Node.js 原生 `http` 模块
- 可逆 effect：`unmount('plugin:http-server')` 自动关服务
- 依赖 `core/agent-loop`：需要 AgentLoop 处理对话

**install 时做了什么**：

```ts
definePlugin('plugin:http-server', (ctx) => {
  const loop = ctx.consume(AgentLoopKey)      // 取 AgentLoop
  const server = http.createServer(handler)    // 起服务
  server.listen(port)
  ctx.onDispose(() => server.close())          // 回滚时关服务
}, ['core/agent-loop'])
```

`ctx.onDispose` 保证插件卸载时 server 自动关闭——可逆 effect。

---

## 4. Python SDK

```python
from mini_dsh import MiniDshClient

client = MiniDshClient("http://localhost:3000")

# 基本对话
reply = client.chat("你好")
print(reply)  # "你好！我是 mini-dsh 助手。"

# 带事件日志
result = client.chat_with_log("算 1+1")
print(result["reply"])  # "2"
for event in result["events"]:
    print(f"  [{event['id']}] {event['type']}")

# 列工具
for tool in client.tools():
    print(f"  {tool['name']}: {tool['description']}")

# 健康检查
print(client.health())  # True
```

- 零依赖：仅用标准库 `urllib`
- `MiniDshClient(base_url, timeout)` 构造
- `chat(message)` / `chat_with_log(message)` / `tools()` / `health()`

### Python SDK 实现（逐行）

```python
import json
import urllib.request

class MiniDshClient:
    def __init__(self, base_url: str, timeout: int = 30):
        self.base_url = base_url.rstrip('/')
        self.timeout = timeout

    def _post(self, path: str, data: dict) -> dict:
        body = json.dumps(data).encode('utf-8')
        req = urllib.request.Request(
            f"{self.base_url}{path}", body,
            {'Content-Type': 'application/json'}
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return json.loads(resp.read())

    def _get(self, path: str) -> dict:
        with urllib.request.urlopen(f"{self.base_url}{path}", timeout=self.timeout) as resp:
            return json.loads(resp.read())

    def chat(self, message: str) -> str:
        return self._post('/chat', {'message': message})['reply']

    def chat_with_log(self, message: str) -> dict:
        return self._post('/chat/log', {'message': message})

    def tools(self) -> list:
        return self._get('/tools')['tools']

    def health(self) -> bool:
        return self._get('/health')['ok']
```

极简——`urllib.request` 发 HTTP，`json` 序列化。零依赖。

---

## 5. 运行

### 启动 HTTP server

```sh
# 在项目根目录
npx tsx -e "
  const { createMiniDsh, createHttpServerPlugin } = await import('./packages/mini-dsh/src/index.ts');
  const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY });
  await dsh.host.mount(createHttpServerPlugin({ port: 3000 }));
  console.log('Server on http://localhost:3000');
"
```

### Python 端

```sh
cd packages/python-sdk
python example.py
```

### 测试

```sh
pnpm --filter @tutorial/mini-dsh test  # 含 HTTP server 8 个测试
```

---

## 6. 常见陷阱与 FAQ

### Q1: HTTP server 能处理并发请求吗？

Node.js 的 `http.createServer` 是单线程异步的——多个请求并发时共享同一个 AgentLoop/SessionLog。如果 SessionLog 正在处理一个对话，另一个请求的 turn 会交错 append 事件。

mini-dsh 简化了——单用户场景。真实 dsh 每个 session 独立 SessionLog（通过 `ctx.sessions` 管理多 session）。

### Q2: Python SDK 支持流式吗？

不支持。`chat()` 是阻塞调用——等完整回复才返回。要流式需要 WebSocket 或 SSE，mini-dsh 简化了。

### Q3: CORS 是怎么加的？

HTTP server 在每个响应头加 `Access-Control-Allow-Origin: *`。这让浏览器网页能直接调 API（第 13 章 Web UI 就靠这个）。

### Q4: unmount HTTP server 插件后端口释放吗？

`server.close()` 释放端口。但如果有正在处理的请求，close 会等它们完成。这是 Node.js `http.Server` 的行为。

---

## 7. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 万物皆插件 | HTTP server 是插件 | dsh 的 HTTP server 包 |
| 可逆 effect | unmount 关服务 | install/unmount 对称 |
| 语言无关 | HTTP API | dsh 的多语言 SDK |
| 零依赖 | 原生 http + urllib | 教学项目原则 |

---

## 8. 下一章预告

**第 12 章：mini MCP server**——把 mini-dsh 的工具暴露为 MCP（Model Context Protocol）协议。MCP 是 Anthropic 的开放协议，让任意 LLM 客户端能调 mini-dsh 的工具。实现 JSON-RPC over stdio 的 MCP server。
