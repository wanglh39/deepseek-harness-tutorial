# 第 4 章：Session Log（真相源）

> **目标**：实现 dsh 的"真相源"——append-only 会话事件日志。理解为什么"Model-visible means logged"，以及 `deriveMessages()` 如何从事件流投影出模型可见的消息历史。fork/resume/回放都从这条流派生。
>
> 产出：`session-log.ts`（SessionLog + deriveMessages + fork），`session.ts`（会话插件），新增 18 个测试。

---

## 1. 设计动机：为什么需要"真相源"

### 1.1 问题：状态从哪来？

一个 agent 对话涉及很多状态：用户说了什么、助手回了什么、调了哪些工具、工具返回了什么……这些信息从哪来？

**朴素方案**：维护一个 `messages: Message[]` 数组，每次对话往里 push。问题：

1. **工具调用怎么存？** 工具调用是助手消息的一部分，但工具结果要单独存——它们之间的关系怎么表达？
2. **流式响应怎么存？** 流式 chunk 要实时显示，但模型需要的是完整消息——存 chunk 还是存完整？
3. **fork/resume 怎么做？** 用户想回到第 3 轮重新走——你怎么"回到过去"？
4. **遥测/审计怎么做？** 你想记录"每一轮花了多久"——这个信息存在哪？

### 1.2 dsh 的方案：事件溯源（Event Sourcing）

**不存"当前状态"，存"发生过的事件"**。当前状态从事件流**投影**出来。

```
事件流（append-only）：
  [user/message] [assistant/message] [tool/call] [tool/result] [assistant/message]
       ↓ 投影
模型消息（deriveMessages）：
  [{role:user}, {role:assistant, toolCalls}, {role:tool, result}, {role:assistant}]
       ↓ 投影
UI 轮次（deriveUITurns）：
  [{user: "...", assistant: "...", tools: [...]}]
       ↓ 投影
遥测（deriveTelemetry）：
  [{turn: 1, duration: 1.2s, toolCalls: 1}]
```

同一份事件流，多种投影。**事件流是唯一真相源**，所有"视图"都从它派生。

### 1.3 为什么 append-only？

**只能追加，不能修改/删除**。原因：

1. **不可篡改**：一旦发生就是事实。你不能"修改"历史，只能追加新事件。
2. **可回放**：从事件流重放就能重建任意时刻的状态。
3. **可 fork**：从某个事件点复制一份，独立演化——原日志不变。

**类比**：
- 会计账本（只追加条目，不能改）
- Git 历史（不可变 commit）
- 银行交易记录（只追加）

### 1.4 "Model-visible means logged" 为什么这么严格？

dsh 的核心信条：**模型能看到的一切都必须从 log 可重建**。这不是建议，是运行时不变量。

为什么？因为 log 是**唯一真相源**。如果模型看到了 log 里没有的东西：

- **fork 会丢失**：fork 到某个点重新走，那个"log 外的东西"不会出现在 fork 里
- **resume 会丢失**：从持久化恢复，那个东西不会被恢复
- **回放会丢失**：回放事件流重建状态，那个东西不会出现
- **行为不可复现**：同样的 log，不同的运行结果——调试噩梦

所以 dsh 强制：**任何到达模型请求的东西，都必须先 append 到 log**。

---

## 2. dsh 原文怎么说

> *"The session log is the source of the context the model sees. deriveMessages() projects model history from it. Fork, resume, transcripts, telemetry, and persistence all derive from this stream."*
>
> ***"Model-visible means logged."*** *Anything that reaches a model request must be reconstructable from the log, and a runtime invariant asserts it.*

---

## 3. 核心类型

### 3.1 SessionEvent

```ts
export interface SessionEvent {
  readonly id: number
  readonly timestamp: number
  readonly type: string
  readonly data: unknown
}
```

- `readonly id`：递增 id（0, 1, 2...），唯一标识
- `readonly timestamp`：`Date.now()`，发生时间
- `readonly type`：事件类型（如 `'user/message'`）
- `readonly data`：事件数据（不同 type 结构不同）
- 全部 `readonly`：事件不可变

**Python 类比**：

```python
@dataclass(frozen=True)
class SessionEvent:
    id: int
    timestamp: float
    type: str
    data: Any
```

### 3.2 事件类型一览

