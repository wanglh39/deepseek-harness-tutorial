// ============================================================================
// plugin-registry.test.ts —— Context + PluginRegistry 测试
// ============================================================================

import { describe, it, expect } from 'vitest'
import { AppContext } from '../src/context'
import { PluginRegistry } from '../src/plugin-registry'
import type { Plugin } from '../src/types'

describe('AppContext', () => {
  it('registerService + getService', () => {
    const ctx = new AppContext()
    const d = ctx.registerService('kv', { get: () => 1 }, 'test')
    expect(ctx.has('kv')).toBe(true)
    expect(ctx.getService<{ get: () => number }>('kv')?.get()).toBe(1)
    d.dispose()
    expect(ctx.has('kv')).toBe(false)
  })

  it('dispose 回滚注册', () => {
    const ctx = new AppContext()
    const d = ctx.registerService('s', 'value', 'owner')
    expect(ctx.has('s')).toBe(true)
    d.dispose()
    expect(ctx.has('s')).toBe(false)
    expect(ctx.getService('s')).toBeUndefined()
  })

  it('后注册覆盖先注册，先注册者 dispose 不误删', () => {
    const ctx = new AppContext()
    const d1 = ctx.registerService('kv', 1, 'a')
    const d2 = ctx.registerService('kv', 2, 'b')
    // 现在 kv 归 b
    expect(ctx.getService<number>('kv')).toBe(2)
    // a 卸载，不应影响 b 的服务
    d1.dispose()
    expect(ctx.getService<number>('kv')).toBe(2)
    // b 卸载，才真正移除
    d2.dispose()
    expect(ctx.has('kv')).toBe(false)
  })
})

describe('PluginRegistry', () => {
  it('install + uninstall 生命周期', async () => {
    const ctx = new AppContext()
    const reg = new PluginRegistry()
    const disposed: string[] = []

    const p: Plugin = {
      name: 'p1',
      install(ctx) {
        const s = ctx.registerService('s1', 'hello', 'p1')
        return {
          dispose() {
            disposed.push('p1')
            s.dispose()
          },
        }
      },
    }

    await reg.install(p, ctx)
    expect(ctx.has('s1')).toBe(true)
    expect(reg.list()).toEqual(['p1'])

    reg.uninstall('p1')
    expect(ctx.has('s1')).toBe(false)
    expect(disposed).toEqual(['p1'])
  })

  it('disposeAll 按后装先卸顺序', async () => {
    const ctx = new AppContext()
    const reg = new PluginRegistry()
    const order: string[] = []

    const mk = (name: string): Plugin => ({
      name,
      install() {
        return { dispose() { order.push(name) } }
      },
    })

    await reg.install(mk('a'), ctx)
    await reg.install(mk('b'), ctx)
    await reg.install(mk('c'), ctx)

    reg.disposeAll()
    // c 后装先卸
    expect(order).toEqual(['c', 'b', 'a'])
  })

  it('install 返回的 Disposable 也能卸载', async () => {
    const ctx = new AppContext()
    const reg = new PluginRegistry()

    const p: Plugin = {
      name: 'p1',
      install(ctx) {
        return ctx.registerService('s', 1, 'p1')
      },
    }

    const handle = await reg.install(p, ctx)
    expect(ctx.has('s')).toBe(true)
    handle.dispose()
    expect(ctx.has('s')).toBe(false)
    expect(reg.list()).toEqual([])
  })
})