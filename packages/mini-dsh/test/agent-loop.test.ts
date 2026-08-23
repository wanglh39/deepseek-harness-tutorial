// ============================================================================
// agent-loop.test.ts —— Agent Loop 测试（turn/step 循环 + 工具调用 + 事件 + log）
// ============================================================================

import { describe, it, expect, vi } from 'vitest'
import {
  PluginHost,
  definePlugin,
  createSessionPlugin,
  createToolRegistryPlugin,
  createLlmPlugin,
  createMockLlm,
  createAgentLoopPlugin,
  AgentLoop,
  AgentLoopKey,
  ToolRegistryKey,
  SessionLogKey,
  registerTool,
} from '../src/index'

// 辅助：boot 一套完整 agent（session + tools + llm + agent-loop）
function bootAgent(llmResponses: readonly { content: string; toolCalls?: readonly { id: string; name: string; args: unknown }[] }[]) {
  const host = new PluginHost()
  const mock = createMockLlm(llmResponses)
  return host.boot([
    createSessionPlugin(),
    createToolRegistryPlugin(),
    createLlmPlugin(mock),
    createAgentLoopPlugin(),
  ]).then(() => host)
}

// ---- 基本单轮（无工具） ----

describe('AgentLoop 基本对话', () => {
  it('无工具：user → assistant 一步完成', async () => {
    const host = await bootAgent([
      { content: '你好！我是助手。' },
    ])

    const loop = host.ctx.consume(AgentLoopKey)
    const reply = await loop.turn('你好')

    expect(reply).toBe('你好！我是助手。')

    const log = host.ctx.consume(SessionLogKey)
    const types = log.events.map((e) => e.type)
    expect(types).toEqual([
      'turn/start',
      'user/message',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
  })

  it('返回值是最后一个 assistant/message 的 content', async () => {
    const host = await bootAgent([{ content: '最终回复' }])
    const loop = host.ctx.consume(AgentLoopKey)
    const reply = await loop.turn('test')
    expect(reply).toBe('最终回复')
  })
})

// ---- 含工具调用 ----

describe('AgentLoop 工具调用', () => {
  it('单工具：user → assistant(call) → tool/result → assistant', async () => {
    const host = await bootAgent([
      { content: '', toolCalls: [{ id: 'c1', name: 'calc', args: { expr: '1+1' } }] },
      { content: '1+1=2' },
    ])

    // 注册 calc 工具
    await host.mount(
      definePlugin(
        'tool:calc',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'calc',
            description: '计算器',
            handler: async (args) => {
              const { expr } = args as { expr: string }
              return expr === '1+1' ? 2 : 'unknown'
            },
          })
        },
        ['core/tools'],
      ),
    )

    const loop = host.ctx.consume(AgentLoopKey)
    const reply = await loop.turn('1+1=?')

    expect(reply).toBe('1+1=2')

    const log = host.ctx.consume(SessionLogKey)
    const types = log.events.map((e) => e.type)
    expect(types).toEqual([
      'turn/start',
      'user/message',
      'step/start',
      'assistant/message',   // 带 toolCalls
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',          // 工具结果回填后再问模型
      'assistant/message',   // 最终回复
      'step/end',
      'turn/end',
    ])
  })

  it('工具结果正确回填到 log 并被下次 deriveMessages 看到', async () => {
    const host = await bootAgent([
      { content: '', toolCalls: [{ id: 'c1', name: 'get', args: { key: 'name' } }] },
      { content: '名字是 Alice' },
    ])

    await host.mount(
      definePlugin(
        'tool:get',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'get',
            description: '取值',
            handler: async () => 'Alice',
          })
        },
        ['core/tools'],
      ),
    )

    const loop = host.ctx.consume(AgentLoopKey)
    await loop.turn('我叫什么？')

    const log = host.ctx.consume(SessionLogKey)
    const messages = log.deriveMessages()

    // messages 应该是：user, assistant(带toolCalls), tool(结果), assistant(最终)
    expect(messages).toHaveLength(4)
    expect(messages[0]).toMatchObject({ role: 'user', content: '我叫什么？' })
    expect(messages[1]).toMatchObject({ role: 'assistant' })
    expect(messages[1].toolCalls).toHaveLength(1)
    expect(messages[1].toolCalls![0]).toMatchObject({ name: 'get', args: { key: 'name' } })
    expect(messages[2]).toMatchObject({ role: 'tool', content: 'Alice', toolName: 'get', toolCallId: 'c1' })
    expect(messages[3]).toMatchObject({ role: 'assistant', content: '名字是 Alice' })
  })

  it('多工具链：连续调两个不同工具', async () => {
    const host = await bootAgent([
      { content: '', toolCalls: [{ id: 'c1', name: 'a', args: {} }] },
      { content: '', toolCalls: [{ id: 'c2', name: 'b', args: {} }] },
      { content: 'done' },
    ])

    const callOrder: string[] = []
    await host.mount(
      definePlugin(
        'tool:ab',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'a',
            description: '工具A',
            handler: async () => { callOrder.push('a'); return 'A结果' },
          })
          registerTool(ctx, registry, {
            name: 'b',
            description: '工具B',
            handler: async () => { callOrder.push('b'); return 'B结果' },
          })
        },
        ['core/tools'],
      ),
    )

    const loop = host.ctx.consume(AgentLoopKey)
    const reply = await loop.turn('链式调用')

    expect(reply).toBe('done')
    expect(callOrder).toEqual(['a', 'b'])

    // 应有 3 个 step
    const log = host.ctx.consume(SessionLogKey)
    const stepStarts = log.query('step/start')
    expect(stepStarts).toHaveLength(3)
  })

  it('一个 step 内多个工具调用', async () => {
    const host = await bootAgent([
      {
        content: '',
        toolCalls: [
          { id: 'c1', name: 'a', args: {} },
          { id: 'c2', name: 'b', args: {} },
        ],
      },
      { content: '两个都调了' },
    ])

    const results: string[] = []
    await host.mount(
      definePlugin(
        'tool:ab',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'a',
            description: 'A',
            handler: async () => { results.push('a'); return 1 },
          })
          registerTool(ctx, registry, {
            name: 'b',
            description: 'B',
            handler: async () => { results.push('b'); return 2 },
          })
        },
        ['core/tools'],
      ),
    )

    const loop = host.ctx.consume(AgentLoopKey)
    await loop.turn('同时调两个')

    expect(results).toEqual(['a', 'b'])
    const log = host.ctx.consume(SessionLogKey)
    expect(log.query('tool/call')).toHaveLength(2)
    expect(log.query('tool/result')).toHaveLength(2)
  })

  it('模型调未注册的工具 → 抛错', async () => {
    const host = await bootAgent([
      { content: '', toolCalls: [{ id: 'c1', name: 'nonexistent', args: {} }] },
    ])

    const loop = host.ctx.consume(AgentLoopKey)
    await expect(loop.turn('调不存在的工具')).rejects.toThrow(/not found/)
  })
})

