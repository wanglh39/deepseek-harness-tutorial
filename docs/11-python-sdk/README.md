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
| Python 原生重写 | 无跨语言开销 | 重复实现、维护两份 |

教学项目选 HTTP——最简单、零依赖、够用。真实 dsh 的 Python SDK 也走 HTTP。

### 1.2 心智模型：外卖窗口

把 HTTP server 想象成 mini-dsh 开的"外卖窗口"：

```
Python 客户（你）              mini-dsh 厨房（TypeScript）
─────────────                ──────────────────────────

client.chat("你好")           http-server 插件（外卖窗口）
    │                             │
    ├─ HTTP POST /chat ──────────→│
    │  { message: "你好" }        │
    │                             ├─ AgentLoop.turn("你好")
    │                             │    ↓
    │                             │  LLM → 工具 → LLM → 回复
    │                             │    ↓
    │  { reply: "你好！我是..." } │
    ├─ HTTP 200 ←─────────────────│
    │                             │
    ▼                             ▼
  "你好！我是..."             SessionLog 记录全过程
```

Python 端只发 HTTP 请求，不知道 mini-dsh 内部结构。TypeScript 端起 HTTP server，把请求转给 AgentLoop/SessionLog/ToolRegistry。**前后端通过 HTTP 解耦**。

### 1.3 HTTP server 本身是插件

HTTP server 不是一个"特殊组件"——它是一个**插件**（第 1 章"万物皆插件"的延续）。install 时起服务，unmount 时关服务（可逆 effect）。这让你能动态挂载/卸载 HTTP 能力。

```ts
// 挂载 HTTP 能力
await dsh.host.mount(createHttpServerPlugin({ port: 3000 }))
// 现在 http://localhost:3000 可用

// 卸载（可逆 effect）
dsh.host.unmount('plugin:http-server')
// 端口自动释放，server 关闭
```

---

## 2. HTTP API

| 方法 | 路径 | 请求 | 响应 | 说明 |
|---|---|---|---|---|
| GET | `/health` | — | `{ ok: true }` | 健康检查 |
| POST | `/chat` | `{ message: string }` | `{ reply: string }` | 基本对话 |
| POST | `/chat/log` | `{ message: string }` | `{ reply, events: SessionEvent[] }` | 对话 + 返回事件日志 |
| GET | `/tools` | — | `{ tools: ToolSpec[] }` | 列出已注册工具 |

带 CORS 头，外部网页也能调。

**图示：请求-响应流程**

```
POST /chat  { "message": "算 1+1" }
    │
    ▼
http-server 插件
    │  解析 body → { message: "算 1+1" }
    │
    ▼
AgentLoop.turn("算 1+1")
    │
    ├─ Step 1: LLM → "调用 calc(expr='1+1')"
    │           toolRegistry.executeCall → 2
    ├─ Step 2: LLM → "1+1=2"
    │
    ▼
{ "reply": "1+1=2" }
    │
    ▼
HTTP 200  { "reply": "1+1=2" }
```

---

## 3. HTTP Server 插件

### 3.1 用法

```ts
import { createMiniDsh, createHttpServerPlugin } from '@tutorial/mini-dsh'

const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY! })
await dsh.host.mount(createHttpServerPlugin({ port: 3000 }))
// HTTP server on http://localhost:3000
```

- 零依赖：用 Node.js 原生 `http` 模块
- 可逆 effect：`unmount('plugin:http-server')` 自动关服务
- 依赖 `core/agent-loop`：需要 AgentLoop 处理对话

### 3.2 逐行讲解

```ts
export function createHttpServerPlugin(options: HttpServerOptions): Plugin {
  const { port, host = 'localhost' } = options

  return definePlugin(
    'plugin:http-server',
    (ctx) => {
      // 1. 取出依赖的服务
      const loop = ctx.consume(AgentLoopKey)        // Ch 06: AgentLoop
      const log = ctx.consume(SessionLogKey)        // Ch 04: SessionLog
      const registry = ctx.consume(ToolRegistryKey) // Ch 07: ToolRegistry
```

- `ctx.consume(Key)`——从 context 取出服务实例。这些服务由其他插件 provide
- 三个服务分别来自第 4、6、7 章的插件——这就是"组合"

```ts
      // 2. 创建 HTTP server
      const server = http.createServer(async (req, res) => {
        // CORS 头
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
        if (req.method === 'OPTIONS') {           // CORS 预检
          res.writeHead(204)
          res.end()
          return
        }
```

