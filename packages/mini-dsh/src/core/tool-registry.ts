// ============================================================================
// tool-registry.ts —— 工具管道（第 7 章扩展：schema 验证 + 权限 + 格式化）
// ============================================================================
// 第 6 章的极简版只管注册/查找。第 7 章升级为完整工具管道：
//   1. JSON Schema 参数验证 —— 调用前验证参数，防止模型乱传
//   2. 权限控制 —— 工具声明需要的权限，registry 管理授权，未授权工具不可见
//   3. 结果格式化 —— 工具返回任意类型，自动格式化成模型可读字符串
//   4. executeCall 统一入口 —— agent loop 只调这一个方法，上面三步都内置
//
// 关键：agent loop 把 tool.handler() 改成 toolRegistry.executeCall()，
// schema 验证/权限检查/格式化全在 executeCall 里，agent loop 不用关心。
// ============================================================================

import { serviceKey, type Context } from './context'
import { definePlugin } from './plugin'
import type { Plugin } from './plugin'
import type { ToolSpec } from '../seams/llm-seam'
import type { JsonSchema } from './json-schema'
import { validateAgainstSchema } from './json-schema'
import type { ToolCall } from './session-log'

// ---- Tool 契约 ----

/**
 * 一个工具：名字 + 描述 + handler + 可选的参数 schema + 可选的权限标签。
 *
 * - parameters：JSON Schema 描述参数结构。调用前验证，不合法抛错。
 * - permissions：权限标签数组（如 ['fs:read']）。registry 需要授权才能用。
 *
 * 【Python 类比】
 *   @dataclass
 *   class Tool:
 *       name: str
 *       description: str
 *       parameters: JsonSchema | None = None
 *       permissions: tuple[str, ...] = ()
 *       handler: Callable[[Any], Awaitable[Any]]
 */
export interface Tool {
  readonly name: string
  readonly description: string
  readonly parameters?: JsonSchema
  readonly permissions?: readonly string[]
  handler: (args: unknown) => Promise<unknown>
}

// ---- 执行结果 ----

/**
 * executeCall 的返回值。
 *
 * - raw：handler 的原始返回值（任意类型）
 * - formatted：格式化后的字符串（写入 log 的 tool/result content）
 */
export interface ToolExecResult {
  readonly raw: unknown
  readonly formatted: string
}

// ---- ToolRegistry ----