// ---- 事件发射 ----

describe('AgentLoop 事件', () => {
  it('turn/step/tool 事件正确发射', async () => {
    const host = await bootAgent([
      { content: '', toolCalls: [{ id: 'c1', name: 'echo', args: { msg: 'hi' } }] },
      { content: 'echoed' },
    ])

    const events: { type: string; payload: unknown }[] = []
    host.ctx.on('turn/start', (p) => events.push({ type: 'turn/start', payload: p }))
    host.ctx.on('turn/end', (p) => events.push({ type: 'turn/end', payload: p }))
    host.ctx.on('step/start', (p) => events.push({ type: 'step/start', payload: p }))
    host.ctx.on('step/end', (p) => events.push({ type: 'step/end', payload: p }))
    host.ctx.on('tool/call', (p) => events.push({ type: 'tool/call', payload: p }))
    host.ctx.on('tool/result', (p) => events.push({ type: 'tool/result', payload: p }))

    await host.mount(
      definePlugin(
        'tool:echo',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'echo',
            description: '回声',
            handler: async (args) => (args as { msg: string }).msg,
          })
        },
        ['core/tools'],
      ),
    )

    const loop = host.ctx.consume(AgentLoopKey)
    await loop.turn('echo hi')

    const types = events.map((e) => e.type)
    expect(types).toEqual([
      'turn/start',
      'step/start',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'step/end',
      'turn/end',
    ])

    // 验证事件 payload
    expect(events[0].payload).toMatchObject({ content: 'echo hi' })
    expect(events[2].payload).toMatchObject({ name: 'echo', args: { msg: 'hi' } })
    expect(events[3].payload).toMatchObject({ name: 'echo', result: 'hi' })
  })
})

