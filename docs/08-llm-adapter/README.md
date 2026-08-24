# 第 8 章：LLM 适配器（接真实 DeepSeek API）

> **目标**：把 mock LLM 换成真实 DeepSeek API。实现 SSE 流式解析、工具调用格式转换（内部 `ToolCall` ↔ OpenAI `function_call`）、错误重试（429/5xx 指数退避）。**agent loop 代码一行不改**——换 `LlmSeam` 的 provider 即可。第 5 章埋下的伏笔兑现。
>
> 产出：`sse-parser.ts`（SSE 流解析器），`deepseek-llm.ts`（格式转换 + provider + 重试），新增 26 个测试。

---

## 1. 设计动机：为什么需要适配器

### 1.1 第 5 章伏笔兑现

第 5 章说"one provider swap changes the whole product"。第 6 章用 mock LLM 跑通了 agent loop。第 8 章只做一件事：

```ts
// 第 6 章：mock provider
await host.mount(createLlmPlugin(createMockLlm([...])))

// 第 8 章：真实 DeepSeek provider
await host.mount(createLlmPlugin(createDeepSeekLlm({ apiKey: 'sk-...' })))
```

**agent loop、session log、tool registry、事件总线——全部不用改。** 换一行 provider，整个 agent 从"假模型"变成"真模型"。这就是 seam 的力量。

### 1.2 心智模型：USB 适配器

不同 LLM API（DeepSeek、OpenAI、Anthropic）格式不同，就像不同国家的电源插头不同。适配器就是 USB 转接头——内部统一用 `Llm` 接口，适配器负责把具体 API 格式转成内部格式。

```
                    ┌─────────────────┐
                    │   agent loop    │
                    │  (只认 Llm 接口) │
                    └────────┬────────┘
                             │
                    ┌────────▼────────┐
                    │   Llm 接口      │  ← 内部统一接口
                    │  chat(msgs,tools)│
                    └────────┬────────┘
              ┌──────────────┼──────────────┐
              │              │              │
     ┌────────▼──────┐ ┌────▼─────┐ ┌──────▼──────┐
     │ DeepSeek 适配器│ │ Mock     │ │ OpenAI 适配器│
     │ (格式转换+重试) │ │ (预设响应)│ │ (格式转换)   │
     └────────┬──────┘ └────┬─────┘ └──────┬──────┘
              │              │              │
     ┌────────▼──────┐ ┌────▼─────┐ ┌──────▼──────┐
     │ DeepSeek API  │ │ 内存数组  │ │ OpenAI API  │
     └───────────────┘ └──────────┘ └─────────────┘
```

agent loop 永远只调 `llm.chat(messages, tools)`——它不知道背后是 DeepSeek 还是 OpenAI 还是 mock。换 provider 就是换转接头。

### 1.3 为什么不直接在 agent loop 里调 API？

你可能会想：直接在 agent loop 里 `fetch('https://api.deepseek.com/...')` 不就行了？四个问题：

| 问题 | 说明 | 适配器怎么解决 |
|---|---|---|
| **格式不匹配** | API 的 `function.arguments` 是 JSON 字符串，内部 `ToolCall.args` 是对象 | 格式转换层 `toApiMessages` / `fromApiMessage` |
| **流式处理** | API 返回 SSE 流（`data: {...}\n\n`），需要解析 | `parseSSE` 异步迭代器 |
| **错误重试** | 429 限流、5xx 服务器错误需要重试 | `fetchWithRetry` 指数退避 |
| **可测试性** | 直接调 API 没法测试（花钱、不可控） | `fetchFn` 注入，测试传 mock |

适配器把这些脏活全包了，agent loop 只管调 `llm.chat(messages, tools)`。

### 1.4 为什么 DeepSeek 兼容 OpenAI 格式？

DeepSeek API 刻意兼容 OpenAI 的 `/v1/chat/completions` 接口——这样现有 OpenAI SDK 生态可以直接用。所以本章的格式转换对 OpenAI 也基本适用。这不是巧合，是 DeepSeek 的生态策略。

