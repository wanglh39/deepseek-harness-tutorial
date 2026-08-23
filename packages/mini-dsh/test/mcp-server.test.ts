// ============================================================================
// mcp-server.test.ts —— MCP Server 测试（纯函数 handleMcpRequest）
// ============================================================================

import { describe, it, expect } from 'vitest'
import {
  handleMcpRequest,
  ToolRegistry,
  registerTool,
  PluginHost,
  definePlugin,
  createToolRegistryPlugin,
  ToolRegistryKey,
  createMcpServerPlugin,
  type JsonRpcRequest,
} from '../src/index'

// 辅助：创建带工具的 registry
function makeRegistry() {
  const reg = new ToolRegistry()
  reg.register({
    name: 'calc',
    description: '计算器',
    parameters: { type: 'object', properties: { expr: { type: 'string' } }, required: ['expr'] },
    handler: async (args) => {
      const { expr } = args as { expr: string }
      return new Function(`return (${expr})`)()
    },
  })
  reg.register({
    name: 'echo',
    description: '回声',
    handler: async (args) => (args as { msg: string }).msg ?? '',
  })
  return reg
}

function req(method: string, params?: unknown, id: number | string = 1): JsonRpcRequest {
  return { jsonrpc: '2.0', id, method, params }
}

// ---- initialize ----

describe('MCP initialize', () => {
  it('返回 capabilities + serverInfo', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(req('initialize'), reg)
    expect(resp).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mini-dsh', version: '0.0.0' },
      },
    })
  })
})

// ---- tools/list ----

describe('MCP tools/list', () => {
  it('列出工具含 inputSchema', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(req('tools/list'), reg)
    const tools = (resp!.result as { tools: unknown[] }).tools
    expect(tools).toHaveLength(2)
    expect(tools[0]).toMatchObject({ name: 'calc', description: '计算器' })
    expect((tools[0] as { inputSchema: unknown }).inputSchema).toBeDefined()
  })

  it('无参数工具 inputSchema 默认空 object', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(req('tools/list'), reg)
    const tools = (resp!.result as { tools: { name: string; inputSchema: unknown }[] }).tools
    const echo = tools.find((t) => t.name === 'echo')!
    expect(echo.inputSchema).toEqual({ type: 'object', properties: {} })
  })
})

// ---- tools/call ----

describe('MCP tools/call', () => {
  it('调用 calc 工具', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(
      req('tools/call', { name: 'calc', arguments: { expr: '1+2*3' } }),
      reg,
    )
    const result = resp!.result as { content: { type: string; text: string }[] }
    expect(result.content[0]).toEqual({ type: 'text', text: '7' })
  })

  it('调用 echo 工具', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(
      req('tools/call', { name: 'echo', arguments: { msg: 'hello' } }),
      reg,
    )
    const result = resp!.result as { content: { text: string }[] }
    expect(result.content[0].text).toBe('hello')
  })

  it('工具不存在 → error', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(req('tools/call', { name: 'nonexistent' }), reg)
    expect(resp!.error).toBeDefined()
    expect(resp!.error!.code).toBe(-32603) // INTERNAL_ERROR
    expect(resp!.error!.message).toContain('not found')
  })

  it('schema 验证失败 → error', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(
      req('tools/call', { name: 'calc', arguments: {} }), // 缺 expr
      reg,
    )
    expect(resp!.error).toBeDefined()
    expect(resp!.error!.message).toContain('missing required')
  })

  it('缺 name 参数 → INVALID_PARAMS', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(req('tools/call', {}), reg)
    expect(resp!.error!.code).toBe(-32602)
  })
})

// ---- 未知方法 ----

describe('MCP 未知方法', () => {
  it('返回 METHOD_NOT_FOUND', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(req('unknown/method'), reg)
    expect(resp!.error!.code).toBe(-32601)
    expect(resp!.error!.message).toContain('unknown/method')
  })
})

// ---- 通知（无 id） ----

describe('MCP 通知', () => {
  it('无 id → 返回 null（不回复）', async () => {
    const reg = makeRegistry()
    const notification: JsonRpcRequest = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }
    const resp = await handleMcpRequest(notification, reg)
    expect(resp).toBeNull()
  })

  it('notifications/initialized 有 id → 空结果', async () => {
    const reg = makeRegistry()
    const resp = await handleMcpRequest(req('notifications/initialized'), reg)
    expect(resp!.result).toEqual({})
  })
})

// ---- 插件构造（不 mount，避免 readline 干扰 vitest stdin） ----

describe('MCP Server 插件', () => {
  it('createMcpServerPlugin 返回 Plugin 对象', () => {
    const plugin = createMcpServerPlugin()
    expect(plugin.name).toBe('plugin:mcp-server')
    expect(plugin.requires).toEqual(['core/tools'])
  })
})