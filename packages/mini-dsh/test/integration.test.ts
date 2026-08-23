// ============================================================================
// integration.test.ts —— 端到端集成测试（createMiniDsh 完整对话流）
// ============================================================================

import { describe, it, expect } from 'vitest'
import {
  createMiniDsh,
  createMockLlm,
  definePlugin,
  registerTool,
  ToolRegistryKey,
} from '../src/index'

// ---- 基本对话 ----

describe('createMiniDsh 基本对话', () => {
  it('mock LLM 一轮对话', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([{ content: '你好！我是 mini-dsh 助手。' }]),
    })
    const reply = await dsh.turn('你好')
    expect(reply).toBe('你好！我是 mini-dsh 助手。')
  })

  it('无 apiKey 无 llm → 默认 mock', async () => {
    const dsh = await createMiniDsh()
    const reply = await dsh.turn('hi')
    expect(reply).toContain('mock')
  })
})

// ---- 工具调用端到端 ----

describe('createMiniDsh 工具调用', () => {
  it('calc 工具：模型调 calc → 结果回填 → 最终回复', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '', toolCalls: [{ id: 'c1', name: 'calc', args: { expr: '1+2*3' } }] },
        { content: '1+2*3=7' },
      ]),
    })

    const reply = await dsh.turn('算 1+2*3')
    expect(reply).toBe('1+2*3=7')

    // 验证 log 记录了完整事件流
    const types = dsh.log.events.map((e) => e.type)
    expect(types).toContain('tool/call')
    expect(types).toContain('tool/result')
  })

  it('echo 工具', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '', toolCalls: [{ id: 'c1', name: 'echo', args: { msg: 'hello' } }] },
        { content: 'echoed: hello' },
      ]),
    })
    const reply = await dsh.turn('echo hello')
    expect(reply).toBe('echoed: hello')
  })

  it('内存 FS 工具：writeFile → readFile', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '', toolCalls: [{ id: 'c1', name: 'writeFile', args: { path: '/test.txt', content: 'hello fs' } }] },
        { content: '', toolCalls: [{ id: 'c2', name: 'readFile', args: { path: '/test.txt' } }] },
        { content: '文件内容是 "hello fs"' },
      ]),
    })
    const reply = await dsh.turn('写文件再读出来')
    expect(reply).toBe('文件内容是 "hello fs"')
  })

  it('工具 schema 验证：非法参数 → 抛错', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '', toolCalls: [{ id: 'c1', name: 'calc', args: {} }] }, // 缺 expr
      ]),
    })
    await expect(dsh.turn('算')).rejects.toThrow(/missing required property/)
  })
})

// ---- 多轮对话 ----

describe('createMiniDsh 多轮对话', () => {
  it('连续两轮，log 累积', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '第一轮回复' },
        { content: '第二轮回复' },
      ]),
    })

    const r1 = await dsh.turn('第一轮')
    const r2 = await dsh.turn('第二轮')

    expect(r1).toBe('第一轮回复')
    expect(r2).toBe('第二轮回复')

    // 两轮的 log
    const turnStarts = dsh.log.query('turn/start')
    expect(turnStarts).toHaveLength(2)
  })
})

// ---- 配置 ----

describe('createMiniDsh 配置', () => {
  it('config 可读', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([{ content: 'ok' }]),
      maxSteps: 5,
    })
    expect(dsh.config['agent.maxSteps']).toBe(5)
  })

  it('自定义 LLM 优先于 apiKey', async () => {
    const dsh = await createMiniDsh({
      apiKey: 'sk-should-not-use',
      llm: createMockLlm([{ content: 'from custom llm' }]),
    })
    const reply = await dsh.turn('hi')
    expect(reply).toBe('from custom llm')
  })
})

// ---- 额外插件 ----

describe('createMiniDsh 额外插件', () => {
  it('extraPlugins 注册额外工具', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '', toolCalls: [{ id: 'c1', name: 'custom', args: {} }] },
        { content: 'custom tool called' },
      ]),
      extraPlugins: [
        definePlugin(
          'tool:custom',
          (ctx) => {
            const registry = ctx.consume(ToolRegistryKey)
            registerTool(ctx, registry, {
              name: 'custom',
              description: '自定义工具',
              handler: async () => 'custom result',
            })
          },
          ['core/tools'],
        ),
      ],
    })

    const reply = await dsh.turn('调自定义工具')
    expect(reply).toBe('custom tool called')
    expect(dsh.registry.get('custom')).toBeDefined()
  })
})

// ---- 完整事件流 ----

describe('createMiniDsh 完整事件流', () => {
  it('含工具调用的完整事件序列', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '', toolCalls: [{ id: 'c1', name: 'echo', args: { msg: 'test' } }] },
        { content: 'done' },
      ]),
    })

    await dsh.turn('echo test')

    const types = dsh.log.events.map((e) => e.type)
    expect(types).toEqual([
      'turn/start',
      'user/message',
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
  })

  it('deriveMessages 投影正确', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([
        { content: '', toolCalls: [{ id: 'c1', name: 'echo', args: { msg: 'hi' } }] },
        { content: 'echoed' },
      ]),
    })

    await dsh.turn('echo hi')
    const messages = dsh.log.deriveMessages()

    expect(messages).toHaveLength(4)
    expect(messages[0].role).toBe('user')
    expect(messages[1].role).toBe('assistant')
    expect(messages[1].toolCalls).toHaveLength(1)
    expect(messages[2].role).toBe('tool')
    expect(messages[2].content).toBe('hi')
    expect(messages[3].role).toBe('assistant')
    expect(messages[3].content).toBe('echoed')
  })
})

// ---- registry 可访问 ----

describe('createMiniDsh registry', () => {
  it('内置工具已注册', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([{ content: 'ok' }]),
    })
    expect(dsh.registry.get('calc')).toBeDefined()
    expect(dsh.registry.get('echo')).toBeDefined()
    expect(dsh.registry.get('readFile')).toBeDefined()
    expect(dsh.registry.get('writeFile')).toBeDefined()
    expect(dsh.registry.get('listDir')).toBeDefined()
  })

  it('specs 含所有内置工具', async () => {
    const dsh = await createMiniDsh({
      llm: createMockLlm([{ content: 'ok' }]),
    })
    const names = dsh.registry.specs().map((s) => s.name)
    expect(names).toContain('calc')
    expect(names).toContain('echo')
    expect(names).toContain('readFile')
    expect(names).toContain('writeFile')
    expect(names).toContain('listDir')
  })
})