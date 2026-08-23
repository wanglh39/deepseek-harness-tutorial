// ============================================================================
// session.ts —— 会话插件（把 SessionLog 接入插件系统）
// ============================================================================
// 这个插件 install 时往 ctx provide 一个 SessionLog，
// 其他插件通过 ctx.consume(SessionLogKey) 取用。
//
// dsh 的 core/session 包就是这个角色：
//   "The append-only SessionEvent log and in-memory store" → ctx.sessions
//
// 本章只提供 log 本身；往 log 里 append 事件由 agent loop（第 6 章）
// 或调用方做。session 插件只负责"把 log 挂到 ctx 上"。
// ============================================================================

import { serviceKey } from './context'
import type { Plugin } from './plugin'
import { definePlugin } from './plugin'
import { SessionLog } from './session-log'

/**
 * SessionLog 的服务 key。
 *
 * 用法：
 *   const log = ctx.consume(SessionLogKey)
 *   log.append('user/message', { content: 'hello' })
 *   const messages = log.deriveMessages()
 */
export const SessionLogKey = serviceKey<SessionLog>('session-log', '会话事件日志（真相源）')

/**
 * 创建会话插件。
 *
 * install 时 provide 一个新的 SessionLog 到 ctx。
 * 卸载时 SessionLog 随 scope 回滚消失（可逆 effect）。
 *
 * @example
 * await host.boot([
 *   createSessionPlugin(),   // 先装，提供 SessionLog
 *   myAgentPlugin,           // 后装，consume SessionLog
 * ])
 */
export function createSessionPlugin(): Plugin {
  return definePlugin('core/session', (ctx) => {
    const log = new SessionLog()
    ctx.provide(SessionLogKey, log)
  })
}