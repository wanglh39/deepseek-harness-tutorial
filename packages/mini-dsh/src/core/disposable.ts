// ============================================================================
// disposable.ts —— 可逆 effect 的根基
// ============================================================================
// dsh 里每一次"注册"（服务、事件监听、工具……）都返回一个 Disposable。
// dispose() 撤销这次注册。这是"万物皆插件 + 可逆 effect"能成立的底层原语。
//
// 本文件提供两个工具：
//   1. disposeAll()  —— 逆序清理一组 Disposable
//   2. DisposableScope —— 可累积的 Disposable 容器，dispose 时逆序全部回滚
// ============================================================================

export interface Disposable {
  dispose(): void
}

/**
 * 逆序 dispose 一组 Disposable。
 *
 * 为什么要逆序？后注册的通常依赖先注册的，清理时要先撤掉依赖方。
 * 类比 Python 的 contextlib.ExitStack，也是 LIFO 顺序。
 */
export function disposeAll(items: readonly Disposable[]): void {
  for (let i = items.length - 1; i >= 0; i--) {
    items[i]!.dispose()
  }
}

/**
 * DisposableScope：一个可累积的 Disposable 容器。
 *
 * - add(d)：把 d 纳入这个 scope，之后 scope.dispose() 会连同 d 一起回滚
 * - dispose()：逆序清理所有已 add 的 Disposable，且幂等（多次调用安全）
 *
 * 【Python 类比】
 *   class DisposableScope:
 *       def __init__(self):
 *           self._items: list[Disposable] = []
 *           self._disposed = False
 *       def add(self, d: Disposable) -> None: ...
 *       def dispose(self) -> None: ...
 *
 * 它本身也实现 Disposable，所以 scope 可以 add 到另一个 scope（嵌套回滚）。
 */
export class DisposableScope implements Disposable {
  private readonly items: Disposable[] = []
  private _disposed = false

  get disposed(): boolean {
    return this._disposed
  }

  add(d: Disposable): void {
    if (this._disposed) {
      // scope 已 dispose，立即清理新加的，避免泄漏
      d.dispose()
      return
    }
    this.items.push(d)
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    disposeAll(this.items)
  }
}