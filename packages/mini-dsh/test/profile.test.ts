// ============================================================================
// profile.test.ts —— Profile/Bundle 配置组合测试
// ============================================================================

import { describe, it, expect } from 'vitest'
import {
  PluginHost,
  definePlugin,
  defineProfile,
  defineBundle,
  resolveConfig,
  resolvePlugins,
  bootBundle,
  ConfigKey,
  createSessionPlugin,
  createToolRegistryPlugin,
  createLlmPlugin,
  createMockLlm,
  createAgentLoopPlugin,
  AgentLoopKey,
  serviceKey,
} from '../src/index'

// ---- 基本构造 ----

describe('Profile/Bundle 构造', () => {
  it('defineProfile', () => {
    const p = defineProfile('dev', [], { 'llm.backend': 'mock' })
    expect(p.name).toBe('dev')
    expect(p.config).toEqual({ 'llm.backend': 'mock' })
    expect(p.plugins).toEqual([])
  })

  it('defineBundle', () => {
    const b = defineBundle('my-bundle', ['base', 'dev'], { 'agent.maxSteps': 10 })
    expect(b.name).toBe('my-bundle')
    expect(b.profiles).toEqual(['base', 'dev'])
    expect(b.overrides).toEqual({ 'agent.maxSteps': 10 })
  })

  it('默认空值', () => {
    const p = defineProfile('x')
    const b = defineBundle('y')
    expect(p.plugins).toEqual([])
    expect(p.config).toEqual({})
    expect(b.profiles).toEqual([])
    expect(b.overrides).toEqual({})
  })
})

// ---- resolveConfig ----

describe('resolveConfig 配置叠加', () => {
  it('单 profile', () => {
    const profiles = {
      base: defineProfile('base', [], { 'a': 1, 'b': 2 }),
    }
    const bundle = defineBundle('test', ['base'])
    expect(resolveConfig(profiles, bundle)).toEqual({ a: 1, b: 2 })
  })

  it('多 profile 叠加，后覆盖前', () => {
    const profiles = {
      base: defineProfile('base', [], { 'a': 1, 'b': 2 }),
      dev: defineProfile('dev', [], { 'b': 99, 'c': 3 }),
    }
    const bundle = defineBundle('test', ['base', 'dev'])
    // base: {a:1, b:2} → dev: {b:99, c:3} → {a:1, b:99, c:3}
    expect(resolveConfig(profiles, bundle)).toEqual({ a: 1, b: 99, c: 3 })
  })

  it('bundle.overrides 最后覆盖', () => {
    const profiles = {
      base: defineProfile('base', [], { 'agent.maxSteps': 20 }),
    }
    const bundle = defineBundle('test', ['base'], { 'agent.maxSteps': 5 })
    expect(resolveConfig(profiles, bundle)).toEqual({ 'agent.maxSteps': 5 })
  })

  it('三层覆盖：base → profile → overrides', () => {
    const profiles = {
      base: defineProfile('base', [], { 'x': 'base', 'y': 'base' }),
      prod: defineProfile('prod', [], { 'y': 'prod', 'z': 'prod' }),
    }
    const bundle = defineBundle('test', ['base', 'prod'], { 'z': 'cli' })
    expect(resolveConfig(profiles, bundle)).toEqual({
      x: 'base',   // 只有 base 设
      y: 'prod',   // prod 覆盖 base
      z: 'cli',    // overrides 覆盖 prod
    })
  })

  it('引用未知 profile → 抛错', () => {
    const profiles = { base: defineProfile('base') }
    const bundle = defineBundle('test', ['nonexistent'])
    expect(() => resolveConfig(profiles, bundle)).toThrow(/unknown profile "nonexistent"/)
  })
})

// ---- resolvePlugins ----

describe('resolvePlugins 插件合并', () => {
  it('多 profile 插件合并', () => {
    const p1 = definePlugin('a', () => {})
    const p2 = definePlugin('b', () => {})
    const profiles = {
      base: defineProfile('base', [p1]),
      ext: defineProfile('ext', [p2]),
    }
    const bundle = defineBundle('test', ['base', 'ext'])
    const plugins = resolvePlugins(profiles, bundle)
    expect(plugins.map((p) => p.name)).toEqual(['a', 'b'])
  })

  it('同名插件去重（保留先出现的）', () => {
    const p1 = definePlugin('shared', () => {})
    const p2 = definePlugin('shared', () => {})
    const profiles = {
      base: defineProfile('base', [p1]),
      ext: defineProfile('ext', [p2]),
    }
    const bundle = defineBundle('test', ['base', 'ext'])
    const plugins = resolvePlugins(profiles, bundle)
    expect(plugins).toHaveLength(1)
    expect(plugins[0]).toBe(p1) // 保留第一个
  })

  it('引用未知 profile → 抛错', () => {
    const profiles = { base: defineProfile('base') }
    const bundle = defineBundle('test', ['nope'])
    expect(() => resolvePlugins(profiles, bundle)).toThrow(/unknown profile "nope"/)
  })
})