---

## 2. DeepSeek API 格式

### 2.1 请求格式

```
POST https://api.deepseek.com/v1/chat/completions
Authorization: Bearer sk-...
Content-Type: application/json

{
  "model": "deepseek-chat",
  "messages": [
    { "role": "user", "content": "1+1=?" },
    { "role": "assistant", "content": "", "tool_calls": [
      { "id": "c1", "type": "function", "function": { "name": "calc", "arguments": "{\"x\":1}" }
    ]},
    { "role": "tool", "tool_call_id": "c1", "content": "2" }
  ],
  "tools": [
    { "type": "function", "function": { "name": "calc", "description": "计算器", "parameters": {...} } }
  ],
  "stream": true
}
```

### 2.2 内部格式 vs API 格式的差异

**关键差异**：API 的 `function.arguments` 是 **JSON 字符串**（`'{"x":1}'`），不是对象。内部 `ToolCall.args` 是对象。格式转换层负责 `JSON.stringify` / `JSON.parse`。

| 字段 | 内部格式 | API 格式 |
|---|---|---|
| 工具调用参数 | `args: { x: 1 }`（对象） | `function.arguments: '{"x":1}'`（字符串） |
| 工具调用结构 | `{ id, name, args }` | `{ id, type: 'function', function: { name, arguments } }` |
| 工具结果消息 | `{ role: 'tool', toolCallId, content }` | `{ role: 'tool', tool_call_id, content }` |
| 工具定义 | `{ name, description, parameters }` | `{ type: 'function', function: { name, description, parameters } }` |

为什么 API 用字符串？因为流式时分片发送，字符串便于逐片拼接：
```
chunk 1: arguments = '{"path":'
chunk 2: arguments = '"/foo"'
chunk 3: arguments = '}'
合并后:   arguments = '{"path":"/foo"}'  → JSON.parse → { path: '/foo' }
```

---

## 3. 三个组件

### 3.1 SSE 流解析器（`sse-parser.ts`）

#### SSE 协议

Server-Sent Events 是服务器向客户端推送数据的协议。格式简单：

```
data: {"choices":[{"delta":{"content":"hel"}}]}\n\n
data: {"choices":[{"delta":{"content":"lo"}}]}\n\n
data: [DONE]\n\n
```

- 每个事件以 `data: ` 开头
- 事件之间用空行 `\n\n` 分隔
- `[DONE]` 标记流结束

#### 解析器接口

```ts
async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncIterable<unknown>
```

把 fetch 的 `response.body`（字节流）转成 JSON 对象的异步迭代器。用 `for await...of` 消费：

```ts
for await (const chunk of parseSSE(resp.body!)) {
  console.log(chunk)  // { choices: [{ delta: { content: '...' } }] }
}
```

#### 图示：SSE 解析全过程

```
字节流（Uint8Array）：
  [100, 97, 116, 97, 58, 32, 123, ...]  ← "data: {...}" 的 UTF-8 字节
            │
            ▼ TextDecoder.decode()
文本流（string）：
  "data: {\"delta\":{\"content\":\"hel\"}}\n\ndata: {\"delta\":{\"content\":\"lo\"}}\n\ndata: [DONE]\n\n"
            │
            ▼ 按 \n\n 分割
事件块（string[]）：
  ["data: {\"delta\":{\"content\":\"hel\"}}",
   "data: {\"delta\":{\"content\":\"lo\"}}",
   "data: [DONE]"]
            │
            ▼ 提取 data: 行 + 去前缀
JSON 字符串（string[]）：
  ["{\"delta\":{\"content\":\"hel\"}}",
   "{\"delta\":{\"content\":\"lo\"}}",
   "[DONE]"]
            │
            ▼ JSON.parse（[DONE] 特殊处理）
JSON 对象（yield）：
  { delta: { content: "hel" } }
  { delta: { content: "lo" } }
  [DONE] → return（结束迭代）
```

