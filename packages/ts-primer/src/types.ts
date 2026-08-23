// ============================================================================
// types.ts —— 核心类型定义
// ============================================================================
// 本文件教：type alias vs interface、泛型、联合类型、函数类型
//
// 【Python 类比】
//   interface  ≈  class（只写类型形状时）或 typing.Protocol
//   type alias ≈  TypeAlias = ...
//   联合类型 A | B  ≈  Union[A, B]
//   泛型 <T>  ≈  TypeVar('T') / Generic[T]
//   (x: T) => void  ≈  Callable[[T], None]
//   void | Promise<void>  ≈  Awaitable[None]
// ============================================================================

/**
 * Disposable：可清理资源的接口。
 *
 * dsh 里"注册"是一种 reversible effect（可逆副作用），
 * 每次注册都返回一个 Disposable，调用 dispose() 就回滚这次注册。
 *
 * 【Python 类比】
 *   class Disposable(Protocol):
 *       def dispose(self) -> None: ...
 */
export interface Disposable {
  dispose(): void
}

/**
 * 事件处理器：接收一个 payload，可能同步也可能异步。
 *
 * 泛型 T 是 payload 的类型。用联合类型 `void | Promise<void>`
 * 表示"可以返回 void（同步）也可以返回 Promise（异步）"。
 *
 * 【Python 类比】
 *   EventHandler = Callable[[T], Awaitable[None]]
 */
export type EventHandler<T> = (payload: T) => void | Promise<void>

/**
 * Context：插件向共享上下文贡献服务的地方。
 *
 * 这是 dsh 的 ctx 的极简版。真实 dsh 的 ctx 上有
 * ctx.sessions / ctx.tools / ctx.llm / ctx.fs ... 全是插件挂上去的。
 *
 * 这里先用一个 services 字典模拟，后续章节会逐步丰富。
 *
 * 【Python 类比】
 *   class Context(Protocol):
 *       services: dict[str, Any]
 *
 * readonly 表示"这个字段本身不可重新赋值"（但字典内容仍可改），
 * 类似 Python 里不重新绑定变量名，但仍能 mutate 字典。
 */
export interface Context {
  readonly services: Record<string, unknown>
}

/**
 * Plugin：插件接口。
 *
 * install(ctx) 时插件往 ctx 贡献服务/注册事件，并返回 Disposable。
 * dispose() 时回滚所有贡献。这就是"万物皆插件"的契约。
 *
 * 【Python 类比】
 *   class Plugin(Protocol):
 *       name: str
 *       def install(self, ctx: Context) -> Disposable: ...
 */
export interface Plugin {
  readonly name: string
  install(ctx: Context): Disposable | Promise<Disposable>
}