// ---- bootBundle ----

describe('bootBundle', () => {
  it('config 可从 ctx 读', async () => {
    const profiles = {
      base: defineProfile('base', [], { 'agent.maxSteps': 20, 'llm.model': 'deepseek-chat' }),
    }
    const bundle = defineBundle('test', ['base'], { 'agent.maxSteps': 10 })

    const host = new PluginHost()
    await bootBundle(host, profiles, bundle)

    const config = host.ctx.consume(ConfigKey)
    expect(config['agent.maxSteps']).toBe(10)  // overrides 覆盖
    expect(config['llm.model']).toBe('deepseek-chat')  // 来自 base
  })

  it('插件能读 config', async () => {
    const MyKey = serviceKey<string>('my-service')
    const profiles = {
      base: defineProfile('base', [
        definePlugin('my-plugin', (ctx) => {
          const config = ctx.consume(ConfigKey)
          ctx.provide(MyKey, config['my.value'] as string)
        }, ['core/config']),
      ], { 'my.value': 'hello' }),
    }
    const bundle = defineBundle('test', ['base'])

    const host = new PluginHost()
    await bootBundle(host, profiles, bundle)

    expect(host.ctx.consume(MyKey)).toBe('hello')
  })

  it('core/config 先于其他插件 install', async () => {
    const order: string[] = []
    const profiles = {
      base: defineProfile('base', [
        definePlugin('my-plugin', (ctx) => {
          ctx.consume(ConfigKey) // 如果 config 未 provide，这里会抛错
          order.push('my-plugin')
        }, ['core/config']),
      ], {}),
    }
    const bundle = defineBundle('test', ['base'])

    const host = new PluginHost()
    await bootBundle(host, profiles, bundle)

    expect(order).toEqual(['my-plugin']) // 没抛错说明 config 已 provide
  })
})

// ---- 端到端：dev vs prod ----

describe('端到端：dev vs prod bundle', () => {
  it('dev bundle 用 mock LLM，prod bundle 用另一个 mock', async () => {
    const mockDev = createMockLlm([{ content: 'from dev mock' }])
    const mockProd = createMockLlm([{ content: 'from prod mock' }])

    const profiles = {
      base: defineProfile('base', [
        createSessionPlugin(),
        createToolRegistryPlugin(),
        createAgentLoopPlugin(),
      ], { 'agent.maxSteps': 20 }),
      dev: defineProfile('dev', [
        createLlmPlugin(mockDev),
      ], { 'llm.backend': 'mock' }),
      prod: defineProfile('prod', [
        createLlmPlugin(mockProd),
      ], { 'llm.backend': 'mock', 'agent.maxSteps': 10 }),
    }

    // dev bundle
    const hostDev = new PluginHost()
    await bootBundle(hostDev, profiles, defineBundle('dev', ['base', 'dev']))
    const loopDev = hostDev.ctx.consume(AgentLoopKey)
    const replyDev = await loopDev.turn('hi')
    expect(replyDev).toBe('from dev mock')
    expect(hostDev.ctx.consume(ConfigKey)['agent.maxSteps']).toBe(20)

    // prod bundle（maxSteps 被 prod profile 覆盖成 10）
    const hostProd = new PluginHost()
    await bootBundle(hostProd, profiles, defineBundle('prod', ['base', 'prod']))
    const loopProd = hostProd.ctx.consume(AgentLoopKey)
    const replyProd = await loopProd.turn('hi')
    expect(replyProd).toBe('from prod mock')
    expect(hostProd.ctx.consume(ConfigKey)['agent.maxSteps']).toBe(10)
  })

  it('CLI overrides 覆盖 profile 配置', async () => {
    const profiles = {
      base: defineProfile('base', [
        createSessionPlugin(),
        createToolRegistryPlugin(),
        createLlmPlugin(createMockLlm([{ content: 'ok' }])),
        createAgentLoopPlugin(),
      ], { 'agent.maxSteps': 20 }),
    }

    // 模拟 CLI 传 --maxSteps=3
    const host = new PluginHost()
    await bootBundle(host, profiles, defineBundle('cli', ['base'], { 'agent.maxSteps': 3 }))

    const config = host.ctx.consume(ConfigKey)
    expect(config['agent.maxSteps']).toBe(3) // CLI 覆盖
  })
})