#### 逐行讲解

```ts
export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
  const reader = stream.getReader()    // 获取流的 reader
  const decoder = new TextDecoder()    // UTF-8 解码器
  let buffer = ''                      // 缓冲区：可能一次 read 不完整
```

- `async function*`——异步生成器函数，返回 `AsyncIterable`
- `buffer` 是关键——网络流不保证一次 `read()` 拿到完整的事件块，可能读到半个 `\n\n`，要缓冲到下次拼起来

```ts
  while (true) {
    const { done, value } = await reader.read()  // 读一块字节
    if (done) break                               // 流结束

    buffer += decoder.decode(value, { stream: true })  // 解码并拼到缓冲区
```

- `{ stream: true }`——告诉 decoder 后面还有数据，不要把不完整的 UTF-8 字节报错
- `buffer +=`——拼接到缓冲区，因为上次可能留了半截

```ts
    let separatorIdx: number
    while ((separatorIdx = buffer.indexOf('\n\n')) >= 0) {
      const eventBlock = buffer.slice(0, separatorIdx)   // 取出完整事件块
      buffer = buffer.slice(separatorIdx + 2)            // 剩余放回缓冲区
```

- 内层 `while`——缓冲区里可能有多个完整事件（一次 read 可能拿到好几个事件）
- `indexOf('\n\n')`——找事件分隔符。找不到返回 -1，退出内层循环

```ts
      for (const line of eventBlock.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue  // 跳过非 data 行（如 event:、id:）

        const data = trimmed.slice(5).trim()  // 去掉 "data:" 前缀
        if (data === '[DONE]') return          // 流结束
        if (data === '') continue              // 空 data 行跳过

        try {
          yield JSON.parse(data)               // 产出 JSON 对象
        } catch {
          // JSON 解析失败：跳过这个 chunk（不中断流）
        }
      }
    }
  }
```

- 一个事件块可能有多行（SSE 允许 `event:`、`id:` 等行），只取 `data:` 行
- `yield`——产出给 `for await` 的消费者
- `catch` 兜底——如果模型返回非法 JSON，跳过而非崩溃（健壮性）

```ts
  } finally {
    reader.releaseLock()  // 释放 reader 锁，允许流被其他人继续读
  }
}
```

- `finally`——无论正常结束还是异常，都要释放锁。这是资源清理的标准模式

### 3.2 格式转换（`deepseek-llm.ts`）

```ts
// 内部 → API
toApiMessages(messages: ModelMessage[]): ApiMessage[]
toApiTools(tools?: ToolSpec[]): ApiTool[] | undefined

// API → 内部
fromApiMessage(message: ApiMessage): LlmResponse
mergeChunks(chunks: unknown[]): LlmResponse  // 流式 chunk 合并
```

#### 转换要点

| 方向 | 内部 | API |
|---|---|---|
| assistant 工具调用 | `toolCalls: [{ id, name, args: {x:1} }]` | `tool_calls: [{ id, type: 'function', function: { name, arguments: '{"x":1}' } }]` |
| tool 结果 | `{ role: 'tool', toolCallId: 'c1', content }` | `{ role: 'tool', tool_call_id: 'c1', content }` |
| 工具定义 | `{ name, description, parameters }` | `{ type: 'function', function: { name, description, parameters } }` |

#### `toApiToolCall` 逐行讲解

```ts
function toApiToolCall(call: ToolCall): ApiToolCall {
  return {
    id: call.id,
    type: 'function',
    function: {
      name: call.name,
      arguments: JSON.stringify(call.args ?? {}),  // 对象 → JSON 字符串
    },
  }
}
```

- `JSON.stringify(call.args ?? {})`——把参数对象序列化成字符串。`?? {}` 兜底：args 可能是 undefined
- 这是内部→API 转换的核心：`{ x: 1 }` → `'{"x":1}'`

#### `fromApiToolCall` 逐行讲解

