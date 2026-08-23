// ============================================================================
// mcp-server.ts —— mini MCP Server（Model Context Protocol over stdio）
// ============================================================================
// MCP 是 Anthropic 的开放协议，让任意 LLM 客户端（如 Claude Desktop）
// 能调 mini-dsh 的工具。通信方式：JSON-RPC over stdio（每行一条消息）。
//
// 核心方法：
//   initialize              —— 握手，交换能力
//   tools/list              —— 列出可用工具
//   tools/call               —— 调用工具
//   notifications/initialized —— 客户端就绪通知（无响应）
//
// 设计：handleMcpRequest 是纯函数（可单测），stdio I/O 是薄包装。
// ============================================================================

import readline from 'node:readline'
import { definePlugin } from '../core/plugin'
import type { Plugin } from '../core/plugin'
import { ToolRegistryKey, type ToolRegistry } from '../core/tool-registry'

// ---- JSON-RPC 类型 ----

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: number | string
  method: string
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: number | string
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

// ---- MCP 错误码 ----

export const MCP_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const

// ---- 纯函数：处理一条 JSON-RPC 请求（async，因 tools/call 需 await） ----

/**
 * 处理一条 MCP JSON-RPC 请求。
 *
 * 纯函数——不碰 I/O，可单测。stdio 插件调它处理每行输入。
 *
 * @returns JsonRpcResponse（有 id 时），null（通知无响应时）
 *
 * @example
 * const resp = await handleMcpRequest(
 *   { jsonrpc: '2.0', id: 1, method: 'tools/list' },
 *   registry,
 * )
 * // → { jsonrpc: '2.0', id: 1, result: { tools: [...] } }
 */
export async function handleMcpRequest(
  request: JsonRpcRequest,
  registry: ToolRegistry,
): Promise<JsonRpcResponse | null> {
  const { id, method, params } = request

  // 通知（无 id）→ 无响应
  if (id === undefined) {
    return null
  }

  try {
    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mini-dsh', version: '0.0.0' },
          },
        }

      case 'notifications/initialized':
        return { jsonrpc: '2.0', id, result: {} }

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: registry.specs().map((spec) => ({
              name: spec.name,
              description: spec.description,
              inputSchema: spec.parameters ?? { type: 'object', properties: {} },
            })),
          },
        }

      case 'tools/call': {
        const p = params as { name: string; arguments?: unknown }
        if (typeof p?.name !== 'string') {
          return errorResponse(id, MCP_ERRORS.INVALID_PARAMS, 'missing "name" in params')
        }
        const { formatted } = await registry.executeCall({
          id: `mcp-${Date.now()}`,
          name: p.name,
          args: p.arguments ?? {},
        })
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: formatted }],
          },
        }
      }

      default:
        return errorResponse(id, MCP_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`)
    }
  } catch (err) {
    return errorResponse(id, MCP_ERRORS.INTERNAL_ERROR, (err as Error).message)
  }
}

function errorResponse(id: number | string, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

// ---- stdio 插件 ----

/**
 * 创建 MCP Server 插件（JSON-RPC over stdio）。
 *
 * install 时从 stdin 读 JSON-RPC 请求，往 stdout 写响应。
 * unmount 时关闭 readline（可逆 effect）。
 *
 * 依赖 core/tools（需要 ToolRegistry）。
 *
 * @example
 * await host.mount(createMcpServerPlugin())
 * // 现在 mini-dsh 可以作为 MCP server 被 Claude Desktop 等客户端调用
 */
export function createMcpServerPlugin(): Plugin {
  return definePlugin(
    'plugin:mcp-server',
    (ctx) => {
      const registry = ctx.consume(ToolRegistryKey)

      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: false,
      })

      rl.on('line', async (line) => {
        try {
          const request = JSON.parse(line) as JsonRpcRequest
          const response = await handleMcpRequest(request, registry)
          if (response !== null) {
            process.stdout.write(JSON.stringify(response) + '\n')
          }
        } catch {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: MCP_ERRORS.PARSE_ERROR, message: 'Parse error' },
            }) + '\n',
          )
        }
      })

      ctx.onDispose(() => rl.close())
    },
    ['core/tools'],
  )
}