// ---- maxSteps 防死循环 ----

describe('AgentLoop maxSteps', () => {
  it('模型一直调工具时，达到 maxSteps 强制停止', async () => {
    // mock 一直返回工具调用，永远不给最终回复
    const endlessResponses = Array.from({ length: 100 }, () => ({
      content: '',
      toolCalls: [{ id: 'c', name: 'loop', args: {} }],
    }))

    const host = await bootAgent(endlessResponses)

    await host.mount(
      definePlugin(
        'tool:loop',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'loop',
            description: '死循环工具',
            handler: async () => 'again',
          })
        },
        ['core/tools'],
      ),
    )

    // 用 maxSteps=3 重建 agent loop
    await host.unmount('core/agent-loop')
    await host.mount(
      definePlugin(
        'core/agent-loop',
        (ctx) => {

          ctx.provide(AgentLoopKey, new AgentLoop(ctx, 3))
        },
        ['core/session', 'seam:llm', 'core/tools'],
      ),
    )

    const log = host.ctx.consume(SessionLogKey)
    const loop = host.ctx.consume(AgentLoopKey)
    await loop.turn('loop forever')

    // 应该恰好 3 个 step
    expect(log.query('step/start')).toHaveLength(3)
  })

  it('默认 maxSteps=20', async () => {
    const host = await bootAgent(
      Array.from({ length: 100 }, () => ({
        content: '',
        toolCalls: [{ id: 'c', name: 'loop', args: {} }],
      })),
    )

    await host.mount(
      definePlugin(
        'tool:loop',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'loop',
            description: '死循环',
            handler: async () => 'again',
          })
        },
        ['core/tools'],
      ),
    )

    const log = host.ctx.consume(SessionLogKey)
    const loop = host.ctx.consume(AgentLoopKey)
    await loop.turn('loop')

    expect(log.query('step/start')).toHaveLength(20)
  })
})

// ---- LLM seam 可替换 ----

describe('AgentLoop LLM seam 可替换', () => {
  it('换 LLM provider 后行为跟着变', async () => {
    // 先用 mock A（回复 "from A"）
    const host = await bootAgent([{ content: 'from A' }])

    const loop = host.ctx.consume(AgentLoopKey)
    const replyA = await loop.turn('hi')
    expect(replyA).toBe('from A')

    // 换 mock B（回复 "from B"）
    host.unmount('seam:llm')
    await host.boot([
      createLlmPlugin(createMockLlm([{ content: 'from B' }])),
      // agent-loop 依赖 seam:llm，连带卸载了，重装
      createAgentLoopPlugin(),
    ])

    const loop2 = host.ctx.consume(AgentLoopKey)
    const replyB = await loop2.turn('hi')
    expect(replyB).toBe('from B')
  })
})

// ---- 工具注册可逆 ----

describe('工具注册可逆', () => {
  it('工具插件卸载后工具从注册表消失', async () => {
    const host = await bootAgent([{ content: 'ok' }])

    await host.mount(
      definePlugin(
        'tool:temp',
        (ctx) => {
          const registry = ctx.consume(ToolRegistryKey)
          registerTool(ctx, registry, {
            name: 'temp',
            description: '临时工具',
            handler: async () => 'temp',
          })
        },
        ['core/tools'],
      ),
    )

    const registry = host.ctx.consume(ToolRegistryKey)
    expect(registry.get('temp')).toBeDefined()

    host.unmount('tool:temp')
    expect(registry.get('temp')).toBeUndefined()
  })
})