- `Access-Control-Allow-Origin: *`——允许任何来源跨域访问（第 13 章 Web UI 需要）
- `OPTIONS` 预检——浏览器发 CORS 请求前先发 OPTIONS，直接返回 204

```ts
        const url = req.url ?? '/'
        const method = req.method ?? 'GET'

        try {
          // 路由：GET /health
          if (method === 'GET' && url === '/health') {
            sendJson(res, 200, { ok: true })
            return
          }

          // 路由：GET /tools
          if (method === 'GET' && url === '/tools') {
            sendJson(res, 200, { tools: registry.specs() })
            return
          }
```

- 手动路由——不引入 Express 等框架，保持零依赖
- `registry.specs()`——第 7 章的方法，列出有权限的工具规格

```ts
          // 路由：POST /chat
          if (method === 'POST' && url === '/chat') {
            const body = await readBody(req)       // 读请求体
            const { message } = JSON.parse(body) as { message: string }
            if (typeof message !== 'string') {     // 参数验证
              sendJson(res, 400, { error: 'missing "message" field' })
              return
            }
            const reply = await loop.turn(message) // 调 AgentLoop
            sendJson(res, 200, { reply })
            return
          }
```

- `readBody(req)`——异步读取请求体（HTTP body 是流式的，要等 'end' 事件）
- `loop.turn(message)`——调用第 6 章的 AgentLoop，跑完整对话
- `typeof message !== 'string'`——手动参数验证，不合法返回 400

```ts
          // 404
          sendJson(res, 404, { error: `not found: ${method} ${url}` })
        } catch (err) {
          sendJson(res, 500, { error: (err as Error).message })  // 500 错误
        }
      })

      server.listen(port, host)                     // 3. 启动服务
      ctx.onDispose(() => { server.close() })       // 4. 回滚时关服务
    },
    ['core/agent-loop'],                            // requires
  )
}
```

- `server.listen(port, host)`——开始监听端口
- `ctx.onDispose(() => server.close())`——**可逆 effect**：插件卸载时自动关服务
- `['core/agent-loop']`——声明依赖，host.boot 拓扑排序保证 agent-loop 先装

### 3.3 辅助函数

```ts
function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })  // 逐块拼接
    req.on('end', () => resolve(body))             // 完成时 resolve
    req.on('error', reject)                        // 错误时 reject
  })
}
```

- `sendJson`——统一 JSON 响应，设置 Content-Type
- `readBody`——把流式 body 读成字符串。用 Promise 包装事件监听——这是 Node.js 流的常见模式

---

## 4. Python SDK

### 4.1 用法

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

### 4.2 Python SDK 逐行实现

```python
import json
import urllib.request

class MiniDshClient:
    def __init__(self, base_url: str, timeout: int = 30):
        self.base_url = base_url.rstrip('/')  # 去掉尾部斜杠
        self.timeout = timeout
```

- `rstrip('/')`——统一 URL 格式，避免 `http://localhost:3000//chat` 双斜杠
- `timeout`——HTTP 超时，默认 30 秒

```python
    def _post(self, path: str, data: dict) -> dict:
        body = json.dumps(data).encode('utf-8')   # dict → JSON bytes
        req = urllib.request.Request(
            f"{self.base_url}{path}",              # URL
            body,                                  # 请求体
            {'Content-Type': 'application/json'}   # 头
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return json.loads(resp.read())         # 响应 JSON → dict
```

- `_post`——内部方法，发 POST 请求
- `json.dumps(data).encode('utf-8')`——dict → JSON 字符串 → bytes
- `urlopen`——发请求，`with` 确保响应资源释放
- `json.loads(resp.read())`——响应体 bytes → JSON → dict

```python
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

每个公开方法对应一个 HTTP API 端点——极简封装。

**图示：Python SDK ↔ HTTP API ↔ mini-dsh 的对应**

```
Python SDK 方法         HTTP 请求              mini-dsh 内部
──────────────         ──────────            ─────────────
client.chat(msg)       POST /chat            AgentLoop.turn(msg)
  → str                { message }           → reply
                       → { reply }

client.chat_with_log   POST /chat/log        AgentLoop.turn(msg)
  → { reply, events }  { message }           → reply + SessionLog.events
                       → { reply, events }

