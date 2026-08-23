// ============================================================================
// agent-loop.ts —— Agent Loop（Turn/Step 对话流，mini-dsh 的心脏）
// ============================================================================
// dsh 的对话流：
//   turn  = 一轮用户对话（用户发一条消息 → 助手完整回应）
//   step  = 一次模型请求 + 可能的工具调用 + 工具执行 + 结果回填
//   一个 turn 内循环 step，直到模型不再调工具（给出最终回复）。
//
// 第 6 章把前 5 章攒的能力组装起来：
//   - SessionLog（第 4 章）记录全过程
//   - EventBus（第 3 章）驱动扩展（turn/step/tool 事件）
//   - LlmSeam（第 5 章+本章）提供 LLM 后端
//   - ToolRegistry（本章）提供工具表
//   - PluginHost（第 1-2 章）管理这一切
//
// 事件流（一个含工具调用的 turn）：
//   turn/start
//   user/message
//   step/start
//   assistant/message (带 toolCalls)
//   tool/call
//   tool/result
//   step/end
//   step/start          ← 工具结果回填后，再问一次模型
//   assistant/message   ← 模型给出最终回复
//   step/end
//   turn/end
// ============================================================================

import { serviceKey } from './context'
import { definePlugin } from './plugin'
import type { Plugin } from './plugin'
import type { Context } from './context'
import { SessionLogKey } from './session'
import { ToolRegistryKey } from './tool-registry'
import { LlmSeam } from '../seams/llm-seam'

// ---- AgentLoop ----

/**
 * Agent Loop：驱动 turn/step 对话流。
 *
 * turn(userMessage) 执行一轮完整对话：
 *   1. 记录 turn/start + user/message 到 log
 *   2. 循环 step：调 LLM → 如果模型要调工具就执行工具 → 结果回填 → 再调 LLM
 *   3. 模型不再调工具时，turn 结束
 *
 * 全程往 SessionLog append 事件，往 EventBus emit 事件。
 * 扩展插件可以监听 turn/step/tool 事件做日志、telemetry、UI 更新等。
 *
 * maxSteps 防死循环（模型一直调工具不停时强制终止）。
 */
export class AgentLoop {
  constructor(
    private readonly ctx: Context,
    private readonly maxSteps: number = 20,
  ) {}

  /**
   * 执行一轮对话。
   *
   * @param userMessage 用户输入文本
   * @returns 这一轮助手的最终回复文本（最后一个 assistant/message 的 content）
   *
   * @example
   * const loop = ctx.consume(AgentLoopKey)
   * const reply = await loop.turn('1+1=?')
   * // reply === '2'
   */
  async turn(userMessage: string): Promise<string> {
    const log = this.ctx.consume(SessionLogKey)
    const toolRegistry = this.ctx.consume(ToolRegistryKey)
    const llm = this.ctx.useSeam(LlmSeam)

    // ---- turn 开始 ----
    log.append('turn/start', {})
    log.append('user/message', { content: userMessage })
    await this.ctx.emit('turn/start', { content: userMessage })

    let lastAssistantContent = ''

    // ---- step 循环 ----
    for (let step = 0; step < this.maxSteps; step++) {
      log.append('step/start', { step })
      await this.ctx.emit('step/start', { step })

      // 1. 从 log 投影出模型可见的消息
      const messages = log.deriveMessages()
      // 2. 取工具规格
      const tools = toolRegistry.specs()
      // 3. 调 LLM
      const response = await llm.chat(messages, tools)

      const toolCalls = response.toolCalls ?? []

      if (toolCalls.length > 0) {
        // 模型要调工具：记录 assistant 消息（含 toolCalls）
        log.append('assistant/message', {
          content: response.content,
          toolCalls,
        })

        // 逐个执行工具调用（通过 executeCall 统一入口：
        // schema 验证 + 权限检查 + 格式化都在里面，agent loop 不用关心）
        for (const call of toolCalls) {
          log.append('tool/call', { id: call.id, name: call.name, args: call.args })
          await this.ctx.emit('tool/call', { id: call.id, name: call.name, args: call.args })

          const { formatted } = await toolRegistry.executeCall(call)

          log.append('tool/result', { tool: call.name, callId: call.id, result: formatted })
          await this.ctx.emit('tool/result', { id: call.id, name: call.name, result: formatted })
        }

        log.append('step/end', { step })
        await this.ctx.emit('step/end', { step })
        // 继续下一个 step：工具结果已回填到 log，下次 deriveMessages 会带上
        // 模型看到工具结果后可能给出最终回复，或继续调工具
      } else {
        // 模型没调工具：这是最终回复，turn 结束
        log.append('assistant/message', { content: response.content })
        lastAssistantContent = response.content

        log.append('step/end', { step })
        await this.ctx.emit('step/end', { step })
        break
      }
    }

    // ---- turn 结束 ----
    log.append('turn/end', {})
    await this.ctx.emit('turn/end', {})

    return lastAssistantContent
  }
}

// ---- 插件 ----

/** AgentLoop 的服务 key */
export const AgentLoopKey = serviceKey<AgentLoop>('agent-loop')

/**
 * Agent Loop 插件。install 时 provide 一个 AgentLoop 到 ctx。
 *
 * 依赖：
 *   - 'core/session' —— 需要 SessionLog
 *   - 'seam:llm'     —— 需要 LLM 后端 provider
 *   - 'core/tools'   —— 需要 ToolRegistry
 *
 * @param maxSteps 单轮最大 step 数（防死循环，默认 20）
 */
export function createAgentLoopPlugin(maxSteps: number = 20): Plugin {
  return definePlugin(
    'core/agent-loop',
    (ctx) => {
      ctx.provide(AgentLoopKey, new AgentLoop(ctx, maxSteps))
    },
    ['core/session', 'seam:llm', 'core/tools'],
  )
}