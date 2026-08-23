// ============================================================================
// index.ts —— 包入口（统一导出）
// ============================================================================

export type { Disposable, EventHandler, Context, Plugin } from './types'
export { EventBus } from './event-bus'
export { AppContext } from './context'
export { PluginRegistry } from './plugin-registry'