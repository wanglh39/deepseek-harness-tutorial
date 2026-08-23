# 第 4 章：Session Log（真相源）

> **目标**：实现 dsh 的"真相源"——append-only 会话事件日志。理解为什么"Model-visible means logged"，以及 `deriveMessages()` 如何从事件流投影出模型可见的消息历史。fork/resume/回放都从这条流派生。
>
> 产出：`session-log.ts`（SessionLog + deriveMessages + fork），`session.ts`（会话插件），新增 18 个测试。

---

## 1. dsh 的核心信条

> *"The session log is the source of the context the model sees. deriveMessages() projects model history from it. Fork, resume, transcripts, telemetry, and persistence all derive from this stream."*
>
> ***"Model-visible means logged."*** *Anything that reaches a model request must be reconstructable from the log, and a runtime invariant asserts it.*

翻译：**模型能看到的一切都必须从 log 可重建**。这不是建议，是运行时不变量——dsh 会 assert 它。

为什么这么严格？因为 log 是**唯一真相源**。如果模型看到了 log 里没有的东西，那 fork/resume/回放就会丢失那个东西，行为不可复现。

---

## 2. SessionLog 设计

### 2.1 Append-only

```ts
class SessionLog {
  append(type: string, data: unknown): SessionEvent   // 唯一写入操作
  get events(): readonly SessionEvent[]                 // 只读
}
```

**只能 append，不能修改/删除**。这保证 log 是"事实"——一旦发生就不可篡改。

类比：会计账本（只追加条目）、Git 历史（不可变 commit）、事件溯源（event sourcing）。

### 2.2 事件类型

dsh 的 session 事件：

| 事件 | 含义 | deriveMessages 投影? |
|---|---|---|
| `turn/start` `turn/end` | 一轮对话边界 | ✗（结构事件） |
| `step/start` `step/end` | 一次模型请求边界 | ✗ |
| `user/message` | 用户输入 | ✓ → `{ role: 'user' }` |
| `assistant/message` | 助手完整回复 | ✓ → `{ role: 'assistant' }` |
| `assistant/chunk` | 流式 chunk | ✗（用于 UI 流式，投影用 assistant/message） |
| `tool/call` | 工具调用 | ✗（是 assistant 消息的一部分） |
| `tool/result` | 工具结果 | ✓ → `{ role: 'tool' }` |

### 2.3 deriveMessages —— 投影

```ts
log.append('user/message', { content: '1+1=?' })
log.append('assistant/message', { content: '2' })

log.deriveMessages()
// → [{ role: 'user', content: '1+1=?' },
//    { role: 'assistant', content: '2' }]
```

`deriveMessages` 遍历 log，把事件**投影**成模型 API 需要的 messages 数组。每次发 LLM 请求前调它，得到完整上下文。

**投影 vs 存储**：log 存的是事件（含 turn/step 结构），模型看的是消息（投影后）。同一份 log 可以有多种投影（模型消息、UI 渲染、telemetry……）。

### 2.4 fork —— 分叉

```ts
const log2 = log.fork(boundaryId)
```

从某个事件 id 处复制一份，产生新 log 独立演化。用途：用户想修改之前的某条消息后重新走，原日志不变。

dsh 原文：`ctx.sessions.fork(source, boundary?, childSessionId?)`。

---

## 3. session 插件

```ts
await host.boot([
  createSessionPlugin(),     // provide SessionLog 到 ctx
  definePlugin('my-agent', (ctx) => {
    const log = ctx.consume(SessionLogKey)
    log.append('user/message', { content: 'hello' })
  }, ['core/session']),
])
```

`createSessionPlugin()` install 时 provide 一个 `SessionLog`。其他插件通过 `SessionLogKey` consume 取用。卸载时 SessionLog 随 scope 回滚消失（可逆 effect）。

dsh 的 `core/session` 包就是这个角色：`ctx.sessions`。

---

## 4. 代码导读

### `session-log.ts`

**append**：分配递增 id + timestamp，push 到数组。O(1)。

**deriveMessages**：遍历 events，switch on type，把 user/assistant/tool-result 投影成 ModelMessage。turn/step/tool-call 跳过。

**fork**：filter 到 boundaryId，复制到新 SessionLog。新 log 的 id 从 0 重新分配（它是独立副本）。

### `session.ts`

```ts
export const SessionLogKey = serviceKey<SessionLog>('session-log')

export function createSessionPlugin(): Plugin {
  return definePlugin('core/session', (ctx) => {
    ctx.provide(SessionLogKey, new SessionLog())
  })
}
```

极简——只 provide 一个 SessionLog。往 log 里 append 由 agent loop（第 6 章）做。

---

## 5. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| SessionLog (append-only) | 事件溯源 / `list.append` 只追加 |
| SessionEvent | `@dataclass(frozen=True)` |
| deriveMessages | 从事件流投影出消息列表 |
| fork | `copy = log[:boundary]; new_log = SessionLog(copy)` |
| "Model-visible means logged" | 会计账本：没记账的就不存在 |

Python 里事件溯源模式：

```python
class SessionLog:
    def __init__(self):
        self._events: list[SessionEvent] = []

    def append(self, type_: str, data: Any) -> SessionEvent:
        event = SessionEvent(id=len(self._events), type=type_, data=data)
        self._events.append(event)
        return event

    def derive_messages(self) -> list[ModelMessage]:
        return [project(e) for e in self._events if e.type in ('user/message', 'assistant/message', 'tool/result')]
```

---

## 6. 运行

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `user/assistant 消息正确投影` —— deriveMessages 基本功能
- `turn/step 事件不投影为消息` —— 结构事件被过滤
- `fork 后独立演化，不影响原 log` —— 分叉独立性
- `unmount session 插件后 SessionLog 消失` —— 可逆 effect

---

## 7. 练习（可选）

1. **多轮 + 工具**：往 log 里 append 一轮含工具调用的完整事件（user→tool/call→tool/result→assistant），验证 deriveMessages 输出正确。
2. **fork 后重走**：log 追加 3 条消息，fork 到第 2 条，在 fork 里追加新消息，验证原 log 不变、fork 有新消息。
3. **自定义投影**：写一个 `deriveUITurns()` 函数，从 log 投影出"UI 可渲染的轮次列表"（每轮含 user + assistant + 工具调用）。体会"同一份 log 多种投影"。
4. **思考**：为什么 `assistant/chunk` 不投影到 deriveMessages？（答：chunk 是流式碎片，用于 UI 实时渲染；模型需要的是完整消息，所以投影用 `assistant/message`。chunk 在 log 里保留是为了回放/UI 保真。）

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 真相源 | SessionLog (append-only) | "session log is the source" |
| Model-visible means logged | deriveMessages 从 log 投影 | 运行时不变量 |
| 事件溯源 | append 事件，按需投影 | dsh 的 SessionEvent 流 |
| fork | log.fork(boundary) | ctx.sessions.fork |
| 会话插件 | createSessionPlugin → ctx.sessions | dsh core/session 包 |

---

## 9. 下一章预告

**第 5 章：Capability Seam**——dsh 的"可替换能力"抽象。每个 seam 有三角色：**Service Definition**（声明接口）、**Service Provider**（实现）、**Consumer**（使用）。换一个 provider 改变整个产品——比如把文件系统指向远程沙箱，Bash/PTY/LSP 都跟着走。实现 `defineSeam` / `provideSeam` / `useSeam`。