| 事件 | data 结构 | 含义 | deriveMessages 投影? |
|---|---|---|---|
| `turn/start` | `{ turnId }` | 一轮对话开始 | ✗（结构事件） |
| `turn/end` | `{ turnId }` | 一轮对话结束 | ✗ |
| `step/start` | `{ stepId }` | 一次模型请求开始 | ✗ |
| `step/end` | `{ stepId }` | 一次模型请求结束 | ✗ |
| `user/message` | `{ content }` | 用户输入 | ✓ → `{ role: 'user' }` |
| `assistant/message` | `{ content, toolCalls? }` | 助手完整回复 | ✓ → `{ role: 'assistant' }` |
| `assistant/chunk` | `{ content }` | 流式 chunk | ✗（用于 UI 流式） |
| `tool/call` | `{ id, name, args }` | 工具调用 | ✗（是 assistant 消息的一部分） |
| `tool/result` | `{ tool, callId, result }` | 工具结果 | ✓ → `{ role: 'tool' }` |

**为什么有结构事件**（turn/step）：它们标记边界，不直接成为模型消息，但用于 UI 渲染（"第 1 轮"、"第 2 步"）、遥测（每轮耗时）等投影。

**为什么 `assistant/chunk` 不投影**：chunk 是流式碎片，用于 UI 实时渲染。模型需要的是完整消息，所以投影用 `assistant/message`。chunk 在 log 里保留是为了回放/UI 保真。

### 3.3 ModelMessage

```ts
export interface ModelMessage {
  readonly role: 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCalls?: readonly ToolCall[]   // assistant 消息可带工具调用
  readonly toolName?: string                  // tool 结果的工具名
  readonly toolCallId?: string                // tool 结果关联的调用 id
}
```

这是 `deriveMessages()` 的输出——模型 API 需要的消息格式。和 OpenAI/DeepSeek 的 chat messages 格式一致。

---

## 4. SessionLog 逐行讲解

### 4.1 字段与 append

```ts
export class SessionLog {
  private readonly _events: SessionEvent[] = []
  private nextId = 0

  get events(): readonly SessionEvent[] {
    return this._events
  }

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
```

逐行：
- `_events: SessionEvent[]`：内部事件数组，`private readonly`——外部不能直接改
- `nextId = 0`：下一个事件的 id，每次 append 递增
- `get events(): readonly SessionEvent[]`：只读访问器。`readonly` 修饰符防止外部 push/pop
- `append`：**唯一写入操作**
  - `this.nextId++`：分配 id（后缀 ++，先取值再递增）
  - `Date.now()`：当前时间戳（毫秒）
  - `this._events.push(event)`：追加到末尾，O(1)
  - 返回事件（带分配的 id 和 timestamp）

**关键**：没有 `update`、`delete` 方法——**只能 append**。这是 append-only 的保证。

### 4.2 deriveMessages —— 投影

```ts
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
      // turn/*, step/*, tool/call, assistant/chunk 不投影
    }
  }
  return messages
}
```

逐行：
- 遍历所有事件，`switch` on type
- `user/message` → `{ role: 'user', content }`
- `assistant/message` → `{ role: 'assistant', content, toolCalls }`
- `tool/result` → `{ role: 'tool', content, toolName, toolCallId }`
  - `typeof d.result === 'string' ? d.result : JSON.stringify(d.result)`：结果可能是对象，序列化成字符串（模型 API 要求 content 是 string）
- `turn/*`、`step/*`、`tool/call`、`assistant/chunk`：**不投影**（switch 没有 case，跳过）

**图示：投影过程**

```
事件流：
  id=0  user/message      { content: "1+1=?" }
  id=1  turn/start        { turnId: 0 }
  id=2  step/start        { stepId: 0 }
  id=3  assistant/message { content: "", toolCalls: [{id:'c1', name:'calc', args:{x:1}}] }
  id=4  tool/call         { id:'c1', name:'calc', args:{x:1} }
  id=5  tool/result       { tool:'calc', callId:'c1', result:2 }
  id=6  assistant/message { content: "1+1=2" }
  id=7  step/end          { stepId: 0 }
  id=8  turn/end          { turnId: 0 }

deriveMessages() 投影：
  [
    { role:'user', content:"1+1=?" },                                    ← id=0
    { role:'assistant', content:"", toolCalls:[...] },                   ← id=3
    { role:'tool', content:"2", toolName:'calc', toolCallId:'c1' },      ← id=5
    { role:'assistant', content:"1+1=2" }                                ← id=6
  ]
  （id=1,2,4,7,8 是结构事件，不投影）
```

