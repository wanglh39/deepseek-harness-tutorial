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

### 1.2 为什么不直接调 API？

你可能会想：直接在 agent loop 里 `fetch('https://api.deepseek.com/...')` 不就行了？问题：

1. **格式不匹配**：API 的 `function.arguments` 是 JSON 字符串，内部 `ToolCall.args` 是对象——需要转换
2. **流式处理**：API 返回 SSE 流（`data: {...}\n\n`），需要解析
3. **错误重试**：429 限流、5xx 服务器错误需要重试
4. **可测试性**：直接调 API 没法测试（花钱、不可控）

适配器把这些脏活全包了，agent loop 只管调 `llm.chat(messages, tools)`。

### 1.3 心智模型：USB 适配器

不同 LLM API（DeepSeek、OpenAI、Anthropic）格式不同，就像不同国家的电源插头不同。适配器就是 USB 转接头——内部统一用 `Llm` 接口，适配器负责把具体 API 格式转成内部格式。

```
agent loop  →  Llm 接口（内部统一）  →  DeepSeek 适配器  →  DeepSeek API
                                    →  OpenAI 适配器    →  OpenAI API
                                    →  Mock 适配器      →  预设响应
```

---

## 2. DeepSeek API 格式

DeepSeek 兼容 OpenAI API 格式：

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

**关键差异**：API 的 `function.arguments` 是 **JSON 字符串**（`'{"x":1}'`），不是对象。内部 `ToolCall.args` 是对象。格式转换层负责 `JSON.stringify` / `JSON.parse`。

---

## 3. 三个组件

### 3.1 SSE 流解析器（`sse-parser.ts`）

```
data: {"choices":[{"delta":{"content":"hel"}}]}\n\n
data: {"choices":[{"delta":{"content":"lo"}}]}\n\n
data: [DONE]\n\n
```

```ts
async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncIterable<unknown>
```

把 fetch 的 `response.body`（字节流）转成 JSON 对象的异步迭代器。内部用 `TextDecoder` 解码，按 `\n\n` 分割事件，提取 `data:` 行，`JSON.parse`。`[DONE]` 时结束迭代。

**图示：SSE 解析过程**

```
字节流：data: {"delta":{"content":"hel"}}\n\ndata: {"delta":{"content":"lo"}}\n\ndata: [DONE]\n\n
           ↓ TextDecoder 解码
文本流：data: {"delta":{"content":"hel"}}\n\n...
           ↓ 按 \n\n 分割
事件块：["data: {\"delta\":{\"content\":\"hel\"}}", "data: {\"delta\":{\"content\":\"lo\"}}", "data: [DONE]"]
           ↓ 提取 data: 行 + JSON.parse
JSON 对象：[{delta:{content:"hel"}}, {delta:{content:"lo"}}, "[DONE]"]
           ↓ [DONE] 结束迭代
```

### 3.2 格式转换（`deepseek-llm.ts`）

```ts
// 内部 → API
toApiMessages(messages: ModelMessage[]): ApiMessage[]
toApiTools(tools?: ToolSpec[]): ApiTool[] | undefined

// API → 内部
fromApiMessage(message: ApiMessage): LlmResponse
mergeChunks(chunks: unknown[]): LlmResponse  // 流式 chunk 合并
```

转换要点：

| 方向 | 内部 | API |
|---|---|---|
| assistant 工具调用 | `toolCalls: [{ id, name, args: {x:1} }]` | `tool_calls: [{ id, type: 'function', function: { name, arguments: '{"x":1}' } }]` |
| tool 结果 | `{ role: 'tool', toolCallId: 'c1', content }` | `{ role: 'tool', tool_call_id: 'c1', content }` |
| 工具定义 | `{ name, description, parameters }` | `{ type: 'function', function: { name, description, parameters } }` |

`mergeChunks` 处理流式：content 逐片拼接，tool_calls 的 arguments 也逐片拼接（模型可能分多个 chunk 发送一个工具调用的 arguments）。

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

**重试策略**：
- 429（限流）/ 5xx（服务器错误）→ 指数退避重试（1s, 2s, 4s...）
- 4xx（非 429）→ 不重试（认证/参数错误，重试无意义）
- 网络错误（fetch 抛异常）→ 重试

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
- **SSE 解析器**：基本解析、`[DONE]` 结束、空 data 行跳过
- **格式转换**：user/assistant/tool 消息、toolCalls args 序列化/反序列化
- **mergeChunks**：拼接 content、拼接 tool_calls arguments
- **非流式/流式 provider**：请求格式、SSE 收集
- **重试**：429 重试、503 重试、400 不重试、超过 maxRetries 抛错
- **端到端**：agent loop + DeepSeek provider（mock fetch）→ 回复

---

## 8. 常见陷阱与 FAQ

### Q1: 为什么 `function.arguments` 是 JSON 字符串而非对象？

OpenAI API 设计如此——因为参数可能很大、流式时分片发送，字符串便于逐片拼接。SDK 在接收端 parse 成对象。

### Q2: 流式收集后 agent loop 还是非流式的？

是的。`stream: true` 时，provider 内部解析 SSE 但**收集成完整 `LlmResponse`** 返回。agent loop 层面仍然是非流式的（`await llm.chat(...)`）。好处：网络层流式（省 token、首字快），agent loop 不用改。

要实现 agent loop 层面流式（UI 实时渲染），需扩展 `Llm` 接口加 `chatStream`——这是后续扩展。

### Q3: 重试的退避时间会不会太长？

默认 maxRetries=3，退避 1s + 2s + 4s = 最多 7s。对于限流场景合理。你可以调 `maxRetries` 或自己改退避策略。

### Q4: apiKey 怎么传最安全？

**环境变量**：`process.env.DEEPSEEK_API_KEY`。不要硬编码在代码里。`.env` 文件加到 `.gitignore`（本项目已配好）。

### Q5: 换成 OpenAI API 要改什么？

写一个 `createOpenAiLlm(options)` provider，格式转换层基本一样（OpenAI 和 DeepSeek 兼容）。然后 `createLlmPlugin(createOpenAiLlm(...))` 替换。agent loop 不改。这就是适配器模式的价值。

---

## 9. 练习（可选）

1. **接真实 API**：设 `DEEPSEEK_API_KEY` 环境变量，用真实 provider 跑一轮对话。

2. **加超时**：给 `DeepSeekOptions` 加 `timeout` 字段，用 `AbortController` 实现请求超时。

3. **思考**：为什么 `function.arguments` 是 JSON 字符串而非对象？
   > 答：OpenAI API 设计如此——因为参数可能很大、流式时分片发送，字符串便于逐片拼接。SDK 在接收端 parse 成对象。

---

## 10. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| Seam 可替换 | mock → 真实 DeepSeek，agent loop 不改 | "one swap changes everything" |
| 适配器模式 | 格式转换层隔离内部与 API 格式 | dsh 的 LLM 适配器 |
| 流式 | SSE 解析 + chunk 合并 | dsh 的流式响应处理 |
| 防御性 | 重试 + arguments 非法 JSON 兜底 | 生产级健壮性 |
| 依赖注入 | `fetchFn` 注入，测试可控 | dsh 的可测试性设计 |

---

## 11. 下一章预告

**第 9 章：Profile/Bundle**——dsh 的配置组合系统。Profile 定义一组插件 + 配置，Bundle 分层 patch。任何配置行都可被覆盖：base profile → 项目 profile → 用户 profile → 命令行参数。
