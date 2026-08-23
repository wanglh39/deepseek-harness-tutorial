// ============================================================================
// event-bus.test.ts —— 事件总线测试
// ============================================================================
// 运行：pnpm --filter @tutorial/ts-primer test
// ============================================================================

import { describe, it, expect, vi } from 'vitest'
import { EventBus } from '../src/event-bus'

// 测试用的事件映射
interface Events {
  a: { x: number }
  b: { y: string }
}

describe('EventBus', () => {
  it('on + emit：同步处理器被调用', async () => {
    const bus = new EventBus<Events>()
    const fn = vi.fn()
    bus.on('a', (p) => fn(p.x))
    await bus.emit('a', { x: 42 })
    expect(fn).toHaveBeenCalledWith(42)
  })

  it('dispose 后不再触发', async () => {
    const bus = new EventBus<Events>()
    const fn = vi.fn()
    const sub = bus.on('a', (p) => fn(p.x))
    sub.dispose()
    await bus.emit('a', { x: 1 })
    expect(fn).not.toHaveBeenCalled()
  })

  it('多个监听器按注册顺序执行', async () => {
    const bus = new EventBus<Events>()
    const order: number[] = []
    bus.on('a', () => order.push(1))
    bus.on('a', () => order.push(2))
    bus.on('a', () => order.push(3))
    await bus.emit('a', { x: 0 })
    expect(order).toEqual([1, 2, 3])
  })

  it('异步监听器依次 await', async () => {
    const bus = new EventBus<Events>()
    const order: string[] = []
    bus.on('a', async () => {
      await Promise.resolve()
      order.push('slow-1')
    })
    bus.on('a', async () => {
      order.push('fast-2')
    })
    await bus.emit('a', { x: 0 })
    expect(order).toEqual(['slow-1', 'fast-2'])
  })

  it('未注册的事件 emit 不报错', async () => {
    const bus = new EventBus<Events>()
    await expect(bus.emit('b', { y: 'ok' })).resolves.toBeUndefined()
  })

  it('listenerCount 反映当前监听器数', async () => {
    const bus = new EventBus<Events>()
    expect(bus.listenerCount('a')).toBe(0)
    const s1 = bus.on('a', () => {})
    bus.on('a', () => {})
    expect(bus.listenerCount('a')).toBe(2)
    s1.dispose()
    expect(bus.listenerCount('a')).toBe(1)
  })
})