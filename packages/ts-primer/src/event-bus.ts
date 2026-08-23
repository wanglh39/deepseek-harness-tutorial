// ============================================================================
// event-bus.ts —— 类型化事件总线
// ============================================================================
// 本文件教：泛型约束 (K extends keyof E)、Map、Set、async 遍历
//
// 这是 dsh "typed events" 的雏形。dsh 里事件分三类：
//   - Session 事件（持久，append 到日志）
//   - Agent 事件（实时，agent/*）
//   - Capability 事件（策略挂载，fs/* tools/*）
// 这里先做一个通用的类型安全事件总线。
//
// 【核心技巧】泛型参数 E 是"事件名 → payload 类型"的映射，
//   on/emit 用 `K extends keyof E` 约束事件名，
//   再用 `E[K]` 取出对应 payload 类型，实现编译期类型检查。
//   Python 里要达到同样效果需要 TypedDict + 重载，比这啰嗦得多。
// ============================================================================

import type { EventHandler } from './types'

/**
 * 类型化事件总线。
 *
 * @example
 * interface MyEvents {
 *   'user:join': { name: string }
 *   'count': { value: number }
 * }
 * const bus = new EventBus<MyEvents>()
 * bus.on('count', (p) => console.log(p.value))  // p 自动推断为 { value: number }
 * bus.emit('count', { value: 1 })               // payload 必须是 { value: number }
 */
export class EventBus<E extends Record<string, unknown>> {
  /**
   * handlers: 每个事件名 → 一组监听器。
   * 用 Map<keyof E, Set<...>> 存储。
   *
   * private 表示类外部不可访问（TS 强制，不像 Python 的 _ 只是约定）。
   * readonly 表示构造后不可重新赋值。
   */
  private readonly handlers = new Map<keyof E, Set<EventHandler<unknown>>>()

  /**
   * 注册监听器，返回 Disposable（可单独卸载这一个监听）。
   *
   * 注意泛型签名：
   *   on<K extends keyof E>(event: K, handler: EventHandler<E[K]>)
   * K 被推导为传入的 event 字面量类型，E[K] 就是对应 payload 类型，
   * 所以 handler 的参数类型自动正确。
   */
  on<K extends keyof E>(event: K, handler: EventHandler<E[K]>): Disposable {
    let set = this.handlers.get(event)
    if (set === undefined) {
      set = new Set()
      this.handlers.set(event, set)
    }
    // as 断言：我们已知类型安全，但 Set 里存的是通用类型
    const stored = handler as EventHandler<unknown>
    set.add(stored)
    return {
      dispose: () => {
        set!.delete(stored)
      },
    }
  }

  /**
   * 触发事件，依次 await 每个监听器。
   *
   * 顺序执行（serial），和 dsh 的 serial 事件一致。
   * dsh 还有一种 waterfall 事件要求监听器调 next() 委托，第 6 章会实现。
   */
  async emit<K extends keyof E>(event: K, payload: E[K]): Promise<void> {
    const set = this.handlers.get(event)
    if (set === undefined) return
    // 复制一份再遍历，避免遍历中有人 dispose 导致 Set 边遍历边改
    for (const handler of [...set]) {
      await handler(payload)
    }
  }

  /** 查询某事件当前有多少监听器（测试/调试用） */
  listenerCount(event: keyof E): number {
    return this.handlers.get(event)?.size ?? 0
  }
}

// 从 types 里 re-export，方便调用方统一从 event-bus 导入
import type { Disposable } from './types'