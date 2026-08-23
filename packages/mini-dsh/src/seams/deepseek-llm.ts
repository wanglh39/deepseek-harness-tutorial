// ============================================================================
// deepseek-llm.ts —— DeepSeek API LLM provider（第 5 章 seam 兑现）
// ============================================================================
// 第 6 章用 mock LLM，第 8 章换成真实 DeepSeek API。
// agent loop 代码一行不改——换 LlmSeam 的 provider 即可。
// 这就是第 5 章 "one provider swap changes the whole product" 的兑现。
//
// 本文件包含：
//   1. 格式转换（内部 ModelMessage/ToolSpec ↔ OpenAI/DeepSeek API 格式）
//   2. DeepSeek provider（非流式 + 流式收集版）
//   3. 错误重试（429/5xx 指数退避）
//
// DeepSeek API 兼容 OpenAI 格式，文档：https://api-docs.deepseek.com/
// ============================================================================

import type { Llm, LlmResponse, ToolSpec } from './llm-seam'
import type { ModelMessage, ToolCall } from '../core/session-log'
import type { JsonSchema } from '../core/json-schema'
import { parseSSE } from './sse-parser'

// ---- API 类型（DeepSeek/OpenAI 兼容格式） ----

/** API 请求里的 message 格式 */
export interface ApiMessage {
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string | null
  tool_calls?: ApiToolCall[]
  tool_call_id?: string
}

/** API 格式的工具调用（arguments 是 JSON 字符串，不是对象） */
export interface ApiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** API 格式的工具定义 */
export interface ApiTool {
  type: 'function'
  function: { name: string; description: string; parameters?: JsonSchema }
}

/** API 非流式响应 */
export interface ApiResponse {
  choices: Array<{ message: ApiMessage; finish_reason?: string }>
}

// ---- 格式转换：内部 → API ----

/**
 * 内部 ModelMessage[] → API messages[]。
 *
 * 关键差异：
 *   - 内部 toolCalls 是对象数组，API tool_calls 的 arguments 是 JSON 字符串
 *   - 内部 toolName/toolCallId → API tool_call_id
 */
export function toApiMessages(messages: readonly ModelMessage[]): ApiMessage[] {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const apiMsg: ApiMessage = { role: 'assistant', content: m.content }
      if (m.toolCalls !== undefined && m.toolCalls.length > 0) {
        apiMsg.tool_calls = m.toolCalls.map(toApiToolCall)
      }
      return apiMsg
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        content: m.content,
        tool_call_id: m.toolCallId,
      }
    }
    return { role: m.role, content: m.content }
  })
}

/** 内部 ToolCall → API tool_call（arguments 序列化成字符串） */
function toApiToolCall(call: ToolCall): ApiToolCall {
  return {
    id: call.id,
    type: 'function',
    function: {
      name: call.name,
      arguments: JSON.stringify(call.args ?? {}),
    },
  }
}

/** 内部 ToolSpec[] → API tools[] */
export function toApiTools(tools?: readonly ToolSpec[]): ApiTool[] | undefined {
  if (tools === undefined || tools.length === 0) return undefined
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }))
}

// ---- 格式转换：API → 内部 ----

/**
 * API 响应 message → 内部 LlmResponse。
 *
 * 关键：API tool_calls 的 arguments 是 JSON 字符串，需要 parse 成对象。
 */
export function fromApiMessage(message: ApiMessage): LlmResponse {
  const content = message.content ?? ''
  let toolCalls: ToolCall[] | undefined

  if (message.tool_calls !== undefined && message.tool_calls.length > 0) {
    toolCalls = message.tool_calls.map(fromApiToolCall)
  }

  return { content, toolCalls }
}

/** API tool_call → 内部 ToolCall（arguments 反序列化） */
function fromApiToolCall(apiCall: ApiToolCall): ToolCall {
  let args: unknown
  try {
    args = JSON.parse(apiCall.function.arguments)
  } catch {
    args = {} // 模型返回非法 JSON，用空对象兜底
  }
  return {
    id: apiCall.id,
    name: apiCall.function.name,
    args,
  }
}

// ---- 流式 chunk 合并 ----

/**
 * 把流式 delta chunk 列表合并成完整 LlmResponse。
 *
 * SSE 流里每个 chunk 是 `{ choices: [{ delta: { content?, tool_calls? } }] }`，
 * content 逐片拼接，tool_calls 的 arguments 也逐片拼接。
 *
 * @example
 * const chunks = [
 *   { choices: [{ delta: { content: 'hel' } }] },
 *   { choices: [{ delta: { content: 'lo' } }] },
 * ]
 * mergeChunks(chunks) // → { content: 'hello' }
 */
