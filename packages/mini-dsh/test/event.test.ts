// ============================================================================
// event.test.ts —— 类型化事件测试（serial + waterfall + 可逆 + 事务性）
// ============================================================================

import { describe, it, expect, vi } from 'vitest'
import { PluginHost, definePlugin, serviceKey } from '../src/index'

// ---- Serial 事件 ----

describe('Serial 事件', () => {
  it('on + emit 基本流程', async () => {
    const host = new PluginHost()
    const fn = vi.fn()

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.on<{ msg: string }>('greet', (p) => fn(p.msg))
      }),
    )

    await host.ctx.emit('greet', { msg: 'hi' })
    expect(fn).toHaveBeenCalledWith('hi')
  })

  it('多个监听器按注册顺序执行', async () => {
    const host = new PluginHost()
    const order: number[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.on('e', () => order.push(1))
        ctx.on('e', () => order.push(2))
        ctx.on('e', () => order.push(3))
      }),
    )

    await host.ctx.emit('e', undefined)
    expect(order).toEqual([1, 2, 3])
  })

  it('异步监听器依次 await', async () => {
    const host = new PluginHost()
    const order: string[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.on('e', async () => {
          await Promise.resolve()
          order.push('slow')
        })
        ctx.on('e', async () => order.push('fast'))
      }),
    )

    await host.ctx.emit('e', undefined)
    expect(order).toEqual(['slow', 'fast'])
  })

  it('未注册事件 emit 不报错', async () => {
    const host = new PluginHost()
    await expect(host.ctx.emit('nope', null)).resolves.toBeUndefined()
  })
})

// ---- Waterfall 事件 ----

describe('Waterfall 事件', () => {
  it('无 handler 时直接执行 terminal', async () => {
    const host = new PluginHost()
    await host.mount(definePlugin('p', () => {}))
    const result = await host.ctx.emitWaterfall('req', { x: 1 }, async (p) => p.x * 10)
    expect(result).toBe(10)
  })

  it('洋葱模型：before/after 顺序正确', async () => {
    const host = new PluginHost()
    const log: string[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.onWaterfall<{ x: number }, number>('req', async (p, next) => {
          log.push('A-before')
          const r = await next(p)
          log.push('A-after')
          return r
        })
        ctx.onWaterfall<{ x: number }, number>('req', async (p, next) => {
          log.push('B-before')
          const r = await next(p)
          log.push('B-after')
          return r
        })
      }),
    )

    const result = await host.ctx.emitWaterfall('req', { x: 5 }, async (p) => {
      log.push('terminal')
      return p.x * 2
    })

    expect(log).toEqual(['A-before', 'B-before', 'terminal', 'B-after', 'A-after'])
    expect(result).toBe(10)
  })

  it('handler 不调 next → 拦截（terminal 不执行）', async () => {
    const host = new PluginHost()
    const log: string[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.onWaterfall<{ x: number }, number>('req', async (p, next) => {
          log.push('intercepted')
          return 999  // 不调 next，直接返回
        })
      }),
    )

    const result = await host.ctx.emitWaterfall('req', { x: 1 }, async (p) => {
      log.push('terminal')
      return p.x
    })

    expect(result).toBe(999)
    expect(log).toEqual(['intercepted'])
  })

  it('handler 可修改 payload', async () => {
    const host = new PluginHost()

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.onWaterfall<{ x: number }, number>('req', async (p, next) => {
          return next({ x: p.x + 100 })  // 修改 payload
        })
      }),
    )

    const result = await host.ctx.emitWaterfall('req', { x: 1 }, async (p) => p.x)
    expect(result).toBe(101)
  })

  it('handler 可修改返回值（后置处理）', async () => {
    const host = new PluginHost()

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.onWaterfall<{ x: number }, number>('req', async (p, next) => {
          const r = await next(p)
          return r * 10  // 放大返回值
        })
      }),
    )

    const result = await host.ctx.emitWaterfall('req', { x: 5 }, async (p) => p.x)
    expect(result).toBe(50)
  })
})

// ---- 事件可逆（卸载/回滚自动撤销监听） ----

describe('事件可逆 effect', () => {
  it('unmount 后 serial 监听器不再触发', async () => {
    const host = new PluginHost()
    const fn = vi.fn()

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.on('e', () => fn())
      }),
    )

    await host.ctx.emit('e', null)
    expect(fn).toHaveBeenCalledTimes(1)

    host.unmount('p')
    await host.ctx.emit('e', null)
    expect(fn).toHaveBeenCalledTimes(1) // 没增加
  })

  it('unmount 后 waterfall handler 不再参与链条', async () => {
    const host = new PluginHost()
    const log: string[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.onWaterfall('req', async (p, next) => {
          log.push('handler')
          return next(p)
        })
      }),
    )

    await host.ctx.emitWaterfall('req', 1, async (p) => p)
    expect(log).toEqual(['handler'])

    host.unmount('p')
    await host.ctx.emitWaterfall('req', 1, async (p) => p)
    expect(log).toEqual(['handler']) // 没增加
  })

  it('install 失败 → 已注册的事件监听回滚', async () => {
    const host = new PluginHost()
    const fn = vi.fn()

    await expect(
      host.mount(
        definePlugin('p', (ctx) => {
          ctx.on('e', () => fn())
          throw new Error('fail')
        }),
      ),
    ).rejects.toThrow('fail')

    // 监听器已回滚，emit 不触发
    await host.ctx.emit('e', null)
    expect(fn).not.toHaveBeenCalled()
  })
})

// ---- 事件 + 服务组合 ----

describe('事件与服务组合', () => {
  it('插件 A 发事件，插件 B 监听并往 ctx 写服务', async () => {
    const host = new PluginHost()
    const Result = serviceKey<number>('result')

    await host.boot([
      definePlugin('emitter', () => {}),
      definePlugin('listener', (ctx) => {
        ctx.on<{ value: number }>('compute', (p) => {
          ctx.provide(Result, p.value * 2)
        })
      }, ['emitter']),
    ])

    await host.ctx.emit('compute', { value: 21 })
    expect(host.ctx.consume(Result)).toBe(42)
  })
})