### 4.3 fork —— 分叉

```ts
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
```

逐行：
- `new SessionLog()`：创建新日志
- `boundaryId` 不传 → 复制全部；传了 → `filter(e => e.id <= boundaryId)` 只复制到该点
- `forked.append(e.type, e.data)`：逐个 append 到新日志

**注意**：新日志的 id 从 0 重新分配（它是独立副本）。原日志不受影响。

**图示：fork**

```
原日志：
  id=0 user/message "你好"
  id=1 assistant/message "你好！"
  id=2 user/message "1+1=?"
  id=3 assistant/message "2"

fork(1)：
  id=0 user/message "你好"      ← 复制原 id=0
  id=1 assistant/message "你好！" ← 复制原 id=1
  （id=2,3 不复制）

在 fork 里 append：
  fork.append('user/message', { content: "2+2=?" })
  → fork id=2 user/message "2+2=?"

原日志不变，fork 独立演化
```

### 4.4 query / get

```ts
query(type: string): readonly SessionEvent[] {
  return this._events.filter((e) => e.type === type)
}

get(id: number): SessionEvent | undefined {
  return this._events.find((e) => e.id === id)
}
```

- `query('tool/call')`：所有工具调用事件
- `get(3)`：id=3 的事件

---

## 5. session 插件

```ts
export const SessionLogKey = serviceKey<SessionLog>('session-log', '会话事件日志（真相源）')

export function createSessionPlugin(): Plugin {
  return definePlugin('core/session', (ctx) => {
    const log = new SessionLog()
    ctx.provide(SessionLogKey, log)
  })
}
```

逐行：
- `SessionLogKey`：类型安全的服务 key，consume 时自动得到 `SessionLog` 类型
- `createSessionPlugin()`：返回一个插件
- `definePlugin('core/session', (ctx) => { ... })`：名为 `core/session` 的插件
- install 时：创建 SessionLog，provide 到 ctx
- 卸载时：SessionLog 随 scope 回滚消失（可逆 effect）

**用法**：

```ts
await host.boot([
  createSessionPlugin(),     // 先装，提供 SessionLog
  definePlugin('my-agent', (ctx) => {
    const log = ctx.consume(SessionLogKey)   // 取用
    log.append('user/message', { content: 'hello' })
    const messages = log.deriveMessages()
  }, ['core/session']),        // 声明依赖
])
```

dsh 的 `core/session` 包就是这个角色：`ctx.sessions`。

---

## 6. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| SessionLog (append-only) | 事件溯源 / `list.append` 只追加 |
| SessionEvent | `@dataclass(frozen=True)` |
| deriveMessages | 从事件流投影出消息列表 |
| fork | `copy = log[:boundary]; new_log = SessionLog(copy)` |
| "Model-visible means logged" | 会计账本：没记账的就不存在 |
| append-only | Git 历史 / 银行交易记录 |

Python 里事件溯源模式：

```python
from dataclasses import dataclass
from typing import Any

@dataclass(frozen=True)
class SessionEvent:
    id: int
    timestamp: float
    type: str
    data: Any

class SessionLog:
    def __init__(self):
        self._events: list[SessionEvent] = []
        self._next_id = 0

    def append(self, type_: str, data: Any) -> SessionEvent:
        event = SessionEvent(self._next_id, time.time(), type_, data)
        self._next_id += 1
        self._events.append(event)
        return event

    def derive_messages(self) -> list[dict]:
        messages = []
        for e in self._events:
            if e.type == 'user/message':
                messages.append({'role': 'user', 'content': e.data['content']})
            elif e.type == 'assistant/message':
                messages.append({'role': 'assistant', 'content': e.data['content']})
            elif e.type == 'tool/result':
                messages.append({'role': 'tool', 'content': str(e.data['result'])})
        return messages

    def fork(self, boundary_id: int | None = None) -> 'SessionLog':
        forked = SessionLog()
        source = [e for e in self._events if boundary_id is None or e.id <= boundary_id]
        for e in source:
            forked.append(e.type, e.data)
        return forked
```

---

## 7. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `user/assistant 消息正确投影` —— deriveMessages 基本功能
- `turn/step 事件不投影为消息` —— 结构事件被过滤
- `fork 后独立演化，不影响原 log` —— 分叉独立性
- `unmount session 插件后 SessionLog 消失` —— 可逆 effect
- `tool/result 的对象结果被 JSON.stringify` —— 序列化

