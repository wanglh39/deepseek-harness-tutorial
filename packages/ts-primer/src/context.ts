// ============================================================================
// context.ts —— 共享上下文（插件贡献服务的地方）
// ============================================================================
// 本文件教：class、private/readonly 修饰符、方法、泛型方法
//
// dsh 的 ctx 是整个框架的"公共黑板"：每个插件 install 时往上面
// 挂服务（ctx.sessions、ctx.tools、ctx.llm ...），别的插件再取用。
// 这里先实现一个极简版：一个带"归属追踪"的服务字典。
//
// 【Python 类比】
//   class AppContext:
//       def __init__(self):
//           self._services: dict[str, Any] = {}
//           self._owners: dict[str, str] = {}
//       def register_service(self, name, service, owner) -> Disposable: ...
//       def get_service(self, name) -> Any | None: ...
//
// 关键点：registerService 返回 Disposable，dispose 时回滚。
// 并且用 owners 记录"谁注册的"，避免 A 卸载时误删 B 覆盖上去的同名服务。
// ============================================================================

import type { Disposable } from './types'

export class AppContext {
  /** 服务表：name → service 实例 */
  private readonly services = new Map<string, unknown>()
  /** 归属表：name → 注册它的插件名（用于安全回滚） */
  private readonly owners = new Map<string, string>()

  /**
   * 注册一个服务，返回 Disposable。
   *
   * 这是"可逆 effect"的雏形：注册是副作用，dispose 把它撤销。
   * 如果同名服务已存在，会被覆盖（后注册的胜出），但 owners 会更新，
   * 旧 owner 的 dispose 不会误删新 owner 的服务。
   */
  registerService(name: string, service: unknown, owner: string): Disposable {
    this.services.set(name, service)
    this.owners.set(name, owner)
    return {
      dispose: () => {
        // 只有当前 owner 仍是自己时才删除（防止误删被覆盖的服务）
        if (this.owners.get(name) === owner) {
          this.services.delete(name)
          this.owners.delete(name)
        }
      },
    }
  }

  /**
   * 获取服务，带泛型断言。
   *
   * 调用方用 ctx.getService<Logger>('logger') 指定期望类型，
   * 返回 T | undefined（可能不存在）。
   *
   * 【Python 类比】
   *   def get_service(self, name: str, type_: type[T]) -> T | None
   *
   * as 断言：我们信任调用方的类型声明（运行时无法验证泛型）。
   */
  getService<T>(name: string): T | undefined {
    return this.services.get(name) as T | undefined
  }

  /** 查询某服务是否存在 */
  has(name: string): boolean {
    return this.services.has(name)
  }
}