```ts
function fromApiToolCall(apiCall: ApiToolCall): ToolCall {
  let args: unknown
  try {
    args = JSON.parse(apiCall.function.arguments)  // JSON 字符串 → 对象
  } catch {
    args = {}  // 模型返回非法 JSON，用空对象兜底
  }
  return { id: apiCall.id, name: apiCall.function.name, args }
}
```

- `try/catch` 兜底——模型可能返回非法 JSON（如 `'{'` 不完整），用空对象而非崩溃
- 这是 API→内部 转换的核心：`'{"x":1}'` → `{ x: 1 }`

#### `mergeChunks`：流式 chunk 合并

流式响应里，一个工具调用的 arguments 可能分多个 chunk 发送：

```
chunk 1: { delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"pa' } }] } }
chunk 2: { delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/foo"}' } }] } }
chunk 3: { delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }

合并后: tool_calls[0].arguments = '{"path":"/foo"}' → JSON.parse → { path: '/foo' }
```

`mergeChunks` 用 `Map<index, {...}>` 按 index 累积每个工具调用的 id、name、arguments 片段：

```ts
export function mergeChunks(chunks: readonly unknown[]): LlmResponse {
  let content = ''  // content 逐片拼接
  const toolCallMap = new Map<number, { id: string; name: string; argsStr: string }>()

  for (const chunk of chunks) {
    const delta = (chunk as ...).choices?.[0]?.delta
    if (delta === undefined) continue

    if (delta.content !== undefined) {
      content += delta.content  // 拼接文本
    }

    if (delta.tool_calls !== undefined) {
      for (const tc of delta.tool_calls) {
        const existing = toolCallMap.get(tc.index) ?? { id: '', name: '', argsStr: '' }
        if (tc.id !== undefined) existing.id = tc.id           // 第一个 chunk 带 id
        if (tc.function?.name !== undefined) existing.name = tc.function.name  // 第一个 chunk 带 name
        if (tc.function?.arguments !== undefined) existing.argsStr += tc.function.arguments  // 拼接 arguments
        toolCallMap.set(tc.index, existing)
      }
    }
  }
  // ... 最后 JSON.parse 每个 argsStr
}
```

- `index`——API 用 index 标识是第几个工具调用（一个响应可能有多个工具调用）
- `?? { id: '', name: '', argsStr: '' }`——第一次见到这个 index 时初始化空结构
- `+=`——arguments 是逐片拼接的，这是流式的核心

### 3.3 Provider + 重试

```ts
function createDeepSeekLlm(options: DeepSeekOptions): Llm
```

options：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `apiKey` | （必填） | API 密钥 |
| `model` | `'deepseek-chat'` | 模型名 |
| `baseUrl` | `'https://api.deepseek.com'` | API 地址 |
| `stream` | `false` | 是否流式（SSE） |
| `maxRetries` | `3` | 429/5xx 重试次数 |
| `fetchFn` | 全局 `fetch` | 注入测试用 |

#### 重试策略

```
请求 → 200 OK？ → 是 → 返回响应
              → 否
                → 429 或 5xx？
                  → 是 → 还有重试次数？
                    → 是 → sleep(2^attempt 秒) → 重试
                    → 否 → 返回响应（让上层处理错误）
                  → 否（4xx 非 429）→ 返回响应（不重试）
                → 网络错误（fetch 抛异常）→ 重试
```

- 429（限流）/ 5xx（服务器错误）→ 指数退避重试（1s, 2s, 4s...）
- 4xx（非 429）→ 不重试（认证/参数错误，重试无意义）
- 网络错误（fetch 抛异常）→ 重试

```ts
async function fetchWithRetry(url, init, fetchFn, maxRetries): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetchFn(url, init)
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt < maxRetries) {
          await sleep(2 ** attempt * 1000)  // 1s, 2s, 4s...
          continue
        }
      }
      return resp
    } catch (err) {
      lastError = err
      if (attempt < maxRetries) {
        await sleep(2 ** attempt * 1000)
        continue
      }
    }
  }
  throw lastError
}
```