### 调试技巧

**看完整事件流**：`log.events` 返回所有事件，打印它能看到完整历史（含结构事件）。

**看模型消息**：`log.deriveMessages()` 返回投影后的消息，打印它能看到模型收到的上下文。

**验证 fork**：fork 后在 fork 里 append，然后检查原 log 的 `length` 没变。

---

## 8. 常见陷阱与 FAQ

### Q1: 为什么不直接存 messages 数组？

因为 messages 是**投影**，不是**事实**。事件流含更多信息（turn/step 边界、chunk 流式碎片、tool/call 细节），这些在 deriveMessages 里被丢弃，但在 UI/遥测/回放里有用。存 messages 会丢失这些。

### Q2: append 后能改吗？

不能。`SessionEvent` 全部 `readonly`，`_events` 是 `private readonly`。没有 update/delete 方法。**只能 append**。

如果你需要"修改"一条消息，fork 到修改点之前，然后 append 新版本——原日志不变。

### Q3: `assistant/chunk` 为什么要存？

chunk 是流式碎片（如 `"1"` `"+"` `"1"` `"="` `"2"`），用于 UI 实时显示打字效果。deriveMessages 不用它（用 `assistant/message` 的完整内容）。但 chunk 在 log 里保留是为了：

1. **回放保真**：回放事件流时能重现流式效果
2. **调试**：能看到模型实际返回了什么碎片
3. **审计**：完整记录模型行为

### Q4: fork 的新日志 id 从 0 开始，会冲突吗？

不会。fork 产生的是**独立副本**，和原日志没有关系。它的 id 从 0 重新分配。如果你需要保持 id 一致，可以在 fork 里手动设置（mini-dsh 简化了）。

### Q5: `deriveMessages` 每次都遍历全部事件，性能如何？

O(n)，n 是事件数。如果对话很长，每次发请求都遍历一遍有开销。dsh 的真实实现会缓存投影结果（事件不变时复用）。mini-dsh 简化了——教学清晰优先。

### Q6: tool/call 为什么不投影？

因为工具调用是 **assistant 消息的一部分**。模型返回的 assistant 消息自带 `toolCalls` 字段，`deriveMessages` 在投影 `assistant/message` 时把 `toolCalls` 一起带出来。`tool/call` 事件是给 log/审计用的细粒度记录，不单独成为一条消息。

---

## 9. 练习（可选）

1. **多轮 + 工具**：往 log 里 append 一轮含工具调用的完整事件（user→tool/call→tool/result→assistant），验证 deriveMessages 输出正确。

2. **fork 后重走**：log 追加 3 条消息，fork 到第 2 条，在 fork 里追加新消息，验证原 log 不变、fork 有新消息。

3. **自定义投影**：写一个 `deriveUITurns()` 函数，从 log 投影出"UI 可渲染的轮次列表"（每轮含 user + assistant + 工具调用）。体会"同一份 log 多种投影"。

4. **遥测投影**：写一个 `deriveTelemetry()` 函数，利用 `turn/start` 和 `turn/end` 的 timestamp 计算每轮耗时。

5. **思考**：为什么 `assistant/chunk` 不投影到 deriveMessages？
   > 答：chunk 是流式碎片，用于 UI 实时渲染；模型需要的是完整消息，所以投影用 `assistant/message`。chunk 在 log 里保留是为了回放/UI 保真。

---

## 10. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 真相源 | SessionLog (append-only) | "session log is the source" |
| Model-visible means logged | deriveMessages 从 log 投影 | 运行时不变量 |
| 事件溯源 | append 事件，按需投影 | dsh 的 SessionEvent 流 |
| 多种投影 | deriveMessages / query / 自定义 | messages / UI / telemetry |
| fork | log.fork(boundary) | ctx.sessions.fork |
| 会话插件 | createSessionPlugin → ctx.sessions | dsh core/session 包 |

---

## 9.5 补充：事件溯源深入

### 事件溯源 vs 状态存储

传统方式存"当前状态"，事件溯源存"导致状态的事件"：

