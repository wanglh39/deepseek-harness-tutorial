// ============================================================================
// plugin-registry.ts —— 插件注册表（管理插件生命周期）
// ============================================================================
// 本文件教：async/await、数组 find/splice、Disposable 组合
//
// 这是 dsh "Everything is a Plugin" 的雏形。
// 核心思想：
//   1. 每个插件 install(ctx) 时往 ctx 贡献东西，返回 Disposable
//   2. 卸载插件 = 调用它的 Disposable，自动回滚所有贡献
//   3. 卸载顺序是"后装先卸"（栈式），保证依赖关系正确
//
// dsh 真实实现里，插件树在 boot 时按 profile/bundle 分层组合，
// 卸载时也是分层回滚。这里先做最简版。
// ============================================================================

import type { Plugin, Disposable } from './types'
import { AppContext } from './context'

/** 一个已安装插件的记录：插件本身 + 它的 Disposable */
interface InstalledPlugin {
  plugin: Plugin
  disposable: Disposable
}

export class PluginRegistry {
  /** 已安装插件列表（按安装顺序） */
  private readonly installed: InstalledPlugin[] = []

  /**
   * 安装插件：调用 plugin.install(ctx)，记录返回的 Disposable。
   *
   * 返回一个 Disposable，调用它就卸载这个插件。
   * 所以"安装"本身也是可逆的——这就是 reversible effect 的层层嵌套。
   */
  async install(plugin: Plugin, ctx: AppContext): Promise<Disposable> {
    const disposable = await plugin.install(ctx)
    this.installed.push({ plugin, disposable })
    console.log(`[plugin] + installed: ${plugin.name}`)
    return {
      dispose: () => this.uninstall(plugin.name),
    }
  }

  /** 按名字卸载单个插件 */
  uninstall(name: string): void {
    const idx = this.installed.findIndex((p) => p.plugin.name === name)
    if (idx === -1) return
    const [removed] = this.installed.splice(idx, 1)
    removed.disposable.dispose()
    console.log(`[plugin] - uninstalled: ${name}`)
  }

  /**
   * 卸载所有插件，按"后装先卸"顺序（栈式）。
   *
   * 为什么逆序？如果插件 B 依赖插件 A 的服务，
   * B 一定后于 A 安装，卸载时要先卸 B 再卸 A，否则 B 卸载时拿不到 A 的服务。
   */
  disposeAll(): void {
    while (this.installed.length > 0) {
      const item = this.installed.pop()!
      item.disposable.dispose()
      console.log(`[plugin] - uninstalled: ${item.plugin.name}`)
    }
  }

  /** 列出当前已安装插件名（调试用） */
  list(): string[] {
    return this.installed.map((p) => p.plugin.name)
  }
}