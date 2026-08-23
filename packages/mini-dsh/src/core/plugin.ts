// ============================================================================
// plugin.ts —— 插件契约
// ============================================================================
// dsh 的核心信条："Everything is a Plugin"。
// 模型适配器、工具表、会话日志、agent loop 本身都符合这个契约。
//
// 本章的 Plugin 比 Part 0 强在：
//   1. requires —— 声明依赖，host 按拓扑序保证依赖先装
//   2. install(ctx) 里可以 ctx.mount(child) 挂子插件，形成树
// ============================================================================

import type { Context } from './context'

/**
 * Plugin：万物皆插件的统一契约。
 *
 * - name：全局唯一插件名
 * - requires：依赖的插件名列表（host 保证它们先 install）
 * - install(ctx)：往 ctx 贡献服务 / 挂子插件，install 产生的一切
 *   都跟踪到这个插件的 scope，卸载时整棵子树回滚
 *
 * 【Python 类比】
 *   class Plugin(Protocol):
 *       name: str
 *       requires: tuple[str, ...]
 *       async def install(self, ctx: Context) -> None: ...
 */
export interface Plugin {
  readonly name: string
  readonly requires?: readonly string[]
  install(ctx: Context): void | Promise<void>
}

/**
 * 定义插件的辅助函数（带类型推断，少写一层 interface）。
 *
 * @example
 * const myPlugin = definePlugin('my-plugin', async (ctx) => {
 *   ctx.provide(Logger, (msg) => console.log(msg))
 * })
 */
export function definePlugin(
  name: string,
  install: (ctx: Context) => void | Promise<void>,
  requires?: readonly string[],
): Plugin {
  return { name, install, requires }
}