```
状态存储（传统）：
  当前对话 = [user: "hi", assistant: "你好！", user: "算 1+1", assistant: "2"]
  问题：修改历史？不知道之前发生了什么。工具调用细节丢了。

事件溯源（mini-dsh）：
  事件流 = [
    { id: 0, type: 'turn/start' },
    { id: 1, type: 'user/message', data: { content: 'hi' } },
    { id: 2, type: 'step/start' },
    { id: 3, type: 'assistant/message', data: { content: '你好！' } },
    { id: 4, type: 'turn/end' },
    { id: 5, type: 'turn/start' },
    { id: 6, type: 'user/message', data: { content: '算 1+1' } },
    { id: 7, type: 'step/start' },
    { id: 8, type: 'tool/call', data: { name: 'calc', args: { expr: '1+1' } } },
    { id: 9, type: 'tool/result', data: { content: '2' } },
    { id: 10, type: 'assistant/message', data: { content: '2' } },
    { id: 11, type: 'turn/end' },
  ]
  
  当前对话 = deriveMessages(事件流)  // 从事件投影
```

事件流保留了**完整历史**——包括 turn/step 边界、工具调用细节、时序关系。`deriveMessages` 是一个投影函数，从事件流计算出模型需要的消息数组。

### 为什么不直接存消息数组？

```
消息数组：
  [{ role: 'user', content: '算 1+1' },
   { role: 'assistant', content: '', toolCalls: [{ name: 'calc', ... }] },
   { role: 'tool', content: '2' },
   { role: 'assistant', content: '2' }]

问题：
  - 丢了 turn/step 边界（不知道哪条消息属于哪个 step）
  - 丢了时序（不知道工具调用和结果之间的因果关系）
  - 修改历史会破坏不变量（"model-visible means logged"）
  - 无法 fork（要复制整个数组）
```

事件流解决了这些问题——每个事件有 id、type、data，时序由 id 保证，fork 只记 boundary 不复制数据。

### deriveMessages 的投影规则

```ts
function deriveMessages(events: SessionEvent[]): ModelMessage[] {
  const messages: ModelMessage[] = []
  for (const e of events) {
    switch (e.type) {
      case 'user/message':
        messages.push({ role: 'user', content: e.data.content })
        break
      case 'assistant/message':
        messages.push({ role: 'assistant', content: e.data.content, toolCalls: e.data.toolCalls })
        break
      case 'tool/result':
        messages.push({ role: 'tool', toolCallId: e.data.toolCallId, content: e.data.content })
        break
      // turn/start, turn/end, step/start, step/end, tool/call 不直接投影成消息
      // 但它们记录了时序和因果关系
    }
  }
  return messages
}
```

- `user/message` → `{ role: 'user', content }`
- `assistant/message` → `{ role: 'assistant', content, toolCalls }`
- `tool/result` → `{ role: 'tool', toolCallId, content }`
- `turn/start`、`step/start` 等不直接投影——它们是"元事件"，记录结构但不出现在消息数组里

### fork 的使用场景

```
主 session：
  [0] turn/start
  [1] user/message "算 1+1"
  [2] step/start
  [3] tool/call calc
  [4] tool/result 2
  [5] assistant/message "2"
  [6] turn/end

fork(boundary=6)：
  子 session 继承 [0-5]，从 [6] 开始独立
  子C可以继续对话，不影响主 session

  主 session：[0-6] + [7] user/message-2 "算 2+3" ...
  子 session：[0-5] + [6'] user-2 "翻译上一句" ...
```

fork 用于"分叉探索"——比如用户想从某个点重试不同的问题，不污染原始对话。

### Q6: SessionLog 有容量限制吗？

mini-dsh 没有——事件无限增长。真实 dsh 有 `maxEvents` 配置，超过时自动 fork 归档。教学项目简化了。

### Q7: 事件的 id 是连续的吗？

是的——`this.nextId++` 保证连续递增。这让 fork 的 boundary 可以用数字索引而非时间戳。如果未来要支持分布式，可以用 UUID + Lamport 时钟。

### Q8: deriveMessages 每次都从头遍历，性能怎样？

O(n) 遍历，n 是事件数。对于教学项目够用。真实 dsh 有缓存——只在新事件时增量更新 messages。但缓存要处理 fork（fork 后缓存失效），增加了复杂度。mini-dsh 简化为每次从头算——简单正确。

### Q9: 能从 SessionLog 恢复中断的对话吗？

能——因为事件流是完整的。中断后重启，读事件流，`deriveMessages` 得到当前消息，继续 `agentLoop.run()`。这是事件溯源的另一个好处——天然支持恢复。mini-dsh 没实现持久化（事件在内存），但架构上已经支持。

### Q10: SessionLog 和数据库 WAL 有什么关系？