- `2 ** attempt * 1000`——指数退避：attempt=0→1s, attempt=1→2s, attempt=2→4s
- `attempt <= maxRetries`——总共最多 maxRetries+1 次请求（1 次初始 + maxRetries 次重试）
- `lastError`——记住最后一次错误，重试耗尽后抛出

---

## 4. 测试策略

**不调真实 API**——所有测试用 mock fetch：

```ts
const mockFetch = vi.fn().mockResolvedValue(
  new Response(JSON.stringify(apiResponse), { status: 200 }),
)
const llm = createDeepSeekLlm({ apiKey: 'sk-test', fetchFn: mockFetch })
```

`fetchFn` 注入是关键——provider 不直接依赖全局 fetch，而是接受注入，测试时传 mock。这样测试可控、快、不花钱。

**图示：依赖注入的测试流程**

```
生产环境：
  createDeepSeekLlm({ apiKey: 'sk-...' })
    → fetchFn = 全局 fetch
    → 真实请求到 api.deepseek.com

测试环境：
  createDeepSeekLlm({ apiKey: 'sk-test', fetchFn: mockFetch })
    → fetchFn = vi.fn().mockResolvedValue(...)
    → 请求被 mock 拦截，返回预设响应
    → 不花钱、不联网、完全可控
```

---

## 5. 怎么用真实 API

```ts
import { createDeepSeekLlm } from '@tutorial/mini-dsh'

const llm = createDeepSeekLlm({
  apiKey: process.env.DEEPSEEK_API_KEY!,  // 环境变量
  model: 'deepseek-chat',
  stream: true,
})

await host.boot([
  createSessionPlugin(),
  createToolRegistryPlugin(),
  createLlmPlugin(llm),         // ← 挂真实 provider
  createAgentLoopPlugin(),
])

const loop = host.ctx.consume(AgentLoopKey)
const reply = await loop.turn('你好')
console.log(reply)
```

设环境变量后就能跑真实对话。**agent loop 代码和第 6 章一模一样**——只换了 provider。

---

## 6. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| SSE 解析 | `httpx` 的 `aiter_lines()` + `json.loads` |
| 格式转换 | `openai` SDK 内部的 `to_api_message` |
| `function.arguments` 是字符串 | OpenAI Python SDK 同样：`json.loads(call.function.arguments)` |
| 重试 | `tenacity` 库的 `@retry` |
| `fetchFn` 注入 | `httpx.Client(transport=MockTransport(...))` |
| `async function*` | `async def parse(): yield ...` |
| `ReadableStream` | `httpx.Response.aiter_bytes()` |

Python `openai` SDK 的类似用法：

```python
from openai import AsyncOpenAI

client = AsyncOpenAI(api_key="sk-...")
resp = await client.chat.completions.create(
    model="deepseek-chat",
    messages=[{"role": "user", "content": "1+1=?"}],
    tools=[{"type": "function", "function": {"name": "calc", ...}}],
)
# resp.choices[0].message.tool_calls[0].function.arguments 是 JSON 字符串
args = json.loads(resp.choices[0].message.tool_calls[0].function.arguments)
```

我们的 provider 手动做了 SDK 内部的格式转换——教学目的就是让你看到 SDK 背后做了什么。

---

## 7. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例（26 个）：

