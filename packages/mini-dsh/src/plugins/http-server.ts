// ============================================================================
// http-server.ts —— HTTP Server 插件（让 Python/外部客户端能调 mini-dsh）
// ============================================================================
// 用 Node.js 原生 http 模块（零依赖），暴露 REST API：
//   GET  /health      → { ok: true }
//   POST /chat         → { message } → { reply }
//   POST /chat/log     → { message } → { reply, events }
//   GET  /tools        → { tools: ToolSpec[] }
//
// 这是"万物皆插件"的延续——HTTP server 本身也是一个插件，
// install 时起服务，unmount 时关服务（可逆 effect）。
// ============================================================================

import http from 'node:http'
import { definePlugin } from '../core/plugin'
import type { Plugin } from '../core/plugin'
import { AgentLoopKey } from '../core/agent-loop'
import { SessionLogKey } from '../core/session'
import { ToolRegistryKey } from '../core/tool-registry'

/** HTTP Server 插件配置 */
export interface HttpServerOptions {
  /** 监听端口 */
  port: number
  /** 监听地址，默认 'localhost' */
  host?: string
}

/**
 * 创建 HTTP Server 插件。
 *
 * install 时启动 http server，unmount 时关闭（可逆 effect）。
 * 依赖 core/agent-loop（需要 AgentLoop 来处理对话）。
 *
 * @example
 * await host.mount(createHttpServerPlugin({ port: 3000 }))
 * // 现在 POST localhost:3000/chat { "message": "hi" } → { "reply": "..." }
 */
export function createHttpServerPlugin(options: HttpServerOptions): Plugin {
  const { port, host = 'localhost' } = options

  return definePlugin(
    'plugin:http-server',
    (ctx) => {
      const loop = ctx.consume(AgentLoopKey)
      const log = ctx.consume(SessionLogKey)
      const registry = ctx.consume(ToolRegistryKey)

      const server = http.createServer(async (req, res) => {
        // CORS + JSON header
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }

        const url = req.url ?? '/'
        const method = req.method ?? 'GET'

        try {
          // GET /health
          if (method === 'GET' && url === '/health') {
            sendJson(res, 200, { ok: true })
            return
          }

          // GET /tools
          if (method === 'GET' && url === '/tools') {
            sendJson(res, 200, { tools: registry.specs() })
            return
          }

          // POST /chat
          if (method === 'POST' && url === '/chat') {
            const body = await readBody(req)
            const { message } = JSON.parse(body) as { message: string }
            if (typeof message !== 'string') {
              sendJson(res, 400, { error: 'missing "message" field' })
              return
            }
            const reply = await loop.turn(message)
            sendJson(res, 200, { reply })
            return
          }

          // POST /chat/log
          if (method === 'POST' && url === '/chat/log') {
            const body = await readBody(req)
            const { message } = JSON.parse(body) as { message: string }
            if (typeof message !== 'string') {
              sendJson(res, 400, { error: 'missing "message" field' })
              return
            }
            const reply = await loop.turn(message)
            sendJson(res, 200, { reply, events: log.events })
            return
          }

          // 404
          sendJson(res, 404, { error: `not found: ${method} ${url}` })
        } catch (err) {
          sendJson(res, 500, { error: (err as Error).message })
        }
      })

      server.listen(port, host)
      ctx.onDispose(() => {
        server.close()
      })
    },
    ['core/agent-loop'],
  )
}

// ---- 辅助函数 ----

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}