// ============================================================================
// host.ts —— 插件宿主（管理插件树生命周期）
// ============================================================================
// 这是第 1 章的核心。PluginHost 负责：
//   1. 按拓扑序安装插件（requires 声明的依赖先装）
//   2. 维护插件树（install 里 ctx.mount(child) 挂子插件）
//   3. 卸载时子树回滚：卸载 A → 先卸载所有依赖 A 的 → dispose A 的 scope
//      → A install 期间 provide/mount 的一切全部撤销
//
// dsh 真实实现里，这棵树在 boot 时按 profile/bundle 分层组合，
// 卸载时分层回滚。这里先做最简版，后续章节会扩展。
// ============================================================================

import { Context } from './context'
import type { Plugin } from './plugin'
import { DisposableScope, type Disposable } from './disposable'

/** 一个已安装插件的记录 */
interface Installed {
  plugin: Plugin
  /** 这个插件 install 期间产生的所有 Disposable（服务注册、子插件挂载…） */
  scope: DisposableScope
}

export class PluginHost {
  private readonly rootCtx: Context
  private readonly installed = new Map<string, Installed>()
  /** 安装顺序（卸载时逆序） */
  private readonly order: string[] = []

  constructor() {
    this.rootCtx = new Context()
    // 注入 mount 实现，让 ctx.mount(child) 走到 host.mount(child)
    this.rootCtx._setMountFn((p) => this.mount(p))
  }

  /** 根 context（插件从这里 consume 服务） */
  get ctx(): Context {
    return this.rootCtx
  }

  /**
   * 挂载一个插件（根级或子级都走这里）。
   *
   * 流程：
   *   1. 重复检查
   *   2. 依赖检查（requires 里的必须已装）
   *   3. push 新 scope → install(ctx) → pop scope
   *      （install 期间 provide/mount 自动跟踪到这个 scope）
   *   4. 记录并返回 Disposable（dispose = unmount 这个插件）
   */
  async mount(plugin: Plugin): Promise<Disposable> {
    // 1. 重复检查
    if (this.installed.has(plugin.name)) {
      throw new Error(`Plugin "${plugin.name}" is already mounted.`)
    }

    // 2. 依赖检查（拓扑序保证：依赖必须先装）
    if (plugin.requires) {
      for (const dep of plugin.requires) {
        if (!this.installed.has(dep)) {
          throw new Error(
            `Plugin "${plugin.name}" requires "${dep}", which is not mounted yet. ` +
              `Install dependencies first.`,
          )
        }
      }
    }

    // 3. push scope → install → pop scope
    //    事务性：install 抛错则回滚已注册的所有 effect，插件不记录为已装
    const scope = new DisposableScope()
    this.rootCtx._pushScope(scope)
    try {
      await plugin.install(this.rootCtx)
    } catch (error) {
      // 事务性回滚：install 失败，撤销这次已注册的所有 effect
      this.rootCtx._popScope()
      scope.dispose()
      throw error
    }
    this.rootCtx._popScope()

    // 4. 记录
    this.installed.set(plugin.name, { plugin, scope })
    this.order.push(plugin.name)

    return {
      dispose: () => this.unmount(plugin.name),
    }
  }

  /**
   * 卸载一个插件 + 所有依赖它的插件（子树回滚）。
   *
   * 流程：
   *   1. 找出所有 requires 包含 name 的已安装插件（反向依赖）
   *   2. 先递归卸载它们（依赖方先撤）
   *   3. dispose 这个插件的 scope → 它 provide/mount 的一切全部回滚
   *
   * 为什么要先卸反向依赖？如果 B requires A，B 可能持有 A 的服务引用，
   * 先卸 A 会让 B 处于"引用已失效服务"的状态。
   */
  unmount(name: string): void {
    const entry = this.installed.get(name)
    if (entry === undefined) return

    // 1. 找反向依赖
    const dependents = this.order.filter((n) => {
      const p = this.installed.get(n)
      return p?.plugin.requires?.includes(name) ?? false
    })

    // 2. 先卸载依赖方
    for (const dep of dependents) {
      this.unmount(dep)
    }

    // 3. dispose 这个插件的 scope（子树回滚的核心）
    entry.scope.dispose()
    this.installed.delete(name)
    const idx = this.order.indexOf(name)
    if (idx !== -1) {
      this.order.splice(idx, 1)
    }
  }

  /**
   * 批量安装（自动拓扑排序：requires 声明的依赖先装）。
   *
   * 调用者不用自己排顺序——boot 会按依赖关系重排。
   * 如果 A requires B，B 会在 A 之前安装，即使列表里 A 在前。
   */
  async boot(plugins: readonly Plugin[]): Promise<void> {
    const sorted = this.topoSort(plugins)
    for (const p of sorted) {
      await this.mount(p)
    }
  }

  /**
   * 拓扑排序：按 requires 依赖关系重排插件列表。
   *
   * DFS 后序：先访问依赖，再访问自己。循环依赖抛错。
   * 不在列表里的依赖忽略（mount 时会报错）。
   */
  private topoSort(plugins: readonly Plugin[]): Plugin[] {
    const byName = new Map(plugins.map((p) => [p.name, p]))
    const sorted: Plugin[] = []
    const visited = new Set<string>()
    const visiting = new Set<string>()

    const visit = (plugin: Plugin): void => {
      if (visited.has(plugin.name)) return
      if (visiting.has(plugin.name)) {
        throw new Error(`Circular plugin dependency detected at "${plugin.name}"`)
      }
      visiting.add(plugin.name)
      for (const dep of plugin.requires ?? []) {
        const depPlugin = byName.get(dep)
        if (depPlugin !== undefined) visit(depPlugin)
      }
      visiting.delete(plugin.name)
      visited.add(plugin.name)
      sorted.push(plugin)
    }

    for (const p of plugins) visit(p)
    return sorted
  }

  /** 逆序卸载所有插件 */
  dispose(): void {
    while (this.order.length > 0) {
      this.unmount(this.order[this.order.length - 1]!)
    }
  }

  // ---- 查询 ----

  isMounted(name: string): boolean {
    return this.installed.has(name)
  }

  list(): string[] {
    return [...this.order]
  }
}