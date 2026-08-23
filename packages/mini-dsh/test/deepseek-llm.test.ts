// ============================================================================
// deepseek-llm.test.ts —— DeepSeek LLM 适配器测试（mock fetch，不调真实 API）
// ============================================================================

import { describe, it, expect, vi } from 'vitest'
import {
  parseSSE,
  encodeSSE,
  createDeepSeekLlm,
  toApiMessages,
  toApiTools,
  fromApiMessage,
  mergeChunks,
  type ApiMessage,
  type ApiResponse,
} from '../src/index'

// ---- SSE 解析器 ----

describe('SSE 解析器', () => {
  async function collect(iter: AsyncIterable<unknown>): Promise<unknown[]> {
    const result: unknown[] = []
    for await (const item of iter) result.push(item)
    return result
  }

  function makeStream(text: string): ReadableStream<Uint8Array> {
    return new Response(text).body as ReadableStream<Uint8Array>
  }

  it('解析基本 SSE 流', async () => {
    const sse = encodeSSE([{ a: 1 }, { b: 2 }])
    const chunks = await collect(parseSSE(makeStream(sse)))
    expect(chunks).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('[DONE] 结束迭代', async () => {
    const sse = 'data: {"x":1}\n\ndata: [DONE]\n\ndata: {"y":2}\n\n'
    const chunks = await collect(parseSSE(makeStream(sse)))
    expect(chunks).toEqual([{ x: 1 }]) // [DONE] 后的不再产出
  })

  it('空 data 行跳过', async () => {
    const sse = 'data: {"x":1}\n\ndata:\n\ndata: {"y":2}\n\n'
    const chunks = await collect(parseSSE(makeStream(sse)))
    expect(chunks).toEqual([{ x: 1 }, { y: 2 }])
  })

  it('encodeSSE 往返', async () => {
    const original = [{ choices: [{ delta: { content: 'hi' } }] }]
    const sse = encodeSSE(original)
    const chunks = await collect(parseSSE(makeStream(sse)))
    expect(chunks).toEqual(original)
  })
})

// ---- 格式转换 ----

describe('格式转换：内部 ↔ API', () => {
  it('toApiMessages：user 消息', () => {
    const result = toApiMessages([{ role: 'user', content: 'hello' }])
    expect(result).toEqual([{ role: 'user', content: 'hello' }])
  })

  it('toApiMessages：assistant 带 toolCalls', () => {
    const result = toApiMessages([{
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'calc', args: { x: 1 } }],
    }])
    expect(result).toEqual([{
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'c1',
        type: 'function',
        function: { name: 'calc', arguments: '{"x":1}' },  // args 序列化成字符串
      }],
    }])
  })

  it('toApiMessages：tool 结果', () => {
    const result = toApiMessages([{
      role: 'tool',
      content: '42',
      toolName: 'calc',
      toolCallId: 'c1',
    }])
    expect(result).toEqual([{
      role: 'tool',
      content: '42',
      tool_call_id: 'c1',
    }])
  })

  it('toApiTools', () => {
    const result = toApiTools([{
      name: 'calc',
      description: '计算器',
      parameters: { type: 'object', properties: { x: { type: 'number' } } },
    }])
    expect(result).toEqual([{
      type: 'function',
      function: {
        name: 'calc',
        description: '计算器',
        parameters: { type: 'object', properties: { x: { type: 'number' } } },
      },
    }])
  })

  it('toApiTools 空数组返回 undefined', () => {
    expect(toApiTools([])).toBeUndefined()
    expect(toApiTools(undefined)).toBeUndefined()
  })

  it('fromApiMessage：纯文本', () => {
    const result = fromApiMessage({ role: 'assistant', content: 'hello' })
    expect(result).toEqual({ content: 'hello' })
  })

  it('fromApiMessage：带 tool_calls（arguments 反序列化）', () => {
    const result = fromApiMessage({
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'c1',
        type: 'function',
        function: { name: 'calc', arguments: '{"x":42}' },
      }],
    })
    expect(result).toEqual({
      content: '',
      toolCalls: [{ id: 'c1', name: 'calc', args: { x: 42 } }],
    })
  })

  it('fromApiMessage：arguments 非法 JSON → 空对象兜底', () => {
    const result = fromApiMessage({
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'c1',
        type: 'function',
        function: { name: 'calc', arguments: 'not-json' },
      }],
    })
    expect(result.toolCalls![0].args).toEqual({})
  })

  it('fromApiMessage：content null → 空字符串', () => {
    const result = fromApiMessage({ role: 'assistant', content: null })
    expect(result.content).toBe('')
  })
})

// ---- 流式 chunk 合并 ----

describe('mergeChunks', () => {
  it('拼接 content', () => {
    const result = mergeChunks([
      { choices: [{ delta: { content: 'hel' } }] },
      { choices: [{ delta: { content: 'lo' } }] },
    ])
    expect(result.content).toBe('hello')
    expect(result.toolCalls).toBeUndefined()
  })

  it('拼接 tool_calls arguments', () => {
    const result = mergeChunks([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'calc', arguments: '{"x":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] },
    ])
    expect(result.toolCalls).toEqual([{ id: 'c1', name: 'calc', args: { x: 1 } }])
  })

  it('空 chunks → 空响应', () => {
    const result = mergeChunks([])
    expect(result).toEqual({ content: '', toolCalls: undefined })
  })
})

// ---- DeepSeek provider（非流式） ----

