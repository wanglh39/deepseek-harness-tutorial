// ============================================================================
// context.test.ts —— Context 服务注册测试
// ============================================================================

import { describe, it, expect } from 'vitest'
import { Context, serviceKey } from '../src/core/context'
import { DisposableScope } from '../src/core/disposable'

const Logger = serviceKey<(msg: string) => void>('logger', '日志服务')
const Counter = serviceKey<{ get: () => number; inc: () => void }>('counter')

describe('Context 服务注册', () => {
  it('provide + consume 基本流程', () => {
    const ctx = new Context()
    const logs: string[] = []
    ctx.provide(Logger, (msg) => logs.push(msg))

    const log = ctx.consume(Logger)
    log('hello')
    expect(logs).toEqual(['hello'])
  })

  it('consume 不存在的服务抛错', () => {
    const ctx = new Context()
    expect(() => ctx.consume(Logger)).toThrow(/not provided/)
  })

  it('tryConsume 返回 undefined 而非抛错', () => {
    const ctx = new Context()
    expect(ctx.tryConsume(Logger)).toBeUndefined()
  })

  it('provide 返回的 Disposable 可手动撤回', () => {
    const ctx = new Context()
    const d = ctx.provide(Logger, () => {})
    expect(ctx.tryConsume(Logger)).toBeDefined()
    d.dispose()
    expect(ctx.tryConsume(Logger)).toBeUndefined()
  })

  it('后 provide 覆盖先 provide，先者 dispose 不误删', () => {
    const ctx = new Context()
    const d1 = ctx.provide(Counter, { get: () => 1, inc: () => {} })
    const d2 = ctx.provide(Counter, { get: () => 2, inc: () => {} })
    expect(ctx.consume(Counter).get()).toBe(2)
    d1.dispose()
    // d1 撤回不影响 d2 的服务
    expect(ctx.consume(Counter).get()).toBe(2)
    d2.dispose()
    expect(ctx.tryConsume(Counter)).toBeUndefined()
  })
})

describe('Context scope 跟踪', () => {
  it('install 期间 provide 自动跟踪到 scope', () => {
    const ctx = new Context()
    const scope = new DisposableScope()

    ctx._pushScope(scope)
    ctx.provide(Logger, () => {})
    ctx._popScope()

    // scope 里现在有这个 provide 的 Disposable
    expect(ctx.tryConsume(Logger)).toBeDefined()
    scope.dispose()
    expect(ctx.tryConsume(Logger)).toBeUndefined()
  })
})