client.tools()         GET /tools            ToolRegistry.specs()
  → list               → { tools }

client.health()        GET /health           (无)
  → bool               → { ok: true }
```

---

## 5. 运行

### 5.1 启动 HTTP server

```sh
# 在项目根目录
npx tsx -e "
  const { createMiniDsh, createHttpServerPlugin } = await import('./packages/mini-dsh/src/index.ts');
  const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY });
  await dsh.host.mount(createHttpServerPlugin({ port: 3000 }));
  console.log('Server on http://localhost:3000');
"
```

### 5.2 Python 端

```sh
cd packages/python-sdk
python example.py
```

### 5.3 测试

```sh
pnpm --filter @tutorial/mini-dsh test  # 含 HTTP server 8 个测试
```

测试用 mock fetch + 真实 HTTP server（监听随机端口），验证：
- `/health` 返回 `{ ok: true }`
- `/chat` 返回回复
- `/chat/log` 返回回复 + 事件
- `/tools` 返回工具列表
- 404 路由
- 错误处理（500）
- CORS 头
- unmount 后端口释放

---

## 6. 常见陷阱与 FAQ

### Q1: HTTP server 能处理并发请求吗？

Node.js 的 `http.createServer` 是单线程异步的——多个请求并发时共享同一个 AgentLoop/SessionLog。如果 SessionLog 正在处理一个对话，另一个请求的 turn 会交错 append 事件。

mini-dsh 简化了——单用户场景。真实 dsh 每个 session 独立 SessionLog（通过 `ctx.sessions` 管理多 session）。

### Q2: Python SDK 支持流式吗？

不支持。`chat()` 是阻塞调用——等完整回复才返回。要流式需要 WebSocket 或 SSE，mini-dsh 简化了。

### Q3: CORS 是怎么加的？

HTTP server 在每个响应头加 `Access-Control-Allow-Origin: *`。这让浏览器网页能直接调 API（第 13 章 Web UI 就靠这个）。

```
响应头：
  Access-Control-Allow-Origin: *      ← 允许任何来源
  Access-Control-Allow-Methods: GET, POST, OPTIONS
  Access-Control-Allow-Headers: Content-Type
```

### Q4: unmount HTTP server 插件后端口释放吗？

`server.close()` 释放端口。但如果有正在处理的请求，close 会等它们完成。这是 Node.js `http.Server` 的行为。

### Q5: 为什么 Python SDK 用 `urllib` 而非 `requests`？

`requests` 是第三方库（需 `pip install`），`urllib` 是标准库（零依赖）。教学项目坚持零依赖原则。生产环境建议用 `httpx`（支持异步）或 `requests`（更友好）。

### Q6: HTTP server 插件依赖哪些服务？

```ts
['core/agent-loop']  // requires 声明
```

依赖 `core/agent-loop`——但 agent-loop 又依赖 session、tools、llm 等。拓扑排序（第 9 章）保证所有间接依赖先装。HTTP server 的 install 里 `ctx.consume(AgentLoopKey)` 等都能成功取到。

---

## 7. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 万物皆插件 | HTTP server 是插件 | dsh 的 HTTP server 包 |
| 可逆 effect | unmount 关服务 | install/unmount 对称 |
| 语言无关 | HTTP API | dsh 的多语言 SDK |
| 零依赖 | 原生 http + urllib | 教学项目原则 |
| 组合 | consume 三个服务 | 插件组合出新能力 |
| 解耦 | HTTP 协议隔离前后端 | 跨语言通信 |

---

## 6.5 补充：HTTP API 设计深入

### REST API 设计原则

mini-dsh 的 HTTP API 遵循 REST 风格：

```
GET  /health      ← 查询（无副作用，幂等）
GET  /tools       ← 查询（无副作用，幂等）
POST /chat        ← 操作（有副作用，非幂等）
POST /chat/log    ← 操作（有副作用，非幂等）
```

- GET 用于查询——不修改状态，多次调用结果相同（幂等）
- POST 用于操作——可能修改状态（如 SessionLog append），多次调用结果不同

### 请求/响应格式

所有 POST 请求体和响应都是 JSON：

```
请求头：
  Content-Type: application/json

请求体：
  { "message": "你好" }

响应头：
  Content-Type: application/json
  Access-Control-Allow-Origin: *

响应体：
  { "reply": "你好！我是 mini-dsh 助手。" }
