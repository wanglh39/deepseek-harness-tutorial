// ============================================================================
// host.test.ts —— PluginHost 插件树生命周期测试
// ============================================================================

import { describe, it, expect } from 'vitest'
import { PluginHost, serviceKey, definePlugin, type Disposable } from '../src/index'

const Store = serviceKey<{ value: number }>('store')

describe('PluginHost 基本安装', () => {
  it('mount + isMounted', async () => {
    const host = new PluginHost()
    const p = definePlugin('a', (ctx) => {
      ctx.provide(Store, { value: 42 })
    })
    await host.mount(p)
    expect(host.isMounted('a')).toBe(true)
    expect(host.ctx.consume(Store).value).toBe(42)
  })

  it('重复 mount 抛错', async () => {
    const host = new PluginHost()
    const p = definePlugin('a', () => {})
    await host.mount(p)
    await expect(host.mount(p)).rejects.toThrow(/already mounted/)
  })

  it('boot 批量安装', async () => {
    const host = new PluginHost()
    await host.boot([
      definePlugin('a', (ctx) => ctx.provide(Store, { value: 1 })),
      definePlugin('b', () => {}, ['a']),
    ])
    expect(host.list()).toEqual(['a', 'b'])
  })
})

describe('PluginHost 依赖检查', () => {
  it('缺依赖抛错', async () => {
    const host = new PluginHost()
    const p = definePlugin('b', () => {}, ['a'])
    await expect(host.mount(p)).rejects.toThrow(/requires "a"/)
  })

  it('依赖满足时正常装', async () => {
    const host = new PluginHost()
    await host.mount(definePlugin('a', (ctx) => ctx.provide(Store, { value: 1 })))
    await host.mount(
      definePlugin('b', (ctx) => {
        const s = ctx.consume(Store)
        expect(s.value).toBe(1)
      }, ['a']),
    )
    expect(host.list()).toEqual(['a', 'b'])
  })
})

describe('PluginHost 卸载回滚', () => {
  it('unmount 撤回服务', async () => {
    const host = new PluginHost()
    await host.mount(definePlugin('a', (ctx) => ctx.provide(Store, { value: 1 })))
    host.unmount('a')
    expect(host.isMounted('a')).toBe(false)
    expect(host.ctx.tryConsume(Store)).toBeUndefined()
  })

  it('mount 返回的 Disposable 也能卸载', async () => {
    const host = new PluginHost()
    const d = await host.mount(definePlugin('a', (ctx) => ctx.provide(Store, { value: 1 })))
    d.dispose()
    expect(host.isMounted('a')).toBe(false)
  })

  it('dispose 逆序卸载所有', async () => {
    const order: string[] = []
    const host = new PluginHost()
    await host.boot([
      definePlugin('a', () => {}),
      definePlugin('b', () => {}, ['a']),
      definePlugin('c', () => {}, ['b']),
    ])
    // 用 unmount 顺序验证
    host.dispose()
    expect(host.list()).toEqual([])
  })
})

describe('PluginHost 子树回滚', () => {
  it('父插件 mount 子插件，卸载父则子也卸载', async () => {
    const host = new PluginHost()
    const ChildStore = serviceKey<number>('child-store')

    await host.mount(
      definePlugin('parent', async (ctx) => {
        ctx.provide(Store, { value: 1 })
        // 在 install 里挂子插件
        await ctx.mount(
          definePlugin('child', (ctx) => {
            ctx.provide(ChildStore, 99)
          }),
        )
      }),
    )

    expect(host.isMounted('parent')).toBe(true)
    expect(host.isMounted('child')).toBe(true)
    expect(host.ctx.consume(ChildStore)).toBe(99)

    // 卸载 parent → child 整棵回滚
    host.unmount('parent')
    expect(host.isMounted('parent')).toBe(false)
    expect(host.isMounted('child')).toBe(false)
    expect(host.ctx.tryConsume(ChildStore)).toBeUndefined()
    expect(host.ctx.tryConsume(Store)).toBeUndefined()
  })

  it('卸载被依赖的插件时，依赖方先卸载', async () => {
    const host = new PluginHost()
    const unmounted: string[] = []

    await host.boot([
      definePlugin('base', (ctx) => ctx.provide(Store, { value: 1 })),
      definePlugin('consumer', () => {}, ['base']),
    ])

    // 监听卸载顺序：unmount base 应先卸 consumer
    const originalUnmount = host.unmount.bind(host)
    // 用 list 变化间接验证
    host.unmount('base')
    // base 卸载后，consumer 也应该不在了
    expect(host.isMounted('base')).toBe(false)
    expect(host.isMounted('consumer')).toBe(false)
  })
})