```
SSE 解析器（3 个）：
  ├─ 基本解析：多个 data 事件 → 多个 JSON 对象
  ├─ [DONE] 结束迭代
  └─ 空 data 行跳过

格式转换（6 个）：
  ├─ toApiMessages：user/assistant/tool 各角色转换
  ├─ toApiToolCall：args 对象 → arguments 字符串
  ├─ toApiTools：工具定义转换
  ├─ fromApiMessage：API 响应 → 内部 LlmResponse
  ├─ fromApiToolCall：arguments 字符串 → args 对象
  └─ 非法 JSON arguments 兜底为 {}

mergeChunks（4 个）：
  ├─ 拼接 content
  ├─ 拼接 tool_calls arguments
  ├─ 多个工具调用按 index 分组
  └─ 空 chunks 返回空响应

非流式 provider（3 个）：
  ├─ 请求格式正确
  ├─ 返回 LlmResponse
  └─ API 错误抛错

流式 provider（2 个）：
  ├─ SSE 收集成完整响应
  └─ stream=true 时 body 为 null 抛错

重试（5 个）：
  ├─ 429 重试后成功
  ├─ 503 重试后成功
  ├─ 400 不重试直接返回
  ├─ 超过 maxRetries 抛错
  └─ 网络错误重试

端到端（3 个）：
  ├─ agent loop + DeepSeek provider（mock fetch）→ 回复
  ├─ 工具调用流程
  └─ 多轮对话
```

---

## 8. 常见陷阱与 FAQ

### Q1: 为什么 `function.arguments` 是 JSON 字符串而非对象？

OpenAI API 设计如此——因为参数可能很大、流式时分片发送，字符串便于逐片拼接。SDK 在接收端 parse 成对象。

```
如果 arguments 是对象：
  chunk 1: arguments = { path: "/foo"  ← 不完整，无法 JSON.parse
  无法分片发送

如果 arguments 是字符串：
  chunk 1: arguments = '{"path":'      ← 完整的字符串片段
  chunk 2: arguments = '"/foo"}'       ← 拼接后 JSON.parse
  可以分片发送
```

### Q2: 流式收集后 agent loop 还是非流式的？

是的。`stream: true` 时，provider 内部解析 SSE 但**收集成完整 `LlmResponse`** 返回。agent loop 层面仍然是非流式的（`await llm.chat(...)`）。

```
网络层：流式（SSE 逐 chunk 到达，省 token、首字快）
   ↓ parseSSE + mergeChunks
provider 层：收集成完整响应
   ↓ await llm.chat()
agent loop 层：非流式（等完整响应再处理）
```

好处：agent loop 不用改。要实现 agent loop 层面流式（UI 实时渲染），需扩展 `Llm` 接口加 `chatStream`——这是后续扩展。

### Q3: 重试的退避时间会不会太长？

默认 maxRetries=3，退避 1s + 2s + 4s = 最多 7s。对于限流场景合理。你可以调 `maxRetries` 或自己改退避策略。

```
attempt 0: 请求 → 429 → sleep(1s) → 重试
attempt 1: 请求 → 429 → sleep(2s) → 重试
attempt 2: 请求 → 429 → sleep(4s) → 重试
attempt 3: 请求 → 429 → 超过 maxRetries → 返回错误响应

总等待：1 + 2 + 4 = 7 秒
```

### Q4: apiKey 怎么传最安全？

**环境变量**：`process.env.DEEPSEEK_API_KEY`。不要硬编码在代码里。`.env` 文件加到 `.gitignore`（本项目已配好）。

```ts
// ✅ 安全：从环境变量读
const llm = createDeepSeekLlm({ apiKey: process.env.DEEPSEEK_API_KEY! })

// ❌ 危险：硬编码
const llm = createDeepSeekLlm({ apiKey: 'sk-abc123...' })
```

### Q5: 换成 OpenAI API 要改什么？

写一个 `createOpenAiLlm(options)` provider，格式转换层基本一样（OpenAI 和 DeepSeek 兼容）。然后 `createLlmPlugin(createOpenAiLlm(...))` 替换。agent loop 不改。这就是适配器模式的价值。

### Q6: 为什么 `parseSSE` 用 `async function*` 而非回调？

异步生成器（`async function*`）比回调或事件发射器更好：
- 消费者用 `for await...of` 自然地顺序消费
- `return` / `break` 能干净地结束迭代
- 背压（backpressure）自动处理——消费者慢了，`yield` 会等待

