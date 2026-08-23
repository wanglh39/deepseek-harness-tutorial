# 第 11 章：Python SDK 接入（Part 2 加分）

> **目标**：让 Python 也能调 mini-dsh。mini-dsh 加 HTTP server 插件（零依赖，原生 `http` 模块），暴露 REST API。Python SDK 用标准库 `urllib`（零依赖）调这些 API。用户是 Python 开发者——这一章让你在 Python 里用 mini-dsh。
>
> 产出：`http-server.ts`（HTTP server 插件），`packages/python-sdk/`（Python SDK），新增 8 个测试。

---

## 1. 架构

```
Python 代码                        mini-dsh (TypeScript)
──────────                        ─────────────────────
MiniDshClient ──HTTP──→  http-server 插件
  .chat(msg)              │
  .tools()                ├─ AgentLoop.turn(msg)
  .health()               ├─ SessionLog.events
                          └─ ToolRegistry.specs()
```

HTTP server 本身是一个**插件**（第 1 章"万物皆插件"的延续）——install 时起服务，unmount 时关服务（可逆 effect）。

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

---

## 5. 为什么是 HTTP 而非直接调 JS

Python 不能直接调 TypeScript。两个选择：

| 方案 | 优点 | 缺点 |
|---|---|---|
| **HTTP API**（本方案） | 简单、语言无关、可远程 | 需起 server、序列化开销 |
| WebSocket / gRPC | 流式、双向 | 复杂、需额外依赖 |

教学项目选 HTTP——最简单、零依赖、够用。真实 dsh 的 Python SDK 也走 HTTP。

---

## 6. 运行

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