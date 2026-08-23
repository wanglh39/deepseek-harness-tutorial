// ============================================================================
// event-bus.ts —— 类型化事件总线（serial + waterfall）
// ============================================================================
// dsh 的事件分三种执行模式：
//   1. serial    —— 监听器按序执行，不需 next()。用于广播观察。
//   2. waterfall —— 监听器必须调 next() 才继续，可拦截/改写/拒绝。
//                    类比 Koa 中间件（洋葱模型）。
//   3. session   —— 持久事件，append 到日志 + 广播。第 4 章实现。
//
// 本章实现 serial + waterfall，并让事件注册成为可逆 effect
// （自动跟踪到 scope，卸载/回滚时自动撤销监听）。
// ============================================================================

import type { Disposable } from './disposable'

// ---- Serial 事件总线 ----

/**
 * Serial 事件总线：监听器按注册顺序依次 await，不需要 next()。
 *
 * 用于"广播观察"场景：多个插件监听同一事件，各自独立处理，
 * 互不阻塞（除了 await 顺序）。
 *
 * dsh 的 `agent/turn-stopping` 就是 serial 事件。
 */
export class SerialBus {
  private readonly handlers = new Map<string, Set<(p: unknown) => void | Promise<void>>>()

  /**
   * 注册监听器，返回 Disposable。
   *
   * 泛型 T 是 payload 类型，调用时指定：
   *   bus.on<{ msg: string }>('greeting', (p) => console.log(p.msg))
   *
   * dsh 真实实现用全局 SessionEventMap 做编译期事件名+payload 类型安全，
   * 这里简化为调用时泛型（教学清晰优先）。
   */
  on<T>(event: string, handler: (payload: T) => void | Promise<void>): Disposable {
    let set = this.handlers.get(event)
    if (set === undefined) {
      set = new Set()
      this.handlers.set(event, set)
    }
    const stored = handler as (p: unknown) => void | Promise<void>
    set.add(stored)
    return {
      dispose: () => {
        set!.delete(stored)
      },
    }
  }

  /** 触发事件，依次 await 每个监听器（serial） */
  async emit<T>(event: string, payload: T): Promise<void> {
    const set = this.handlers.get(event)
    if (set === undefined) return
    for (const handler of [...set]) {
      await handler(payload)
    }
  }

  /** 监听器数量（测试/调试用） */
  count(event: string): number {
    return this.handlers.get(event)?.size ?? 0
  }
}

// ---- Waterfall 事件总线 ----

/**
 * Waterfall handler：接收 payload 和 next，必须调 next() 委托给下一层。
 *
 * - 不调 next → 链条在此终止（拦截/拒绝）
 * - 调 next(modified) → 修改 payload 后传给下一层
 * - next 的返回值可以再加工（后置处理）
 *
 * 【Python 类比】
 *   async def handler(payload: P, next: Callable[[P], Awaitable[R]]) -> R: ...
 *
 * dsh 的 `agent/pre-step`、`agent/request`、`llm/stream`、`tools/*` 都是 waterfall。
 */
export type WaterfallHandler<P, R> = (
  payload: P,
  next: (payload: P) => Promise<R>,
) => Promise<R>

export class WaterfallBus {
  private readonly handlers = new Map<string, WaterfallHandler<unknown, unknown>[]>()

  /**
   * 注册一个 waterfall handler，返回 Disposable。
   *
   * 多个 handler 按**注册顺序**组成链条（先注册的在外层）。
   */
  onWaterfall<P, R>(event: string, handler: WaterfallHandler<P, R>): Disposable {
    let arr = this.handlers.get(event)
    if (arr === undefined) {
      arr = []
      this.handlers.set(event, arr)
    }
    const stored = handler as WaterfallHandler<unknown, unknown>
    arr.push(stored)
    return {
      dispose: () => {
        const list = this.handlers.get(event)
        if (list === undefined) return
        const idx = list.indexOf(stored)
        if (idx !== -1) list.splice(idx, 1)
      },
    }
  }

  /**
   * 触发 waterfall 事件。
   *
   * @param terminal —— 链条尽头的最终处理。如果所有 handler 都调 next，
   *   最终执行 terminal。terminal 通常做"真正的工作"（如调 LLM）。
   *
   * 实现用**洋葱模型**：从 terminal 开始逆序包装 handler，
   *   先注册的 handler 包在最外层，最先预处理、最后后置处理。
   *
   * @example
   * // 三个 handler + terminal
   * bus.onWaterfall('req', async (p, next) => {
   *   console.log('A before')       // 1
   *   const r = await next(p)
   *   console.log('A after')        // 6
   *   return r
   * })
   * bus.onWaterfall('req', async (p, next) => {
   *   console.log('B before')       // 2
   *   const r = await next(p)
   *   console.log('B after')        // 5
   *   return r
   * })
   * await bus.emitWaterfall('req', payload, async (p) => {
   *   console.log('terminal')       // 3
   *   return result                 // 4（返回后 B after, A after）
   * })
   */
  async emitWaterfall<P, R>(
    event: string,
    payload: P,
    terminal: (payload: P) => Promise<R>,
  ): Promise<R> {
    const list = this.handlers.get(event)
    if (list === undefined || list.length === 0) {
      return terminal(payload)
    }

    // 从 terminal 开始，逆序包装每个 handler（洋葱模型）
    let chain: (p: P) => Promise<R> = terminal
    for (let i = list.length - 1; i >= 0; i--) {
      const handler = list[i]! as WaterfallHandler<P, R>
      const prev = chain
      chain = (p: P) => handler(p, prev)
    }
    return chain(payload)
  }

  /** handler 数量（测试/调试用） */
  count(event: string): number {
    return this.handlers.get(event)?.length ?? 0
  }
}

// ---- 组合 EventBus ----

/**
 * EventBus = SerialBus + WaterfallBus。
 * Context 持有一个实例，提供 on/emit/onWaterfall/emitWaterfall 便捷方法。
 */
export class EventBus {
  readonly serial = new SerialBus()
  readonly waterfall = new WaterfallBus()
}