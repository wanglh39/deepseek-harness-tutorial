// ============================================================================
// session-log.test.ts —— 会话日志测试
// ============================================================================

import { describe, it, expect } from 'vitest'
import { PluginHost, definePlugin, SessionLog, createSessionPlugin, SessionLogKey } from '../src/index'

describe('SessionLog 基本操作', () => {
  it('append 分配递增 id', () => {
    const log = new SessionLog()
    const e1 = log.append('user/message', { content: 'a' })
    const e2 = log.append('user/message', { content: 'b' })
    expect(e1.id).toBe(0)
    expect(e2.id).toBe(1)
    expect(e1.type).toBe('user/message')
    expect(log.length).toBe(2)
  })

  it('events 是只读列表', () => {
    const log = new SessionLog()
    log.append('turn/start', {})
    expect(log.events.length).toBe(1)
    expect(log.last?.type).toBe('turn/start')
  })

  it('append 后事件不可变', () => {
    const log = new SessionLog()
    const e = log.append('user/message', { content: 'x' })
    // readonly 是 TS 编译期约束（运行时不抛错），这里验证结构正确
    expect(e.id).toBe(0)
    expect(e.type).toBe('user/message')
    expect((e.data as { content: string }).content).toBe('x')
  })

  it('query 按类型过滤', () => {
    const log = new SessionLog()
    log.append('user/message', { content: 'a' })
    log.append('assistant/message', { content: 'b' })
    log.append('user/message', { content: 'c' })
    expect(log.query('user/message').length).toBe(2)
    expect(log.query('assistant/message').length).toBe(1)
  })

  it('get by id', () => {
    const log = new SessionLog()
    log.append('user/message', { content: 'a' })
    const e2 = log.append('assistant/message', { content: 'b' })
    expect(log.get(e2.id)?.type).toBe('assistant/message')
    expect(log.get(999)).toBeUndefined()
  })
})

describe('deriveMessages 投影', () => {
  it('user/assistant 消息正确投影', () => {
    const log = new SessionLog()
    log.append('user/message', { content: '你好' })
    log.append('assistant/message', { content: '你好，我是助手' })

    const msgs = log.deriveMessages()
    expect(msgs).toEqual([
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，我是助手' },
    ])
  })

  it('tool/result 投影为 tool 消息', () => {
    const log = new SessionLog()
    log.append('user/message', { content: '查天气' })
    log.append('tool/call', { tool: 'weather', args: { city: '北京' }, callId: 'c1' })
    log.append('tool/result', { tool: 'weather', callId: 'c1', result: '晴 25℃' })

    const msgs = log.deriveMessages()
    expect(msgs).toEqual([
      { role: 'user', content: '查天气' },
      { role: 'tool', content: '晴 25℃', toolName: 'weather', toolCallId: 'c1' },
    ])
  })

  it('turn/step 事件不投影为消息', () => {
    const log = new SessionLog()
    log.append('turn/start', { turnId: 't1' })
    log.append('step/start', { stepId: 's1' })
    log.append('user/message', { content: 'hi' })
    log.append('step/end', {})
    log.append('turn/end', { turnId: 't1' })

    const msgs = log.deriveMessages()
    expect(msgs).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('tool/call 不单独投影（是 assistant 消息的一部分）', () => {
    const log = new SessionLog()
    log.append('tool/call', { tool: 'calc', args: {}, callId: 'c1' })
    expect(log.deriveMessages()).toEqual([])
  })

  it('多轮对话完整投影', () => {
    const log = new SessionLog()
    log.append('turn/start', {})
    log.append('user/message', { content: '1+1=?' })
    log.append('assistant/message', { content: '2' })
    log.append('turn/end', {})
    log.append('turn/start', {})
    log.append('user/message', { content: '2+2=?' })
    log.append('assistant/message', { content: '4' })
    log.append('turn/end', {})

    const msgs = log.deriveMessages()
    expect(msgs.map((m) => m.content)).toEqual(['1+1=?', '2', '2+2=?', '4'])
  })

  it('tool/result 非字符串结果被 JSON 序列化', () => {
    const log = new SessionLog()
    log.append('tool/result', { callId: 'c1', result: { temp: 25, humid: 60 } })
    const msgs = log.deriveMessages()
    expect(msgs[0]?.content).toBe(JSON.stringify({ temp: 25, humid: 60 }))
  })
})

describe('fork 分叉', () => {
  it('fork 复制全部事件', () => {
    const log = new SessionLog()
    log.append('user/message', { content: 'a' })
    log.append('assistant/message', { content: 'b' })

    const forked = log.fork()
    expect(forked.length).toBe(2)
    expect(forked.deriveMessages()).toEqual(log.deriveMessages())
  })

  it('fork with boundary 只复制到边界', () => {
    const log = new SessionLog()
    const e0 = log.append('user/message', { content: 'a' })
    const e1 = log.append('user/message', { content: 'b' })
    log.append('user/message', { content: 'c' })

    const forked = log.fork(e1.id)
    expect(forked.length).toBe(2)
    expect(forked.deriveMessages().map((m) => m.content)).toEqual(['a', 'b'])
  })

  it('fork 后独立演化，不影响原 log', () => {
    const log = new SessionLog()
    log.append('user/message', { content: 'a' })

    const forked = log.fork()
    forked.append('user/message', { content: 'fork-only' })

    expect(log.length).toBe(1)
    expect(forked.length).toBe(2)
    expect(forked.deriveMessages().map((m) => m.content)).toEqual(['a', 'fork-only'])
  })

  it('fork 的 fork 也能工作', () => {
    const log = new SessionLog()
    log.append('user/message', { content: 'a' })
    log.append('user/message', { content: 'b' })

    const f1 = log.fork(0)
    f1.append('user/message', { content: 'c' })

    const f2 = f1.fork()
    expect(f2.length).toBe(2)
  })
})

describe('Session 插件集成', () => {
  it('install 后能 consume SessionLog', async () => {
    const host = new PluginHost()
    await host.boot([
      createSessionPlugin(),
      definePlugin('user', (ctx) => {
        const log = ctx.consume(SessionLogKey)
        log.append('user/message', { content: 'hello' })
      }, ['core/session']),
    ])

    const log = host.ctx.consume(SessionLogKey)
    expect(log.length).toBe(1)
    expect(log.deriveMessages()).toEqual([{ role: 'user', content: 'hello' }])
  })

  it('unmount session 插件后 SessionLog 消失', async () => {
    const host = new PluginHost()
    await host.boot([createSessionPlugin()])

    expect(host.ctx.tryConsume(SessionLogKey)).toBeDefined()
    host.unmount('core/session')
    expect(host.ctx.tryConsume(SessionLogKey)).toBeUndefined()
  })

  it('未安装 session 插件时 consume 抛错', async () => {
    const host = new PluginHost()
    await expect(
      host.mount(
        definePlugin('bad', (ctx) => {
          ctx.consume(SessionLogKey)
        }),
      ),
    ).rejects.toThrow(/not provided/)
  })
})