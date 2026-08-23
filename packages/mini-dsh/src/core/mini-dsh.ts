// ============================================================================
// mini-dsh.ts —— 整合工厂：一行启动完整 mini-dsh
// ============================================================================
// 把 1-9 章的能力串成一个开箱即用的 agent：
//   createMiniDsh({ apiKey: 'sk-...' })  →  { turn, log, registry, ... }
//
// 内置：
//   - SessionLog + ToolRegistry + AgentLoop（base profile）
//   - calc /; echo; 内存 FS 工具（readFile/writeFile/listDir）
//   - mock LLM（无 apiKey 时）或 真实 DeepSeek（有 apiKey 时）
//
// 这是 mini-dsh 的"门面"——用户不需要了解插件/seam/profile 细节，
// 一行启动就能跑对话。想深度定制再下沉到 bootBundle。
// ============================================================================

import { PluginHost } from './host'
import { definePlugin } from './plugin'
import type { Plugin } from './plugin'
import { serviceKey } from './context'
import { createSessionPlugin, SessionLogKey } from './session'
import { createToolRegistryPlugin, ToolRegistryKey, registerTool, ToolRegistry } from './tool-registry'
import type { Tool } from './tool-registry'
import { createAgentLoopPlugin, AgentLoopKey, AgentLoop } from './agent-loop'
import { createLlmPlugin } from '../seams/llm-seam'
import type { Llm } from '../seams/llm-seam'
import { createMockLlm } from '../seams/llm-seam'
import { createDeepSeekLlm } from '../seams/deepseek-llm'
import { defineProfile, defineBundle, bootBundle, ConfigKey } from './profile'
import type { Config } from './profile'
import type { SessionLog } from './session-log'

// ---- 内置工具 ----

/**
 * calc 工具：安全算术计算器。
 * 只允许数字和 + - * / ( ) .，防止代码注入。
 */
export const calcTool: Tool = {
  name: 'calc',
  description: '算术计算器。参数: { "expr": "1+2*3" }',
  parameters: {
    type: 'object',
    properties: { expr: { type: 'string', description: '算术表达式' } },
    required: ['expr'],
  },
  handler: async (args) => {
    const { expr } = args as { expr: string }
    if (!/^[\d+\-*/().\s]+$/.test(expr)) {
      throw new Error(`calc: expression contains invalid characters: "${expr}"`)
    }
    return new Function(`return (${expr})`)()
  },
}

/** echo 工具：原样返回输入（测试用） */
export const echoTool: Tool = {
  name: 'echo',
  description: '回声工具。参数: { "msg": "任意文本" }',
  parameters: {
    type: 'object',
    properties: { msg: { type: 'string' } },
    required: ['msg'],
  },
  handler: async (args) => (args as { msg: string }).msg,
}

/**
 * 内存文件系统工具集（readFile/writeFile/listDir）。
 * 返回一个插件，install 时注册三个工具 + 创建内存 FS。
 */
export function createMemoryFsToolsPlugin(initial: Record<string, string> = {}): Plugin {
  return definePlugin(
    'tools:memory-fs',
    (ctx) => {
      const registry = ctx.consume(ToolRegistryKey)
      const files = new Map<string, string>(Object.entries(initial))

      registerTool(ctx, registry, {
        name: 'readFile',
        description: '读文件。参数: { "path": "/path/to/file" }',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
        handler: async (args) => {
          const { path } = args as { path: string }
          const content = files.get(path)
          if (content === undefined) throw new Error(`File not found: ${path}`)
          return content
        },
      })

      registerTool(ctx, registry, {
        name: 'writeFile',
        description: '写文件。参数: { "path": "/path", "content": "..." }',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
        handler: async (args) => {
          const { path, content } = args as { path: string; content: string }
          files.set(path, content)
          return `written ${content.length} bytes to ${path}`
        },
      })

      registerTool(ctx, registry, {
        name: 'listDir',
        description: '列目录。参数: { "prefix": "/path/" }',
        parameters: {
          type: 'object',
          properties: { prefix: { type: 'string' } },
          required: ['prefix'],
        },
        handler: async (args) => {
          const { prefix } = args as { prefix: string }
          return [...files.keys()].filter((k) => k.startsWith(prefix))
        },
      })
    },
    ['core/tools'],
  )
}