/**
 * 工具注册表 + 管道。agent loop 通过它查工具、列工具规格、统一执行调用。
 *
 * 权限模型：
 *   - 默认全授予（grantedPermissions = null）
 *   - 调 grant(p) 后切到白名单模式：只有 p 中的权限被授予
 *   - 工具没声明 permissions → 总是可用
 *   - 工具声明了 permissions → 每个 permission 都要被授予才可用
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()
  /** null = 全授予（默认）；Set = 白名单模式 */
  private grantedPermissions: Set<string> | null = null

  // ---- 注册 ----

  /** 注册一个工具。同名覆盖。返回注销函数（移除该工具）。 */
  register(tool: Tool): () => void {
    this.tools.set(tool.name, tool)
    return () => this.tools.delete(tool.name)
  }

  /** 按名取工具（不检查权限），不存在返回 undefined */
  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  // ---- 权限 ----

  /**
   * 授予权限。第一次调用时从"全授予"切到"白名单"模式。
   *
   * @example
   * registry.grant(['fs:read', 'fs:write'])  // 只授 fs 读写
   */
  grant(permissions: readonly string[]): void {
    if (this.grantedPermissions === null) {
      this.grantedPermissions = new Set()
    }
    for (const p of permissions) {
      this.grantedPermissions.add(p)
    }
  }

  /** 撤销权限 */
  revoke(permissions: readonly string[]): void {
    if (this.grantedPermissions === null) return
    for (const p of permissions) {
      this.grantedPermissions.delete(p)
    }
  }

  /** 检查某权限是否被授予 */
  hasPermission(permission: string): boolean {
    if (this.grantedPermissions === null) return true // 全授予模式
    return this.grantedPermissions.has(permission)
  }

  /** 检查工具是否可用（所有声明的权限都被授予） */
  isAvailable(tool: Tool): boolean {
    if (tool.permissions === undefined || tool.permissions.length === 0) {
      return true // 无权限声明，总是可用
    }
    return tool.permissions.every((p) => this.hasPermission(p))
  }

  /** 当前是否白名单模式 */
  get isWhitelistMode(): boolean {
    return this.grantedPermissions !== null
  }

  // ---- 规格 ----

  /** 列出有权限的工具规格（传给 LLM 的 tools 参数）。无权限的工具不列出。 */
  specs(): ToolSpec[] {
    return [...this.tools.values()]
      .filter((t) => this.isAvailable(t))
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }))
  }

  // ---- 统一执行入口 ----

  /**
   * 执行一次工具调用（agent loop 的唯一调用点）。
   *
   * 流程：get tool → 检查权限 → 验证 schema → 调 handler → 格式化结果
   *
   * @throws Error —— 工具不存在 / 权限不足 / schema 验证失败
   * @returns { raw, formatted } —— 原始结果 + 格式化字符串
   */
  async executeCall(call: ToolCall): Promise<ToolExecResult> {
    // 1. 查工具
    const tool = this.tools.get(call.name)
    if (tool === undefined) {
      throw new Error(
        `Tool "${call.name}" not found. Available: ${this.specs().map((t) => t.name).join(', ') || '(none)'}`,
      )
    }

    // 2. 检查权限
    if (!this.isAvailable(tool)) {
      throw new Error(
        `Tool "${call.name}" requires permissions [${tool.permissions?.join(', ')}] ` +
          `but not all are granted. Granted: [${this.grantedPermissions === null ? '*' : [...this.grantedPermissions].join(', ')}]`,
      )
    }

    // 3. 验证参数 schema
    if (tool.parameters !== undefined) {
      const errors = validateAgainstSchema(call.args, tool.parameters)
      if (errors.length > 0) {
        throw new Error(
          `Tool "${call.name}" parameter validation failed:\n  ${errors.join('\n  ')}`,
        )
      }
    }

    // 4. 调 handler
    const raw = await tool.handler(call.args)

    // 5. 格式化结果
    const formatted = formatResult(raw)

    return { raw, formatted }
  }

  /** 工具数量 */
  get size(): number {
    return this.tools.size
  }
}

// ---- 结果格式化 ----

/**
 * 把工具返回的任意类型格式化成模型可读字符串。
 *
 * - string → 原样
 * - number/boolean → String()
 * - object/array → JSON.stringify（带 2 空格缩进）
 * - undefined/null → ""
 *
 * 【Python 类比】
 *   def format_result(raw):
 *       if isinstance(raw, str): return raw
 *       if raw is None: return ''
 *       return json.dumps(raw, indent=2, ensure_ascii=False)
 */
export function formatResult(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw === undefined || raw === null) return ''
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return JSON.stringify(raw, null, 2)
}

// ---- 插件 ----

/** ToolRegistry 的服务 key */
export const ToolRegistryKey = serviceKey<ToolRegistry>('tool-registry')

/**
 * 工具注册表插件。install 时 provide 一个 ToolRegistry 到 ctx。
 */
export function createToolRegistryPlugin(): Plugin {
  return definePlugin('core/tools', (ctx) => {
    const registry = new ToolRegistry()
    ctx.provide(ToolRegistryKey, registry)
  })
}

/**
 * 注册单个工具的插件辅助函数。
 *
 * 注册是可逆的：插件卸载时工具自动从注册表移除（通过 onDispose）。
 */
export function registerTool(ctx: Context, registry: ToolRegistry, tool: Tool): void {
  const unregister = registry.register(tool)
  ctx.onDispose(unregister)
}
