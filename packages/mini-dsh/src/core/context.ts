// ============================================================================
// context.ts —— 共享上下文（插件的公共黑板）
// ============================================================================
// dsh 的 ctx 是整个框架的中枢：插件 install 时往上面 provide 服务，
// 别的插件 consume 取用。真实 dsh 的 ctx 上有 ctx.sessions / ctx.tools /
// ctx.llm / ctx.fs ... 全是插件挂上去的。
//
// 本章实现：
//   1. 类型安全的服务注册（ServiceKey<T> 模式）
//   2. 子插件挂载（ctx.mount(child)）—— 形成插件树
//   3. scope 栈 —— 让 provide/mount 自动跟踪到"当前正在 install 的插件"
//      的 scope，卸载时整棵子树回滚
// ============================================================================

import { DisposableScope, type Disposable } from './disposable'
import { EventBus } from './event-bus'
import type { WaterfallHandler } from './event-bus'
import type { Plugin } from './plugin'
import type { Seam, SeamChangeHandler } from './seam'

// ---- 类型安全的服务 Key ----

/**
 * ServiceKey<T>：一个带类型的 服务标识符。
 *
 * 用法：
 *   const Logger = serviceKey<(msg: string) => void>('logger')
 *   ctx.provide(Logger, (msg) => console.log(msg))
 *   const log = ctx.consume(Logger)   // log 的类型自动是 (msg: string) => void
 *
 * 【Python 类比】
 *   # Python 里通常用字符串 key + 手动 cast，没有编译期类型安全
 *   ctx.provide('logger', log_fn)
 *   log = cast(Callable[[str], None], ctx.consume('logger'))
 *
 * TS 的 ServiceKey 模式让 key 自带类型信息，consume 时自动还原类型。
 */
export interface ServiceKey<T> {
  readonly id: string
  readonly description?: string
}

/** 创建一个类型安全的服务 key */
export function serviceKey<T>(id: string, description?: string): ServiceKey<T> {
  return { id, description }
}

// ---- Context ----

export class Context {
  /** 服务表：key.id → service 实例 */
  private readonly services = new Map<string, unknown>()
  /**
   * scope 栈：记录"当前正在 install 的插件"的 DisposableScope。
   * install 期间 provide/mount 产生的 Disposable 自动 add 到栈顶 scope，
   * 这样卸载该插件时整棵子树一起回滚。
   */
  private readonly scopeStack: DisposableScope[] = []
  /** mount 函数，由 PluginHost 注入（打破 Context↔Host 循环依赖） */
  private mountFn: ((plugin: Plugin) => Promise<Disposable>) | null = null
  /** 事件总线（serial + waterfall） */
  private readonly eventBus = new EventBus()
  /** seam 注册表：seam.id → 当前实现 */
  private readonly seams = new Map<string, unknown>()
  /** seam 切换监听器：seam.id → Set<handler> */
  private readonly seamListeners = new Map<string, Set<(impl: unknown, prev: unknown) => void>>()

  // ---- 服务注册 ----

  /**
   * 提供一个服务（可逆 effect）。
   * 返回的 Disposable 可手动 dispose；同时自动跟踪到当前插件 scope。
   */
  provide<T>(key: ServiceKey<T>, service: T): Disposable {
    this.services.set(key.id, service)
    const d: Disposable = {
      dispose: () => {
        // 只有当前值还是自己时才删（防误删被覆盖的）
        if (this.services.get(key.id) === service) {
          this.services.delete(key.id)
        }
      },
    }
    this.track(d)
    return d
  }

  /** 消费一个服务（不存在则抛错） */
  consume<T>(key: ServiceKey<T>): T {
    const s = this.services.get(key.id)
    if (s === undefined) {
      throw new Error(
        `Service "${key.id}" not provided. ` +
          `Did you forget to install the plugin that provides it?`,
      )
    }
    return s as T
  }

