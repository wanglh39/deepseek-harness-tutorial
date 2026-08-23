// ============================================================================
// session-log.ts —— 会话事件日志（dsh 的"真相源"）
// ============================================================================
// dsh 核心信条："Model-visible means logged."
// 任何到达模型请求的东西都必须从 log 可重建。session log 是 append-only
// 的事件流，deriveMessages() 从它投影出模型可见的消息历史。
//
// fork / resume / 回放 / telemetry / persistence 都从这条流派生。
//
// 本章实现：
//   1. SessionLog —— append-only 事件日志
//   2. deriveMessages() —— 投影成模型消息
//   3. fork() —— 从某个点分叉（用于 branch/resume）
//   4. query() —— 按类型查询事件
// ============================================================================

// ---- 事件类型 ----

/**
 * 一个 session 事件（不可变事实）。
 *
 * dsh 的 session 事件包括：
 *   - turn/start, turn/end     —— 一轮对话的边界
 *   - step/start, step/end     —— 一次模型请求的边界
 *   - user/message             —— 用户输入
 *   - assistant/message        —— 助手完整回复
 *   - assistant/chunk          —— 流式 chunk（保留回放/UI 保真）
 *   - tool/call, tool/result   —— 工具调用与结果
 *
 * 【Python 类比】
 *   @dataclass(frozen=True)
 *   class SessionEvent:
 *       id: int
 *       timestamp: float
 *       type: str
 *       data: Any
 */
export interface SessionEvent {
  readonly id: number
  readonly timestamp: number
  readonly type: string
  readonly data: unknown
}

// ---- 工具调用（跨 log / llm / agent-loop 的共享类型） ----

/**
 * 一次工具调用（模型要求调用某个工具）。
 *
 * dsh / OpenAI / DeepSeek API 格式：assistant 消息可以带一组 tool_calls，
 * 每个含 id（用于匹配结果）、name（工具名）、args（参数）。
 *
 * 【Python 类比】
 *   @dataclass(frozen=True)
 *   class ToolCall:
 *       id: str
 *       name: str
 *       args: Any
 */
export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly args: unknown
}

// ---- 模型消息（deriveMessages 的输出） ----

/**
 * 模型可见的消息。deriveMessages() 把 session 事件投影成这个格式。
 *
 * role:
 *   - 'user'     —— 来自 user/message 事件
 *   - 'assistant' —— 来自 assistant/message 事件（可带 toolCalls）
 *   - 'tool'     —— 来自 tool/result 事件
 *
 * turn/* 和 step/* 是结构事件，不直接投影为消息（它们标记边界）。
 * tool/call 也不单独投影（它是 assistant 消息的一部分：assistant 消息
 * 带 toolCalls 字段，tool/result 带 toolCallId 关联）。
 */
export interface ModelMessage {
  readonly role: 'user' | 'assistant' | 'tool'
  readonly content: string
  /** assistant 消息要求的工具调用（仅 role='assistant' 时可能有） */
  readonly toolCalls?: readonly ToolCall[]
  /** tool 结果消息的工具名（仅 role='tool' 时有） */
  readonly toolName?: string
  /** tool 结果消息关联的调用 id（仅 role='tool' 时有） */
  readonly toolCallId?: string
}

// ---- SessionLog ----

/**
 * Append-only 会话事件日志。
 *
 * 核心不变量：**只能 append，不能修改/删除已追加的事件**。
 * 这保证 log 是"事实"——一旦发生就不可篡改。
 *
 * 【Python 类比】
 *   class SessionLog:
 *       def __init__(self):
 *           self._events: list[SessionEvent] = []
 *       def append(self, type: str, data: Any) -> SessionEvent: ...
 *       def derive_messages(self) -> list[ModelMessage]: ...
 */
export class SessionLog {
  private readonly _events: SessionEvent[] = []
  private nextId = 0

  /** 只读事件列表 */
  get events(): readonly SessionEvent[] {
    return this._events
  }

  /** 事件数量 */
  get length(): number {
    return this._events.length
  }

  /** 最后一个事件 */
  get last(): SessionEvent | undefined {
    return this._events[this._events.length - 1]
  }

  /**
   * 追加一个事件（唯一写入操作）。
   *
   * 返回追加的事件（带分配的 id 和 timestamp）。
   * append 是 O(1)，不触发任何投影——投影是按需的（deriveMessages）。
   */
  append(type: string, data: unknown): SessionEvent {
    const event: SessionEvent = {
      id: this.nextId++,
      timestamp: Date.now(),
      type,
      data,
    }
    this._events.push(event)
    return event
  }

  /**
   * 从 log 投影出模型可见的消息序列。
   *
   * 这是"模型看到的上下文"。每次发 LLM 请求前调 deriveMessages()
   * 得到 messages 数组，传给模型 API。
   *
   * 投影规则：
   *   user/message      → { role: 'user', content }
   *   assistant/message → { role: 'assistant', content }
   *   tool/result       → { role: 'tool', content, toolName, toolCallId }
   *   turn/*, step/*, tool/call → 不投影（结构事件）
   *
   * dsh 原文："deriveMessages() projects model history from it"
   */
  deriveMessages(): ModelMessage[] {
    const messages: ModelMessage[] = []
    for (const e of this._events) {
      switch (e.type) {
        case 'user/message':
          messages.push({
            role: 'user',
            content: (e.data as { content: string }).content,
          })
          break
        case 'assistant/message': {
          const d = e.data as { content: string; toolCalls?: ToolCall[] }
          messages.push({
            role: 'assistant',
            content: d.content,
            toolCalls: d.toolCalls,
          })
          break
        }
        case 'tool/result': {
          const d = e.data as { tool?: string; callId?: string; result: unknown }
          messages.push({
            role: 'tool',
            content: typeof d.result === 'string' ? d.result : JSON.stringify(d.result),
            toolName: d.tool,
            toolCallId: d.callId,
          })
          break
        }
        // turn/*, step/*, tool/call, assistant/chunk 不直接投影
        // （assistant/chunk 在真实实现里用于流式 UI，deriveMessages 用 assistant/message）
      }
    }
    return messages
  }

  /**
   * 从某个事件 id 处分叉，创建新 log，复制到该点的所有事件。
   *
   * 用途：从历史某个点"另起炉灶"——比如用户想修改之前的某条消息后重新走。
   * 原日志不变，fork 产生新日志独立演化。
   *
   * @param boundaryId —— 分叉点（包含该 id 及之前的事件）。不传则复制全部。
   *
   * dsh 原文："Fork, resume, transcripts ... all derive from this stream."
   */
  fork(boundaryId?: number): SessionLog {
    const forked = new SessionLog()
    const source =
      boundaryId !== undefined
        ? this._events.filter((e) => e.id <= boundaryId)
        : this._events
    for (const e of source) {
      forked.append(e.type, e.data)
    }
    return forked
  }

  /**
   * 按类型查询事件。
   *
   * @example
   * log.query('tool/call')   // 所有工具调用事件
   */
  query(type: string): readonly SessionEvent[] {
    return this._events.filter((e) => e.type === type)
  }

  /** 获取指定 id 的事件 */
  get(id: number): SessionEvent | undefined {
    return this._events.find((e) => e.id === id)
  }
}