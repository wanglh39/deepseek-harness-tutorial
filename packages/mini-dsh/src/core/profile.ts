// ============================================================================
// profile.ts —— Profile/Bundle 配置组合系统
// ============================================================================
// dsh 的配置组合：
//   - Profile：一组插件 + 配置值（如 "dev" = mock LLM + 内存 FS + 调试日志）
//   - Bundle：分层叠加，按优先级 patch（base → profile → project → CLI）
//   - 任何配置行可被覆盖：逐 key 覆盖，不是整体替换
//
// 分层优先级（低 → 高）：
//   bundle.profiles[0].config → profiles[1].config → ... → bundle.overrides
//   高优先级覆盖低优先级（同 key 后覆盖前）
//
// 扁平 dot-notation key（如 'agent.maxSteps'），不做深合并——简单可预测。
// ============================================================================

import { serviceKey } from './context'
import { definePlugin } from './plugin'
import type { Plugin } from './plugin'
import type { PluginHost } from './host'

// ---- Config ----

/**
 * 扁平配置：dot-notation key → 任意值。
 *
 * 用扁平 key 而非嵌套对象，patch 简单（逐 key 后覆盖前），可预测。
 *
 * @example
 * { 'agent.maxSteps': 20, 'llm.model': 'deepseek-chat', 'llm.apiKey': 'sk-...' }
 *
 * 【Python 类比】
 *   config: dict[str, Any] = {'agent.max_steps': 20, ...}
 */
export type Config = Record<string, unknown>

/** Config 的服务 key，bootBundle 会 provide resolved config 到 ctx */
export const ConfigKey = serviceKey<Config>('config')

// ---- Profile ----

/**
 * Profile：一组插件 + 配置值。
 *
 * 代表一个"环境"或"角色"：development、production、sandbox、test...
 * 不是最终配置——多个 profile 叠加 + overrides 才是最终配置（由 Bundle 决定）。
 *
 * @example
 * const devProfile = defineProfile('dev', [
 *   createLlmPlugin(createMockLlm([...])),
 * ], { 'llm.backend': 'mock' })
 */
export interface Profile {
  readonly name: string
  readonly plugins: readonly Plugin[]
  readonly config: Config
}

/** 定义一个 profile */
export function defineProfile(
  name: string,
  plugins: readonly Plugin[] = [],
  config: Config = {},
): Profile {
  return { name, plugins, config }
}

// ---- Bundle ----

/**
 * Bundle：决定用哪些 profile、按什么顺序叠加、额外覆盖什么。
 *
 * 分层（低 → 高优先级）：
 *   profiles[0] → profiles[1] → ... → overrides
 *
 * @example
 * // 开发：base + dev
 * const devBundle = defineBundle('dev', ['base', 'dev'])
 * // 生产：base + prod + CLI 覆盖 maxSteps
 * const prodBundle = defineBundle('prod', ['base', 'prod'], { 'agent.maxSteps': 10 })
 */
export interface Bundle {
  readonly name: string
  readonly profiles: readonly string[]
  readonly overrides: Config
}

/** 定义一个 bundle */
export function defineBundle(
  name: string,
  profiles: readonly string[] = [],
  overrides: Config = {},
): Bundle {
  return { name, profiles, overrides }
}

// ---- 解析 ----

/**
 * 解析最终配置：按 bundle.profiles 顺序叠加各 profile 的 config，
 * 最后用 bundle.overrides 覆盖。
 *
 * 后覆盖前（同 key）。这是"任何配置行可被覆盖"的实现。
 *
 * @example
 * resolveConfig(profiles, bundle)
 * // → { ...profiles[bundle.profiles[0]].config, ...profiles[...].config, ...bundle.overrides }
 */
export function resolveConfig(
  profileMap: Readonly<Record<string, Profile>>,
  bundle: Bundle,
): Config {
  const result: Config = {}
  for (const profileName of bundle.profiles) {
    const profile = profileMap[profileName]
    if (profile === undefined) {
      throw new Error(`Bundle "${bundle.name}" references unknown profile "${profileName}"`)
    }
    Object.assign(result, profile.config)
  }
  Object.assign(result, bundle.overrides)
  return result
}

/**
 * 解析最终插件列表：按 bundle.profiles 顺序合并各 profile 的 plugins，去重。
 *
 * 去重按 plugin.name：同名插件只保留第一次出现的（低优先级先注册，
 * 高优先级如果同名则跳过——因为低优先级通常是 base，已注册了核心插件）。
 */
export function resolvePlugins(
  profileMap: Readonly<Record<string, Profile>>,
  bundle: Bundle,
): Plugin[] {
  const seen = new Set<string>()
  const result: Plugin[] = []
  for (const profileName of bundle.profiles) {
    const profile = profileMap[profileName]
    if (profile === undefined) {
      throw new Error(`Bundle "${bundle.name}" references unknown profile "${profileName}"`)
    }
    for (const plugin of profile.plugins) {
      if (!seen.has(plugin.name)) {
        seen.add(plugin.name)
        result.push(plugin)
      }
    }
  }
  return result
}

// ---- bootBundle ----

/**
 * 解析 bundle 并 boot 到 host：
 *   1. resolveConfig → provide 到 ctx（ConfigKey）
 *   2. resolvePlugins → boot 到 host
 *
 * 插件可以通过 ctx.consume(ConfigKey) 读最终配置。
 *
 * @example
 * const host = new PluginHost()
 * await bootBundle(host, profiles, devBundle)
 * const config = host.ctx.consume(ConfigKey)
 * console.log(config['agent.maxSteps'])  // 20
 */
export async function bootBundle(
  host: PluginHost,
  profileMap: Readonly<Record<string, Profile>>,
  bundle: Bundle,
): Promise<void> {
  const config = resolveConfig(profileMap, bundle)
  const plugins = resolvePlugins(profileMap, bundle)

  // 先 provide config（用一个内部插件，确保 config 在其他插件 install 前可用）
  const configPlugin = definePlugin('core/config', (ctx) => {
    ctx.provide(ConfigKey, config)
  })

  await host.boot([configPlugin, ...plugins])
}