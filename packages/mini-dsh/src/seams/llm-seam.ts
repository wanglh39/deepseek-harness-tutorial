// ============================================================================
// llm-seam.ts —— LLM 后端 Seam（第 6 章用 mock，第 8 章接真实 DeepSeek API）
// ============================================================================
// 这是 dsh "one provider swap changes the whole product" 的核心示例：
//   - Llm 接口声明 chat 能力（Service Definition）
//   - mock / 真实 DeepSeek / OpenAI 兼容 都是 provider（Service Provider）
//   - AgentLoop 通过 useSeam(LlmSeam) 调用，不关心后端是谁（Consumer）
// 换 LLM provider，agent loop 代码不用改——这就是 seam 的力量。
//
// 第 6 章只做 mock provider（按预设序列返回响应，用于测试）。
// 第 8 章会写真实 DeepSeek API provider。
// ============================================================================

import { defineSeam } from '../core/seam'
import { definePlugin } from '../core/plugin'
import type { Plugin } from '../core/plugin'
import type { ModelMessage, ToolCall } from '../core/session-log'
import type { JsonSchema } from '../core/json-schema'

// ---- 角色 1：Service Definition ----

/**
 * 工具规格（传给 LLM，告诉它有哪些工具可调）。
 *
 * 对应 OpenAI/DeepSeek API 的 tools 参数里的 function 定义。
 * parameters 是 JSON Schema，让模型知道参数结构。
 */
export interface ToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters?: JsonSchema
}

/**
 * LLM 的一次响应。
 *
 * - content：文本回复（可能为空字符串，当模型只调工具不说话时）
 * - toolCalls：模型要求调用的工具（空/undefined 表示不调工具，turn 结束）
 */
export interface LlmResponse {
  readonly content: string
  readonly toolCalls?: readonly ToolCall[]
}

/**
 * LLM 后端接口。所有 provider 必须实现它。
 *
 * chat() 接收当前消息历史 + 可用工具规格，返回模型回复。
 * 第 8 章会加流式版（chatStream），第 6 章先做非流式。
 *
 * dsh 的 ctx.llm 就是这个 seam 的真实版。
 */
export interface Llm {
  chat(messages: readonly ModelMessage[], tools?: readonly ToolSpec[]): Promise<LlmResponse>
}

/** LLM seam 定义 */
export const LlmSeam = defineSeam<Llm>('llm', 'LLM 后端')

// ---- 角色 2：Service Provider（mock） ----

/**
 * Mock LLM provider：按预设序列依次返回响应。
 *
 * 用于测试：你提前知道模型该说什么、调什么工具。
 * 每次调 chat() 弹出序列里下一个响应；序列耗尽则抛错（防止意外多调）。
 *
 * @example
 * const mock = createMockLlm([
 *   { content: '', toolCalls: [{ id: '1', name: 'calc', args: { x: 1 } }] },
 *   { content: '结果是 1' },  // 工具执行后第二次调模型，返回最终回复
 * ])
 *
 * 【Python 类比】
 *   class MockLlm:
 *       def __init__(self, responses: list[LlmResponse]):
 *           self._iter = iter(responses)
 *       async def chat(self, messages, tools=None):
 *           return next(self._iter)
 */
export function createMockLlm(responses: readonly LlmResponse[]): Llm {
  let i = 0
  return {
    async chat(): Promise<LlmResponse> {
      if (i >= responses.length) {
        throw new Error(`MockLlm: response sequence exhausted (called ${i + 1} times, only ${responses.length} responses provided)`)
      }
      return responses[i++]
    },
  }
}

/**
 * 把一个 Llm 实现挂到 ctx 的插件（Provider 插件）。
 *
 * @example
 * await host.mount(createLlmPlugin(createMockLlm([...])))
 */
export function createLlmPlugin(llm: Llm): Plugin {
  return definePlugin('seam:llm', (ctx) => {
    ctx.provideSeam(LlmSeam, llm)
  })
}