  /** 尝试消费，不存在返回 undefined */
  tryConsume<T>(key: ServiceKey<T>): T | undefined {
    return this.services.get(key.id) as T | undefined
  }

  // ---- 子插件挂载 ----

  /**
   * 挂载一个子插件，返回 Disposable。
   *
   * 这是"插件树"的构造点：插件 A 在 install 里 ctx.mount(B)，
   * B 就成为 A 的子插件。卸载 A 时 B 整棵跟着回滚。
   */
  async mount(plugin: Plugin): Promise<Disposable> {
    if (this.mountFn === null) {
      throw new Error('Context is not booted (no mount function injected).')
    }
    const d = await this.mountFn(plugin)
    // 把子插件的 Disposable 跟踪到当前 scope（父插件的 scope）
    this.track(d)
    return d
  }

  // ---- 可逆 effect API ----

  /**
   * 注册一个清理函数。当前插件卸载/回滚时，fn 被调用。
   *
   * 最简单的可逆 effect：你只提供一个"撤销"函数，框架在回滚时调用它。
   *
   * @example
   * // 注册一个定时器，插件卸载时自动清除
   * const timer = setInterval(() => ..., 1000)
   * ctx.onDispose(() => clearInterval(timer))
   *
   * 【Python 类比】
   *   stack.callback(lambda: clearInterval(timer))  # contextlib.ExitStack
   */
  onDispose(fn: () => void): void {
    this.track({ dispose: fn })
  }

  /**
   * 执行一个可逆副作用：run() 执行副作用并返回撤销函数。
   * 撤销函数自动跟踪到当前 scope。
   *
   * 比 onDispose 更适合"先做事再注册撤销"的模式，把 run 和 undo 绑在一起，
   * 不会忘记注册 undo。
   *
   * @example
   * // 打开文件，回滚时关闭
   * ctx.effect(() => {
   *   const handle = openFile(path)
   *   return () => closeFile(handle)   // 返回撤销函数
   * })
   *
   * 【Python 类比】
   *   undo = run(); stack.callback(undo)
   */
  effect(run: () => () => void): void {
    const undo = run()
    this.track({ dispose: undo })
  }

  /**
   * effect 的异步版：run 返回 Promise<撤销函数>。
   *
   * @example
   * await ctx.effectAsync(async () => {
   *   const conn = await connectDB()
   *   return () => conn.close()
   * })
   */
  async effectAsync(run: () => Promise<() => void>): Promise<void> {
    const undo = await run()
    this.track({ dispose: undo })
  }

  // ---- 事件 API（serial + waterfall，注册自动跟踪到 scope） ----

  /**
   * 注册 serial 事件监听器。返回 Disposable，自动跟踪到当前 scope。
   *
   * 卸载/回滚时监听器自动移除——事件注册也是可逆 effect。
   *
   * @example
   * ctx.on<{ msg: string }>('greeting', (p) => console.log(p.msg))
   */
  on<T>(event: string, handler: (payload: T) => void | Promise<void>): Disposable {
    const d = this.eventBus.serial.on(event, handler)
    this.track(d)
    return d
  }

  /** 触发 serial 事件，依次 await 每个监听器 */
  async emit<T>(event: string, payload: T): Promise<void> {
    return this.eventBus.serial.emit(event, payload)
  }

  /**
   * 注册 waterfall handler（洋葱模型）。返回 Disposable，自动跟踪到 scope。
   *
   * handler 必须调 next() 委托给下一层；不调则链条终止（拦截）。
   *
   * @example
   * ctx.onWaterfall<Request, Response>('agent/request', async (req, next) => {
   *   console.log('before LLM')
   *   const res = await next(req)        // 委托给下一层（最终调 LLM）
   *   console.log('after LLM')
   *   return res
   * })
   */
  onWaterfall<P, R>(event: string, handler: WaterfallHandler<P, R>): Disposable {
    const d = this.eventBus.waterfall.onWaterfall(event, handler)
    this.track(d)
    return d
  }

