// ============================================================================
// effect.test.ts —— 可逆 effect API + 事务性回滚测试
// ============================================================================

import { describe, it, expect } from 'vitest'
import { PluginHost, serviceKey, definePlugin } from '../src/index'

const Store = serviceKey<number>('store')

describe('effect API: onDispose', () => {
  it('onDispose 在 unmount 时被调用', async () => {
    const host = new PluginHost()
    const disposed: string[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.onDispose(() => disposed.push('cleanup'))
      }),
    )

    host.unmount('p')
    expect(disposed).toEqual(['cleanup'])
  })

  it('多个 onDispose 逆序调用', async () => {
    const host = new PluginHost()
    const order: number[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.onDispose(() => order.push(1))
        ctx.onDispose(() => order.push(2))
        ctx.onDispose(() => order.push(3))
      }),
    )

    host.unmount('p')
    expect(order).toEqual([3, 2, 1])
  })
})

describe('effect API: effect', () => {
  it('effect 执行 run，回滚时调用 undo', async () => {
    const host = new PluginHost()
    const log: string[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.effect(() => {
          log.push('run')
          return () => log.push('undo')
        })
      }),
    )

    expect(log).toEqual(['run'])
    host.unmount('p')
    expect(log).toEqual(['run', 'undo'])
  })

  it('effectAsync 异步副作用', async () => {
    const host = new PluginHost()
    const log: string[] = []

    await host.mount(
      definePlugin('p', async (ctx) => {
        await ctx.effectAsync(async () => {
          log.push('run-async')
          return () => log.push('undo-async')
        })
      }),
    )

    expect(log).toEqual(['run-async'])
    host.unmount('p')
    expect(log).toEqual(['run-async', 'undo-async'])
  })

  it('effect + provide 混合，回滚时都撤销', async () => {
    const host = new PluginHost()
    const log: string[] = []

    await host.mount(
      definePlugin('p', (ctx) => {
        ctx.provide(Store, 42)
        ctx.effect(() => {
          log.push('did')
          return () => log.push('undid')
        })
      }),
    )

    expect(host.ctx.consume(Store)).toBe(42)
    host.unmount('p')
    expect(host.ctx.tryConsume(Store)).toBeUndefined()
    expect(log).toEqual(['did', 'undid'])
  })
})

describe('事务性回滚: install 失败', () => {
  it('install 抛错 → 已 provide 的服务回滚', async () => {
    const host = new PluginHost()

    await expect(
      host.mount(
        definePlugin('p', (ctx) => {
          ctx.provide(Store, 1)
          throw new Error('install failed')
        }),
      ),
    ).rejects.toThrow('install failed')

    // 服务应已回滚
    expect(host.ctx.tryConsume(Store)).toBeUndefined()
  })

  it('install 抛错 → 已 onDispose 的被调用', async () => {
    const host = new PluginHost()
    const disposed: string[] = []

    await expect(
      host.mount(
        definePlugin('p', (ctx) => {
          ctx.onDispose(() => disposed.push('rollback'))
          throw new Error('boom')
        }),
      ),
    ).rejects.toThrow('boom')

    expect(disposed).toEqual(['rollback'])
  })

  it('install 抛错 → 插件不记录为已装', async () => {
    const host = new PluginHost()

    await expect(
      host.mount(definePlugin('p', () => { throw new Error('x') })),
    ).rejects.toThrow('x')

    expect(host.isMounted('p')).toBe(false)
    expect(host.list()).toEqual([])
  })

  it('install 抛错 → 错误重新抛出', async () => {
    const host = new PluginHost()
    const err = new Error('specific')

    await expect(
      host.mount(definePlugin('p', () => { throw err })),
    ).rejects.toBe(err)
  })
})

describe('事务性回滚: 子插件失败', () => {
  it('子插件 mount 失败 → 父插件也回滚', async () => {
    const host = new PluginHost()
    const parentDisposed: string[] = []

    await expect(
      host.mount(
        definePlugin('parent', async (ctx) => {
          ctx.provide(Store, 1)
          ctx.onDispose(() => parentDisposed.push('parent-rollback'))
          // 挂一个会失败的子插件
          await ctx.mount(
            definePlugin('child', () => { throw new Error('child-fail') }),
          )
        }),
      ),
    ).rejects.toThrow('child-fail')

    // 父也回滚了
    expect(host.isMounted('parent')).toBe(false)
    expect(host.isMounted('child')).toBe(false)
    expect(host.ctx.tryConsume(Store)).toBeUndefined()
    expect(parentDisposed).toEqual(['parent-rollback'])
  })

  it('先成功的子插件在后续失败时也回滚', async () => {
    const host = new PluginHost()
    const ChildA = serviceKey<string>('child-a')
    const childADisposed: string[] = []

    await expect(
      host.mount(
        definePlugin('parent', async (ctx) => {
          // 先成功挂 childA
          await ctx.mount(
            definePlugin('childA', (ctx) => {
              ctx.provide(ChildA, 'a')
              ctx.onDispose(() => childADisposed.push('childA-rollback'))
            }),
          )
          // 再挂 childB，失败
          await ctx.mount(
            definePlugin('childB', () => { throw new Error('childB-fail') }),
          )
        }),
      ),
    ).rejects.toThrow('childB-fail')

    // 整个 parent 事务回滚：childA 也消失
    expect(host.isMounted('parent')).toBe(false)
    expect(host.isMounted('childA')).toBe(false)
    expect(host.ctx.tryConsume(ChildA)).toBeUndefined()
    expect(childADisposed).toEqual(['childA-rollback'])
  })
})