describe('DeepSeek provider 非流式', () => {
  it('发送正确请求格式，解析响应', async () => {
    const apiResponse: ApiResponse = {
      choices: [{ message: { role: 'assistant', content: '你好！' } }],
    }
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(apiResponse), { status: 200 }),
    )

    const llm = createDeepSeekLlm({
      apiKey: 'sk-test',
      fetchFn: mockFetch as unknown as typeof fetch,
    })

    const result = await llm.chat([{ role: 'user', content: '你好' }])

    expect(result).toEqual({ content: '你好！' })

    // 验证请求格式
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions')
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body as string)
    expect(body.model).toBe('deepseek-chat')
    expect(body.messages).toEqual([{ role: 'user', content: '你好' }])
    expect(init.headers.Authorization).toBe('Bearer sk-test')
  })

  it('带工具的请求', async () => {
    const apiResponse: ApiResponse = {
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'calc', arguments: '{"x":1}' } }],
        },
      }],
    }
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(apiResponse), { status: 200 }),
    )

    const llm = createDeepSeekLlm({ apiKey: 'sk-test', fetchFn: mockFetch as unknown as typeof fetch })
    const result = await llm.chat(
      [{ role: 'user', content: '算 1+1' }],
      [{ name: 'calc', description: '计算器' }],
    )

    expect(result.toolCalls).toEqual([{ id: 'c1', name: 'calc', args: { x: 1 } }])

    const body = JSON.parse(mockFetch.mock.calls[0][1].body as string)
    expect(body.tools).toEqual([{
      type: 'function',
      function: { name: 'calc', description: '计算器' },
    }])
  })

  it('API 错误 → 抛错', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{"error":"bad request"}', { status: 400 }),
    )
    const llm = createDeepSeekLlm({ apiKey: 'sk-test', fetchFn: mockFetch as unknown as typeof fetch })
    await expect(llm.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(/400/)
  })
})

// ---- DeepSeek provider（流式） ----

describe('DeepSeek provider 流式', () => {
  it('SSE 流收集成完整响应', async () => {
    const sse = encodeSSE([
      { choices: [{ delta: { content: '你' } }] },
      { choices: [{ delta: { content: '好' } }] },
    ])
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    )

    const llm = createDeepSeekLlm({
      apiKey: 'sk-test',
      stream: true,
      fetchFn: mockFetch as unknown as typeof fetch,
    })

    const result = await llm.chat([{ role: 'user', content: '你好' }])
    expect(result.content).toBe('你好')
  })

  it('流式工具调用拼接', async () => {
    const sse = encodeSSE([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'calc', arguments: '{"x":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '42}' } }] } }] },
      { choices: [{ delta: { content: '结果是 42' } }] },
    ])
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sse, { status: 200 }),
    )

    const llm = createDeepSeekLlm({
      apiKey: 'sk-test',
      stream: true,
      fetchFn: mockFetch as unknown as typeof fetch,
    })

    const result = await llm.chat([{ role: 'user', content: '算 42' }])
    expect(result.content).toBe('结果是 42')
    expect(result.toolCalls).toEqual([{ id: 'c1', name: 'calc', args: { x: 42 } }])
  })
})

// ---- 重试 ----

describe('DeepSeek provider 重试', () => {
  it('429 → 重试后成功', async () => {
    const okResponse = new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
    }), { status: 200 })

    const mockFetch = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(okResponse)

    const llm = createDeepSeekLlm({
      apiKey: 'sk-test',
      maxRetries: 3,
      fetchFn: mockFetch as unknown as typeof fetch,
    })

    const result = await llm.chat([{ role: 'user', content: 'x' }])
    expect(result.content).toBe('ok')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('500 → 重试后成功', async () => {
    const okResponse = new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
    }), { status: 200 })

    const mockFetch = vi.fn()
      .mockResolvedValueOnce(new Response('server error', { status: 503 }))
      .mockResolvedValueOnce(okResponse)

    const llm = createDeepSeekLlm({
      apiKey: 'sk-test',
      maxRetries: 3,
      fetchFn: mockFetch as unknown as typeof fetch,
    })

    const result = await llm.chat([{ role: 'user', content: 'x' }])
    expect(result.content).toBe('ok')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('400 → 不重试直接抛错', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('bad request', { status: 400 }),
    )
    const llm = createDeepSeekLlm({
      apiKey: 'sk-test',
      maxRetries: 3,
      fetchFn: mockFetch as unknown as typeof fetch,
    })
    await expect(llm.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(/400/)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('超过 maxRetries → 抛错', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('rate limited', { status: 429 }),
    )
    const llm = createDeepSeekLlm({
      apiKey: 'sk-test',
      maxRetries: 2,
      fetchFn: mockFetch as unknown as typeof fetch,
    })
    await expect(llm.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(/429/)
    expect(mockFetch).toHaveBeenCalledTimes(3) // 1 + 2 retries
  })
})

// ---- 端到端：agent loop + DeepSeek provider ----

describe('端到端：agent loop + DeepSeek provider', () => {
  it('完整对话：mock API → agent loop → 回复', async () => {
    const { PluginHost, createSessionPlugin, createToolRegistryPlugin,
            createLlmPlugin, createAgentLoopPlugin, AgentLoopKey } = await import('../src/index')

    const apiResponse: ApiResponse = {
      choices: [{ message: { role: 'assistant', content: '我是 DeepSeek 助手' } }],
    }
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(apiResponse), { status: 200 }),
    )

    const host = new PluginHost()
    await host.boot([
      createSessionPlugin(),
      createToolRegistryPlugin(),
      createLlmPlugin(createDeepSeekLlm({ apiKey: 'sk-test', fetchFn: mockFetch as unknown as typeof fetch })),
      createAgentLoopPlugin(),
    ])

    const loop = host.ctx.consume(AgentLoopKey)
    const reply = await loop.turn('你是谁？')
    expect(reply).toBe('我是 DeepSeek 助手')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})