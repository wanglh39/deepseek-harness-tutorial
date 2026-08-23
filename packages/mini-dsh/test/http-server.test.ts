// ============================================================================
// http-server.test.ts —— HTTP Server 插件测试
// ============================================================================

import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import {
  PluginHost,
  createSessionPlugin,
  createToolRegistryPlugin,
  createLlmPlugin,
  createMockLlm,
  createAgentLoopPlugin,
  createHttpServerPlugin,
  createBuiltinToolsPlugin,
} from '../src/index'

let portCounter = 13000 + Math.floor(Math.random() * 1000)
const hosts: PluginHost[] = []

async function startServer(mockResponses: readonly { content: string; toolCalls?: readonly { id: string; name: string; args: unknown }[] }[]) {
  const host = new PluginHost()
  hosts.push(host)
  const serverPort = portCounter++
  await host.boot([
    createSessionPlugin(),
    createToolRegistryPlugin(),
    createBuiltinToolsPlugin(),
    createLlmPlugin(createMockLlm(mockResponses)),
    createAgentLoopPlugin(),
    createHttpServerPlugin({ port: serverPort, host: '127.0.0.1' }),
  ])
  await new Promise((resolve) => setTimeout(resolve, 50))
  return { host, port: serverPort }
}

afterEach(() => {
  for (const h of hosts) h.dispose()
  hosts.length = 0
})

function request(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let data = ''
        res.on('data', (chunk) => { data += chunk })
        res.on('end', () => {
          try { resolve({ status: res.statusCode ?? 0, data: JSON.parse(data) }) }
          catch { resolve({ status: res.statusCode ?? 0, data }) }
        })
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(JSON.stringify(body))
    req.end()
  })
}

describe('HTTP Server 插件', () => {
  it('GET /health', async () => {
    const { port } = await startServer([{ content: 'ok' }])
    const resp = await request(port, 'GET', '/health')
    expect(resp.status).toBe(200)
    expect(resp.data).toEqual({ ok: true })
  })

  it('POST /chat → { reply }', async () => {
    const { port } = await startServer([{ content: '你好！' }])
    const resp = await request(port, 'POST', '/chat', { message: '你好' })
    expect(resp.status).toBe(200)
    expect(resp.data).toEqual({ reply: '你好！' })
  })

  it('POST /chat/log → { reply, events }', async () => {
    const { port } = await startServer([{ content: 'hi' }])
    const resp = await request(port, 'POST', '/chat/log', { message: 'hello' })
    expect(resp.status).toBe(200)
    const data = resp.data as { reply: string; events: unknown[] }
    expect(data.reply).toBe('hi')
    expect(data.events.length).toBeGreaterThan(0)
    expect((data.events[0] as { type: string }).type).toBe('turn/start')
  })

  it('GET /tools → { tools }', async () => {
    const { port } = await startServer([{ content: 'ok' }])
    const resp = await request(port, 'GET', '/tools')
    expect(resp.status).toBe(200)
    const data = resp.data as { tools: { name: string }[] }
    const names = data.tools.map((t) => t.name)
    expect(names).toContain('calc')
    expect(names).toContain('echo')
  })

  it('404 未知路由', async () => {
    const { port } = await startServer([{ content: 'ok' }])
    const resp = await request(port, 'GET', '/unknown')
    expect(resp.status).toBe(404)
  })

  it('400 缺 message 字段', async () => {
    const { port } = await startServer([{ content: 'ok' }])
    const resp = await request(port, 'POST', '/chat', {})
    expect(resp.status).toBe(400)
    expect((resp.data as { error: string }).error).toContain('message')
  })

  it('含工具调用的对话', async () => {
    const { port } = await startServer([
      { content: '', toolCalls: [{ id: 'c1', name: 'echo', args: { msg: 'test' } }] },
      { content: 'echoed: test' },
    ])
    const resp = await request(port, 'POST', '/chat', { message: 'echo test' })
    expect(resp.status).toBe(200)
    expect((resp.data as { reply: string }).reply).toBe('echoed: test')
  })

  it('unmount 后 server 关闭（可逆 effect）', async () => {
    const { host, port } = await startServer([{ content: 'ok' }])
    const resp1 = await request(port, 'GET', '/health')
    expect(resp1.status).toBe(200)

    host.unmount('plugin:http-server')
    await new Promise((resolve) => setTimeout(resolve, 100))

    await expect(
      new Promise<void>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/health' }, () => resolve())
          .on('error', reject)
      }),
    ).rejects.toThrow()
  })
})