/** 内置工具插件（calc + echo） */
export function createBuiltinToolsPlugin(): Plugin {
  return definePlugin(
    'tools:builtin',
    (ctx) => {
      const registry = ctx.consume(ToolRegistryKey)
      registerTool(ctx, registry, calcTool)
      registerTool(ctx, registry, echoTool)
    },
    ['core/tools'],
  )
}

// ---- MiniDsh 对象 ----

/**
 * createMiniDsh 的返回值——一个开箱即用的 agent。
 *
 * - turn(message)：跑一轮对话，返回助手回复
 * - host/loop/log/registry/config：底层组件，需要深度定制时用
 */
export interface MiniDsh {
  /** PluginHost（底层） */
  host: PluginHost
  /** AgentLoop（底层） */
  loop: AgentLoop
  /** SessionLog（底层） */
  log: SessionLog
  /** ToolRegistry（底层） */
  registry: ToolRegistry
  /** 最终配置 */
  config: Config
  /** 跑一轮对话 */
  turn(message: string): Promise<string>
}

// ---- MiniDshOptions ----

/**
 * createMiniDsh 配置。
 *
 * LLM 优先级：options.llm > options.apiKey（创建 DeepSeek）> mock
 */
export interface MiniDshOptions {
  /** DeepSeek API key（提供则用真实 API） */
  apiKey?: string
  /** 模型名，默认 'deepseek-chat' */
  model?: string
  /** 最大 step 数，默认 20 */
  maxSteps?: number
  /** 是否流式，默认 false */
  stream?: boolean
  /** 自定义 LLM provider（覆盖 apiKey） */
  llm?: Llm
  /** 额外工具插件 */
  extraPlugins?: readonly Plugin[]
  /** 额外配置 */
  config?: Config
}

// ---- createMiniDsh 工厂 ----

/**
 * 一行启动完整 mini-dsh。
 *
 * @example
 * // 用真实 DeepSeek
 * const dsh = createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY! })
 * const reply = await dsh.turn('1+1=?')
 *
 * @example
 * // 用 mock（测试）
 * const dsh = createMiniDsh({
 *   llm: createMockLlm([{ content: 'hello' }]),
 * })
 * const reply = await dsh.turn('hi')
 */
export async function createMiniDsh(options: MiniDshOptions = {}): Promise<MiniDsh> {
  const {
    apiKey,
    model = 'deepseek-chat',
    maxSteps = 20,
    stream = false,
    llm: customLlm,
    extraPlugins = [],
    config: extraConfig = {},
  } = options

  // 决定 LLM provider
  let llm: Llm
  if (customLlm !== undefined) {
    llm = customLlm
  } else if (apiKey !== undefined) {
    llm = createDeepSeekLlm({ apiKey, model, stream })
  } else {
    llm = createMockLlm([{ content: '(mock LLM: no apiKey provided)' }])
  }

  // 定义 profiles
  const profiles = {
    base: defineProfile(
      'base',
      [
        createSessionPlugin(),
        createToolRegistryPlugin(),
        createBuiltinToolsPlugin(),
        createMemoryFsToolsPlugin(),
        createAgentLoopPlugin(maxSteps),
        createLlmPlugin(llm),
        ...extraPlugins,
      ],
      { 'agent.maxSteps': maxSteps, 'llm.model': model, ...extraConfig },
    ),
  }

  const bundle = defineBundle('default', ['base'], extraConfig)

  // boot
  const host = new PluginHost()
  await bootBundle(host, profiles, bundle)

  // 组装 MiniDsh 对象
  const loop = host.ctx.consume(AgentLoopKey)
  const log = host.ctx.consume(SessionLogKey)
  const registry = host.ctx.consume(ToolRegistryKey)
  const config = host.ctx.consume(ConfigKey)

  return {
    host,
    loop,
    log,
    registry,
    config,
    turn: (message: string) => loop.turn(message),
  }
}