WAL（Write-Ahead Log）是数据库的技术——先写日志再改数据。SessionLog 是 WAL 的 agent 版——先 append 事件再投影消息。两者都是"日志是真相源"的事件溯源模式。

### Q11: 事件能删除或修改吗？

不能——append-only 是核心约束。要"修改"历史，fork 后在新 session 里追加修正事件。这保证了"model-visible means logged"——一旦模型看到的东西就永远在 log 里。

### Q12: SessionLog 占多少内存？

每个事件是一个对象（`{ id, type, data }`），约 100-200 字节。1000 个事件约 200KB——对教学项目微不足道。真实 dsh 有 `maxEvents` 配置，超过时归档。

### Q13: fork 后的子 session 和主 session 共享事件吗？

mini-dsh 的 fork 是浅复制——子 session 继承主 session 的事件快照，之后独立 append。不共享引用——修改一方不影响另一方。真实 dsh 用 COW（Copy-On-Write）共享前缀，更省内存。

---

## 10.5 事件溯源深入

### SessionLog 的三个视角

```
视角 1：事件流（append-only log）
  [event1, event2, event3, ...]
  → 这是"真相源"——所有其他视角从这里投影

视角 2：消息历史（deriveMessages）
  从事件流投影出 [{role: 'user', content: ...}, {role: 'assistant', ...}, ...]
  → 这是"模型看到的"

视角 3：当前状态（deriveMessages 的结果）
  消息历史的最后一条 = 当前对话状态
  → 这是"调用方拿到的"
```

一个 log，三个视角——事件流是基础，消息历史是投影，当前状态是投影的末尾。

### 为什么 append-only？

```
可变 log（允许修改/删除）：
  - 可以"撤回"消息 → 但模型可能已经看到了 → 不一致
  - 可以"修改"历史 → 但 fork/回放会得到不同结果 → 不可重现
  - 并发安全难保证 → 多个 fork 可能同时改

append-only log：
  - 不能撤回 → 一旦模型看到，永远在 log 里 → 一致性
  - 不能修改 → fork/回放结果确定 → 可重现
  - 并发安全 → 只 append，不修改 → 无锁
```

append-only 是事件溯源的核心约束——它牺牲了"修改历史"的能力，换来了"一致性、可重现、并发安全"。

### fork 的语义

```
主 session: [e1, e2, e3]
                    ↓ fork
子 session A: [e1, e2, e3] → append e4a → [e1, e2, e3, e4a]
子 session B: [e1, e2, e3] → append e4b → [e1, e2, e3, e4b]

主 session 继续: [e1, e2, e3] → append e4 → [e1, e2, e3, e4]
```

fork 是"分叉"——从某个时间点复制事件快照，之后各自独立 append。三条 session 共享前缀 `[e1, e2, e3]`，之后各自不同。这是 Git 分支的 agent 版——`fork` ≈ `git branch`。

### deriveMessages 的投影规则

```
session/user        → { role: 'user', content: data.content }
session/assistant   → { role: 'assistant', content: data.content, tool_calls: ... }
session/tool_result → { role: 'tool', tool_call_id: ..., content: data.content }
agent/*             → 跳过（agent 事件不进模型可见消息）
```

只有 `session/*` 事件投影成消息——`agent/*` 事件是内部扩展事件，模型不该看到。这是"Model-visible means logged"的精确含义：**log 里有所有事件，但只有 session 事件投影成模型可见消息**。

### SessionLog 的内存布局

```
SessionLog:
  events: SessionEvent[]          ← append-only 数组
  sessionId: string               ← session 标识
  parentEvents?: SessionEvent[]   ← fork 时的父事件快照

append(event):
  events.push(event)              ← 只追加，不修改

fork():
  return new SessionLog(
    sessionId: newId,
    parentEvents: [...events]     ← 浅复制快照
  )
```

`events` 是核心——一个数组，只 append 不修改。`fork` 复制快照——子 session 独立 append，不影响父。这个简单的数据结构实现了事件溯源、fork、回放三大能力。

---

## 11. 下一章预告

**第 5 章：Capability Seam**——dsh 的"可替换能力"抽象。每个 seam 有三角色：**Service Definition**（声明接口）、**Service Provider**（实现）、**Consumer**（使用）。换一个 provider 改变整个产品——比如把文件系统指向远程沙箱，Bash/PTY/LSP 都跟着走。实现 `defineSeam` / `provideSeam` / `useSeam`。