```ts
// 异步生成器（mini-dsh 用的）
for await (const chunk of parseSSE(stream)) {
  console.log(chunk)  // 顺序消费，break 可停止
}

// 对比：回调风格（不用）
parseSSE(stream, {
  onChunk: (chunk) => console.log(chunk),
  onDone: () => {},
  onError: (e) => {},
})  // 停止麻烦，背压难处理
```

### Q7: `buffer` 为什么需要？一次 `read()` 不就拿到全部数据吗？

网络流不保证一次 `read()` 拿到完整的事件块。可能读到：

```
第一次 read(): "data: {\"delta\":{\"content\":\"hel\"}}\n\ndata: {\"delta"  ← 半截！
第二次 read(): "\":{\"content\":\"lo\"}}\n\ndata: [DONE]\n\n"
```

`buffer` 把半截拼起来，等下次 `read()` 补全后再按 `\n\n` 分割。这是流处理的标准模式。

### Q8: `encodeSSE` 是做什么的？

`encodeSSE` 是 `parseSSE` 的逆操作——把 JSON 对象数组编码成 SSE 字符串。主要用于测试：mock fetch 返回 SSE 格式的响应。

```ts
const sseText = encodeSSE([
  { choices: [{ delta: { content: 'hi' } }] },
  { choices: [{ delta: { content: '!' } }] },
])
// "data: {...}\n\ndata: {...}\n\ndata: [DONE]\n\n"
```

### Q9: 为什么 `fromApiToolCall` 要 try/catch JSON.parse？

模型可能返回不完整的 arguments JSON（尤其流式时 chunk 边界可能切在不完整的位置）。`try/catch` 兜底为空对象 `{}`，让工具收到空参数而非崩溃——工具的 schema 验证会捕获"缺少 required 参数"并给模型可读的错误。

---

## 9. 练习（可选）

1. **接真实 API**：设 `DEEPSEEK_API_KEY` 环境变量，用真实 provider 跑一轮对话。

2. **加超时**：给 `DeepSeekOptions` 加 `timeout` 字段，用 `AbortController` 实现请求超时。

   ```ts
   // 提示
   const controller = new AbortController()
   setTimeout(() => controller.abort(), timeout)
   fetch(url, { ..., signal: controller.signal })
   ```

3. **加 chatStream**：扩展 `Llm` 接口加 `chatStream` 方法，返回 `AsyncIterable`，让 agent loop 能实时拿到 delta。

4. **思考**：为什么 `function.arguments` 是 JSON 字符串而非对象？
   > 答：OpenAI API 设计如此——因为参数可能很大、流式时分片发送，字符串便于逐片拼接。SDK 在接收端 parse 成对象。

5. **换模型**：把 `model` 改成 `deepseek-reasoner`（DeepSeek 的推理模型），对比响应格式差异。

---

## 10. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| Seam 可替换 | mock → 真实 DeepSeek，agent loop 不改 | "one swap changes everything" |
| 适配器模式 | 格式转换层隔离内部与 API 格式 | dsh 的 LLM 适配器 |
| 流式 | SSE 解析 + chunk 合并 | dsh 的流式响应处理 |
| 防御性 | 重试 + arguments 非法 JSON 兜底 | 生产级健壮性 |
| 依赖注入 | `fetchFn` 注入，测试可控 | dsh 的可测试性设计 |
| 零依赖 | 手写 SSE 解析器，不用 eventsource 库 | 教学项目的零依赖原则 |

### 适配器模式的本质

适配器是"格式转换器"——把外部 API 的格式转成内部接口的格式。mini-dsh 的 LlmAdapter 把 DeepSeek API 的 `{ choices: [{ message: { content, tool_calls } }] }` 转成内部的 `{ content, toolCalls }`。内部代码只认内部格式——换 LLM 后端只需换适配器，不用改 agent loop。

---

## 11. 下一章预告

**第 9 章：Profile/Bundle**——dsh 的配置组合系统。Profile 定义一组插件 + 配置，Bundle 分层 patch。任何配置行都可被覆盖：base profile → 项目 profile → 用户 profile → 命令行参数。