```

### 错误处理

```
400 Bad Request     ← 参数不合法（如缺 message 字段）
404 Not Found       ← 路由不匹配
500 Internal Error  ← 服务端异常（如 LLM API 错误）
```

```ts
// 400：参数验证
if (typeof message !== 'string') {
  sendJson(res, 400, { error: 'missing "message" field' })
  return
}

// 404：路由不匹配
sendJson(res, 404, { error: `not found: ${method} ${url}` })

// 500：服务端异常
catch (err) {
  sendJson(res, 500, { error: (err as Error).message })
}
```

### CORS 详解

```
简单请求（GET POST 无自定义头）：
  浏览器直接发请求，server 响应加 CORS 头即可

预检请求（有自定义头、非简单方法）：
  浏览器先发 OPTIONS → server 返回 204 + CORS 头
  → 浏览器再发实际请求
```

mini-dsh 的 CORS 处理：
```ts
res.setHeader('Access-Control-Allow-Origin', '*')        // 允许任何来源
res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')  // 允许的方法
res.setHeader('Access-Control-Allow-Headers', 'Content-Type')        // 允许的头
if (req.method === 'OPTIONS') {  // 预检
  res.writeHead(204)
  res.end()
  return
}
```

### Python SDK 的错误处理

```python
try:
    reply = client.chat("你好")
except urllib.error.URLError as e:
    print(f"网络错误: {e}")
except json.JSONDecodeError as e:
    print(f"响应不是合法 JSON: {e}")
except KeyError as e:
    print(f"响应缺少字段: {e}")
```

SDK 没有内置错误处理——让调用者决定怎么处理。这是"让调用者控制"的设计原则。

### readBody 的流处理模式

```ts
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })  // 逐块拼接
    req.on('end', () => resolve(body))             // 完成时 resolve
    req.on('error', reject)                        // 错误时 reject
  })
}
```

这是 Node.js 流的**标准 Promise 包装模式**：
1. 创建 Promise
2. 监听 'data' 事件逐块收集
3. 监听 'end' 事件 resolve
4. 监听 'error' 事件 reject

在 Python 中等价于：
```python
body = req.read()  # http.server 的 read() 一次性读完
# 或流式：
# chunks = []
# while chunk := req.read(1024):
#     chunks.append(chunk)
# body = b''.join(chunks)
```

### Q7: 为什么 HTTP server 插件不自己注册路由？

mini-dsh 的 HTTP server 插件硬编码了 4 个路由（/health, /chat, /chat/log, /tools）。真实 dsh 用路由表——其他插件可以注册路由：

```ts
// dsh 的方式（mini-dsh 简化了）
ctx.provide(HttpRouteKey, { method: 'GET', path: '/my-api', handler: myHandler })
// HTTP server 插件从 HttpRouteKey 收集所有路由
```

mini-dsh 简化为硬编码——教学聚焦于"HTTP server 是插件"这个理念，而非路由框架。

### Q8: Python SDK 怎么处理超时？

```python
client = MiniDshClient("http://localhost:3000", timeout=10)
# urllib.request.urlopen(req, timeout=10)
# 超过 10 秒抛 urllib.error.URLError
```

`timeout` 传给 `urlopen`——超时抛 `URLError`，调用者 catch。

### Q9: 能用 async Python 调 mini-dsh 吗？

mini-dsh 的 Python SDK 是同步的（用 `urllib`）。要用 async，换 `httpx` 或 `aiohttp`：

```python
import httpx

async def chat_async(message: str) -> str:
    async with httpx.AsyncClient() as client:
        resp = await client.post(f"{base_url}/chat", json={"message": message})
        return resp.json()["reply"]