export function mergeChunks(chunks: readonly unknown[]): LlmResponse {
  let content = ''
  const toolCallMap = new Map<number, { id: string; name: string; argsStr: string }>()

  for (const chunk of chunks) {
    const c = chunk as { choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> } }> }
    const delta = c.choices?.[0]?.delta
    if (delta === undefined) continue

    if (delta.content !== undefined) {
      content += delta.content
    }

    if (delta.tool_calls !== undefined) {
      for (const tc of delta.tool_calls) {
        const existing = toolCallMap.get(tc.index) ?? { id: '', name: '', argsStr: '' }
        if (tc.id !== undefined) existing.id = tc.id
        if (tc.function?.name !== undefined) existing.name = tc.function.name
        if (tc.function?.arguments !== undefined) existing.argsStr += tc.function.arguments
        toolCallMap.set(tc.index, existing)
      }
    }
  }

  const toolCalls: ToolCall[] = []
  for (const { id, name, argsStr } of [...toolCallMap.values()]) {
    let args: unknown
    try {
      args = JSON.parse(argsStr)
    } catch {
      args = {}
    }
    toolCalls.push({ id, name, args })
  }

  return { content, toolCalls: toolCalls.length > 0 ? toolCalls : undefined }
}

// ---- DeepSeek provider ----

/** DeepSeek LLM provider 配置 */
export interface DeepSeekOptions {
  /** API 密钥（sk-...） */
  apiKey: string
  /** 模型名，默认 'deepseek-chat' */
  model?: string
  /** API base URL，默认 'https://api.deepseek.com' */
  baseUrl?: string
  /** 是否用流式（SSE），默认 false。流式时内部收集成完整响应 */
  stream?: boolean
  /** 最大重试次数（429/5xx），默认 3 */
  maxRetries?: number
  /** fetch 注入（测试用，默认全局 fetch） */
  fetchFn?: typeof fetch
}

/**
 * 创建 DeepSeek LLM provider。
 *
 * 实现 Llm 接口，可挂到 LlmSeam：
 *   await host.mount(createLlmPlugin(createDeepSeekLlm({ apiKey: 'sk-...' })))
 *
 * agent loop 代码不用改——换 provider 即可。
 *
 * @example
 * const llm = createDeepSeekLlm({
 *   apiKey: process.env.DEEPSEEK_API_KEY!,
 *   model: 'deepseek-chat',
 *   stream: true,
 * })
 */
export function createDeepSeekLlm(options: DeepSeekOptions): Llm {
  const {
    apiKey,
    model = 'deepseek-chat',
    baseUrl = 'https://api.deepseek.com',
    stream = false,
    maxRetries = 3,
    fetchFn = fetch,
  } = options

  return {
    async chat(messages: readonly ModelMessage[], tools?: readonly ToolSpec[]): Promise<LlmResponse> {
      const body: Record<string, unknown> = {
        model,
        messages: toApiMessages(messages),
        tools: toApiTools(tools),
      }
      if (stream) body.stream = true
      if (body.tools === undefined) delete body.tools

      const resp = await fetchWithRetry(
        `${baseUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        },
        fetchFn,
        maxRetries,
      )

      if (!resp.ok) {
        const text = await resp.text()
        throw new Error(`DeepSeek API error ${resp.status}: ${text}`)
      }

      if (stream) {
        // 流式：解析 SSE，收集成完整响应
        if (resp.body === null) {
          throw new Error('DeepSeek API: stream response has no body')
        }
        const chunks: unknown[] = []
        for await (const chunk of parseSSE(resp.body)) {
          chunks.push(chunk)
        }
        return mergeChunks(chunks)
      } else {
        // 非流式：直接 JSON
        const data = (await resp.json()) as ApiResponse
        return fromApiMessage(data.choices[0].message)
      }
    },
  }
}

// ---- 重试 ----

/**
 * 带重试的 fetch（429/5xx 指数退避）。
 *
 * 4xx（非 429）不重试（认证/参数错误，重试无意义）。
 */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
  maxRetries: number,
): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetchFn(url, init)
      // 429 或 5xx → 重试
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt < maxRetries) {
          await sleep(2 ** attempt * 1000) // 1s, 2s, 4s...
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}