  /**
   * 触发 waterfall 事件。
   *
   * @param terminal —— 链条尽头的最终处理（如真正调 LLM）。
   *   所有 handler 都调 next 时，最终执行 terminal。
   */
  async emitWaterfall<P, R>(
    event: string,
    payload: P,
    terminal: (payload: P) => Promise<R>,
  ): Promise<R> {
    return this.eventBus.waterfall.emitWaterfall(event, payload, terminal)
  }

  // ---- Seam API（可替换能力，三角色） ----

  /**
   * 提供一个 seam 实现（Service Provider 角色）。
   *
   * 如果该 seam 已有实现，会被覆盖（可替换），并通知 onSeamChange 监听器。
   * 返回 Disposable，dispose 时撤回这个实现（如果没被覆盖）。
   * 自动跟踪到当前 scope（可逆 effect）。
   *
   * @example
   * ctx.provideSeam(FsSeam, createMemoryFs())
   */
  provideSeam<T>(seam: Seam<T>, impl: T): Disposable {
    const prev = this.seams.get(seam.id)
    this.seams.set(seam.id, impl)
    this.notifySeamChange(seam.id, impl, prev)

    const d: Disposable = {
      dispose: () => {
        if (this.seams.get(seam.id) === impl) {
          this.seams.delete(seam.id)
          this.notifySeamChange(seam.id, undefined, impl)
        }
      },
    }
    this.track(d)
    return d
  }

  /**
   * 消费一个 seam（Consumer 角色）。
   *
   * 返回当前实现。如果没有 provider，抛错。
   * consumer 只拿到接口 T，不关心具体实现——这就是"换 provider 全变"。
   */
  useSeam<T>(seam: Seam<T>): T {
    const impl = this.seams.get(seam.id)
    if (impl === undefined) {
      throw new Error(
        `Seam "${seam.id}" has no provider. ` +
          `Install a plugin that calls ctx.provideSeamE first.`,
      )
    }
    return impl as T
  }

  /** 尝试消费，无 provider 时返回 undefined */
  tryUseSeam<T>(seam: Seam<T>): T | undefined {
    return this.seams.get(seam.id) as T | undefined
  }

  /**
   * 监听 seam 的 provider 切换。
   *
   * 当 provideSeam 覆盖实现、或 provider 被 dispose 撤回时，handler 被调用。
   * 自动跟踪到 scope（可逆 effect）。
   */
  onSeamChange<T>(seam: Seam<T>, handler: SeamChangeHandler<T>): Disposable {
    let set = this.seamListeners.get(seam.id)
    if (set === undefined) {
      set = new Set()
      this.seamListeners.set(seam.id, set)
    }
    const stored = handler as (impl: unknown, prev: unknown) => void
    set.add(stored)
    const d: Disposable = {
      dispose: () => set!.delete(stored),
    }
    this.track(d)
    return d
  }

  /** 内部：通知 seam 切换监听器 */
  private notifySeamChange(id: string, impl: unknown, prev: unknown): void {
    const set = this.seamListeners.get(id)
    if (set === undefined) return
    for (const fn of [...set]) {
      fn(impl, prev)
    }
  }

  // ---- scope 栈管理（由 PluginHost 调用） ----

  /** 进入一个插件的 install：push 新 scope */
  _pushScope(scope: DisposableScope): void {
    this.scopeStack.push(scope)
  }

  /** 退出一个插件的 install：pop scope */
  _popScope(): void {
    this.scopeStack.pop()
  }

  /** 把 Disposable 跟踪到栈顶 scope（当前正在 install 的插件） */
  private track(d: Disposable): void {
    const top = this.scopeStack[this.scopeStack.length - 1]
    if (top !== undefined) {
      top.add(d)
    }
  }

  /** 由 PluginHost 注入 mount 实现 */
  _setMountFn(fn: (plugin: Plugin) => Promise<Disposable>): void {
    this.mountFn = fn
  }
}