```

核心 API 不变——只是 HTTP 客户端从 `urllib` 换成 `httpx`。

### Q10: Python SDK 怎么处理大响应？

`urllib.request.urlopen().read()` 一次性读完——大响应占内存。要流式处理用 `httpx` 的 `aiter_bytes()`。mini-dsh 的响应通常不大（几 KB），够用。

### Q11: 能用 Go/Rust/Java 调 mini-dsh 吗？

能——HTTP API 是语言无关的。任何能发 HTTP 请求的语言都能调。写一个 SDK 就是封装 fetch + JSON 序列化。这就是 HTTP API 的优势——语言无关。

### Q12: HTTP server 插件能加自定义路由吗？

mini-dsh 的路由是硬编码的。要加自定义路由，用 `extraPlugins` 传一个插件，在 install 时直接用 `http.createServer` 起另一个 server——或者扩展 http-server 插件支持路由表。教学项目简化了。

### Q13: Python SDK 的 timeout 怎么传？

```python
client = MiniDshClient("http://localhost:3000", timeout=10)
# 传给 urllib.request.urlopen(req, timeout=10)
# 超时抛 urllib.error.URLError
```

---

## 7.5 HTTP API 设计哲学

### 为什么选 HTTP + JSON？

```
方案对比：
  HTTP + JSON  → 语言无关、调试简单、生态成熟 ✅
  gRPC         → 性能好、类型安全，但需要 protobuf 工具链
  WebSocket    → 双向通信，但 mini-dsh 是请求-响应模式
  GraphQL      → 灵活查询，但过度设计
```

mini-dsh 的 HTTP API 是"请求-响应"模式——发一条消息，等一个回复。不需要流式、不需要双向、不需要订阅。HTTP + JSON 最简单、最通用。

### RESTful 还是 RPC？

mini-dsh 的 API 既不是 RESTful 也不是纯 RPC：

```
POST /session          → 创建 session（RESTful 风格）
POST /session/:id/turn → 发消息（RPC 风格——动作而非资源）
GET  /session/:id      → 获取 session（RESTful 风格）
GET  /tools            → 列出工具（RESTful 风格）
```

混合风格——资源用 RESTful（GET/POST 对资源），动作用 RPC（POST /turn）。这是实际项目中最实用的风格——不追求"纯 RESTful"，而是用最直观的 URL。

### 为什么不用 OpenAPI/Swagger？

教学项目简化了。真实 dsh 有 OpenAPI spec——自动生成文档、客户端 SDK、类型定义。mini-dsh 的 API 只有 4 个端点，手写 Python SDK 比维护 OpenAPI spec 更简单。

### Python SDK 的设计取舍

```python
# 同步 API（mini-dsh 的选择）
reply = client.turn("hello")  # 阻塞直到完成

# 异步 API（真实 dsh 可能的选择）
reply = await client.turn("hello")  # 不阻塞，协程
```

mini-dsh 选同步——简单直观，Python 初学者友好。异步需要 `asyncio`，增加复杂度。对于教学项目，同步够用。真实 dsh 的 Python SDK 可能提供同步和异步两套 API。

### 错误处理的哲学

```python
try:
    reply = client.turn("hello")
except MiniDshError as e:
    # 所有 mini-dsh 错误的基类
    print(f"API 错误: {e}")
except urllib.error.URLError as e:
    # 网络错误
    print(f"网络错误: {e}")
```

Python SDK 的错误分两层：`MiniDshError`（API 逻辑错误，如 session 不存在）和 `URLError`（网络错误，如连接拒绝）。这让调用方可以区分"服务端拒绝了"和"连不上服务端"。

### Python SDK 的扩展性

当前 SDK 只有 4 个方法（create_session、turn、get_session、list_tools）。扩展只需加方法：

```python
class MiniDshClient:
    def delete_session(self, session_id: str) -> None:
        url = f"{self.base_url}/session/{session_id}"
        req = urllib.request.Request(url, method='DELETE')
        urllib.request.urlopen(req)
```

HTTP API 加端点，Python SDK 加方法——一一对应。这就是 HTTP API 的好处：**语言无关的接口**，每种语言写一个薄 SDK 就行。

### 从 urllib 到 httpx

```python
# urllib（标准库，同步）
import urllib.request
resp = urllib.request.urlopen(req)

# httpx（第三方，同步+异步）
import httpx
resp = httpx.post(url, json=data)  # 同步
resp = await httpx.AsyncClient().post(url, json=data)  # 异步
```

mini-dsh 用 urllib——零依赖、标准库。真实项目用 httpx——更简洁的 API、连接池、异步支持。切换很简单：把 `urllib.request.urlopen` 换成 `httpx.post`，其余逻辑不变。

---

## 8. 下一章预告

**第 12 章：mini MCP server**——把 mini-dsh 的工具暴露为 MCP（Model Context Protocol）协议。MCP 是 Anthropic 的开放协议，让任意 LLM 客户端能调 mini-dsh 的工具。实现 JSON-RPC over stdio 的 MCP server。
