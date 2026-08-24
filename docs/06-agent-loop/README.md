# 第 6 章：Agent Loop（Turn/Step 对话流）

> **目标**：把前 5 章攒的能力组装成 mini-dsh 的心脏——Agent Loop。一轮对话（**turn**）= 多个 **step**，每个 step = 一次模型请求 + 可能的工具调用 + 工具执行 + 结果回填。Session Log 记录全过程，事件总线驱动扩展，LLM seam 提供模型后端。
>
> 产出：`llm-seam.ts`（LLM 后端 seam + mock provider），`tool-registry.ts`（工具注册表），`agent-loop.ts`（AgentLoop + 插件），新增 12 个测试。

---

## 1. 设计动机：为什么是 Turn/Step 两层

### 1.1 朴素方案：单层循环

最简单的 agent 循环：

```python
while True:
    response = llm.chat(messages)
    if response.tool_calls:
        for call in response.tool_calls:
            result = execute_tool(call)
            messages.append(result)
    else:
        return response.content   # 最终回复
```

这能用，但有问题：

1. **没有结构**：所有事件混在一起，没法区分"这是第几轮"、"这一轮调了几次工具"
2. **不可观测**：外部想监听"一轮开始了"、"一个工具调完了"——没有事件可监听
3. **不可回放**：出了问题想重放，不知道边界在哪
4. **不可 fork**：想回到第 2 步重新走——没有边界标记

### 1.2 dsh 的方案：Turn/Step 两层

```
turn（用户视角的一轮）
├── step 1（模型视角的一次请求）
│   └── 可能调工具 → 继续 step 2
├── step 2
│   └── 模型给出最终回复 → turn 结束
```

- **turn**：用户发一条消息 → 助手给出完整回应（可能中间调多次工具）
- **step**：一次模型请求。模型要么调工具（继续下一个 step），要么给出最终回复（turn 结束）

**为什么分层**：turn 是"用户视角的一轮"，step 是"模型视角的一次请求"。一个 turn 可能含多个 step。日志、telemetry、UI 都按 step 粒度更新，但用户只看到 turn 粒度。

### 1.3 心智模型：ReAct 循环

如果你熟悉 ReAct（Reasoning + Acting）agent：

```
Thought: 用户问 1+1，我需要用计算器
Action: calc(1+1)        ← step 1
Observation: 2
Thought: 现在可以回答了
Action: 回答 "1+1=2"     ← step 2
```

dsh 的 turn/step 就是 ReAct 的插件化、事件化版本：
- step = Thought + Action
- tool/result = Observation
- 模型不再调工具 = 最终回复

---

## 2. 组装前 5 章的能力

第 6 章不引入新架构，而是**把前 5 章的积木拼起来**：

| 能力 | 来自 | 在 agent loop 里的用途 |
|---|---|---|
| PluginHost | 第 1 章 | boot session + tools + llm + agent-loop 四个插件 |
| 可逆 effect | 第 2 章 | 工具注册随插件卸载自动移除 |
| EventBus | 第 3 章 | 发射 turn/step/tool 事件，扩展插件监听 |
| SessionLog | 第 4 章 | 记录全过程，deriveMessages 投影出模型上下文 |
| Seam | 第 5 章 | LLM 后端是 seam，可替换（mock → 真实 DeepSeek） |

这就是渐进式构建的回报——到第 6 章，每个零件都已就绪，agent loop 只是把它们**编排**起来。

---

## 3. 三个新组件

### 3.1 LLM Seam（`llm-seam.ts`）

```ts
interface Llm {
  chat(messages: readonly ModelMessage[], tools?: readonly ToolSpec[]): Promise<LlmResponse>
}
const LlmSeam = defineSeam<Llm>('llm', 'LLM 后端')
```

第 6 章用 mock provider（按预设序列返回响应，用于测试）。**第 8 章会写真实 DeepSeek API provider**——届时不用改 agent loop 一行代码，换 provider 即可。这就是第 5 章埋下的伏笔。

```ts
// mock：提前知道模型该说什么
const mock = createMockLlm([
  { content: '', toolCalls: [{ id: 'c1', name: 'calc', args: { expr: '1+1' } }] },
  { content: '1+1=2' },  // 工具执行后第二次调模型
])
```

### 3.2 Tool Registry（`tool-registry.ts`）

```ts
interface Tool {
  name: string
  description: string
  handler: (args: unknown) => Promise<unknown>
}

class ToolRegistry {
  register(tool: Tool): () => void   // 返回注销函数
  get(name: string): Tool | undefined
  specs(): ToolSpec[]                // 传给 LLM 的工具规格
}
```

极简版——只管注册/查找/列出。**第 7 章会扩展**：JSON Schema 参数验证、工具权限、并行调用限制等。

### 3.3 Agent Loop（`agent-loop.ts`）

```ts
class AgentLoop {
  constructor(ctx: Context, maxSteps: number = 20)
  async turn(userMessage: string): Promise<string>  // 返回助手最终回复
}
```

---

## 4. turn() 逐行讲解

这是 mini-dsh 的心脏，完整逐行讲解：

```ts
async turn(userMessage: string): Promise<string> {
  const log = this.ctx.consume(SessionLogKey)           // 取 SessionLog
  const toolRegistry = this.ctx.consume(ToolRegistryKey) // 取工具表
  const llm = this.ctx.useSeam(LlmSeam)                  // 取 LLM 后端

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
      // 模型要调工具
      log.append('assistant/message', { content: response.content, toolCalls })

      for (const call of toolCalls) {
        log.append('tool/call', { id: call.id, name: call.name, args: call.args })
        await this.ctx.emit('tool/call', { ... })

        const { formatted } = await toolRegistry.executeCall(call)

        log.append('tool/result', { tool: call.name, callId: call.id, result: formatted })
        await this.ctx.emit('tool/result', { ... })
      }

      log.append('step/end', { step })
      await this.ctx.emit('step/end', { step })
      // 继续下一个 step
    } else {
      // 模型没调工具：最终回复，turn 结束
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
```

**关键点逐条**：

1. **`log.deriveMessages()`**：每次 step 都从 log 重新投影——工具结果已经 append 到 log，下次投影自动带上。**agent loop 不自己维护消息数组，全从 log 派生**。这就是"log 是真相源"的力量。

2. **`toolRegistry.executeCall(call)`**：通过统一入口执行工具（第 7 章会在这里加 schema 验证 + 权限检查）。agent loop 不直接调 `tool.handler`，而是走 `executeCall`——这让工具管道的增强对 agent loop 透明。

3. **`maxSteps` 防死循环**：模型一直调工具不停时强制终止（默认 20）。

4. **全程 emit 事件**：扩展插件可以监听 `turn/start`、`step/start`、`tool/call` 等做日志、telemetry、UI 更新。

5. **`user/message`、`assistant/message`、`tool/call`、`tool/result` 只 append 到 log，不单独 emit**——它们是"事实记录"。而 `turn/*`、`step/*` 既 append 又 emit——它们既是结构标记，又是扩展点。

---

## 5. 事件流详解

一个含工具调用的 turn，完整事件流：

| 序号 | log 事件 | emit 事件 | 说明 |
|---|---|---|---|
| 1 | `turn/start` | `turn/start` | turn 开始 |
| 2 | `user/message` | — | 用户输入记入 log |
| 3 | `step/start` | `step/start` | 第 1 个 step |
| 4 | `assistant/message`（带 toolCalls） | — | 模型要求调工具 |
| 5 | `tool/call` | `tool/call` | 记录工具调用 |
| 6 | `tool/result` | `tool/result` | 执行工具，结果回填 |
| 7 | `step/end` | `step/end` | 第 1 个 step 结束 |
| 8 | `step/start` | `step/start` | 第 2 个 step（工具结果已回填） |
| 9 | `assistant/message`（无 toolCalls） | — | 模型给出最终回复 |
| 10 | `step/end` | `step/end` | 第 2 个 step 结束 |
| 11 | `turn/end` | `turn/end` | turn 结束 |

**图示：step 循环过程**

```
turn('1+1=?')
  │
  ├─ log: turn/start, user/message "1+1=?"
  │
  ├─ step 0:
  │    ├─ messages = log.deriveMessages() = [{role:user, "1+1=?"}]
  │    ├─ response = llm.chat(messages, tools)
  │    │    → { content:"", toolCalls:[{id:'c1', name:'calc', args:{expr:'1+1'}}] }
  │    ├─ 有 toolCalls → log: assistant/message(带 toolCalls), tool/call
  │    ├─ executeCall(calc, {expr:'1+1'}) → 2
  │    ├─ log: tool/result {result:2}
  │    └─ log: step/end → 继续下一个 step
  │
  ├─ step 1:
  │    ├─ messages = log.deriveMessages()
  │    │    = [{user,"1+1=?"}, {assistant,"",toolCalls}, {tool,"2"}]  ← 工具结果已带上
  │    ├─ response = llm.chat(messages, tools)
  │    │    → { content:"1+1=2" }  ← 无 toolCalls
  │    ├─ 无 toolCalls → log: assistant/message "1+1=2" → break
  │    └─ log: step/end
  │
  └─ log: turn/end → return "1+1=2"
```

---

## 6. 完整 boot 示例

```ts
const host = new PluginHost()
await host.boot([
  createSessionPlugin(),          // SessionLog（第 4 章）
  createToolRegistryPlugin(),     // ToolRegistry（本章）
  createLlmPlugin(mock),          // LLM seam provider（本章）
  createAgentLoopPlugin(),        // AgentLoop（本章）
])

// 注册一个工具
await host.mount(definePlugin('tool:calc', (ctx) => {
  const registry = ctx.consume(ToolRegistryKey)
  registerTool(ctx, registry, {
    name: 'calc',
    description: '计算器',
    handler: async (args) => eval((args as { expr: string }).expr),
  })
}, ['core/tools']))

// 跑一轮对话
const loop = host.ctx.consume(AgentLoopKey)
const reply = await loop.turn('1+1=?')
console.log(reply)  // "2"
```

---

## 7. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| turn / step | 外层循环 / 内层循环（ReAct agent） |
| AgentLoop | `class Agent: async def turn(self, msg): ...` |
| LlmSeam | 依赖注入的 LLM 后端 token |
| ToolRegistry | `dict[str, Tool]` + register/get |
| maxSteps | `for _ in range(max_steps): ...` 防死循环 |
| log 是真相源 | 每次循环从 log 重新派生 messages |

Python 里类似的 ReAct agent：

```python
class Agent:
    def __init__(self, llm, tools, log, max_steps=20):
        self.llm = llm
        self.tools = tools
        self.log = log
        self.max_steps = max_steps

    async def turn(self, user_msg: str) -> str:
        self.log.append('turn/start', {})
        self.log.append('user/message', {'content': user_msg})

        for step in range(self.max_steps):
            self.log.append('step/start', {})
            messages = self.log.derive_messages()
            resp = await self.llm.chat(messages, self.tools.specs())

            if resp.tool_calls:
                self.log.append('assistant/message', {'content': resp.content, 'tool_calls': resp.tool_calls})
                for call in resp.tool_calls:
                    result = await self.tools[call.name].handler(call.args)
                    self.log.append('tool/result', {'tool': call.name, 'call_id': call.id, 'result': result})
                self.log.append('step/end', {})
            else:
                self.log.append('assistant/message', {'content': resp.content})
                self.log.append('step/end', {})
                break

        self.log.append('turn/end', {})
        return resp.content
```

结构几乎一样——dsh 的 agent loop 就是这个 ReAct 循环的插件化、事件化、可逆化版本。

---

## 8. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `无工具：user → assistant 一步完成` —— 基本对话
- `单工具：user → assistant(call) → tool/result → assistant` —— 工具调用完整流程
- `工具结果正确回填到 log 并被下次 deriveMessages 看到` —— log 是真相源
- `多工具链：连续调两个不同工具` —— 多 step 链式
- `达到 maxSteps 强制停止` —— 防死循环
- `换 LLM provider 后行为跟着变` —— **seam 可替换**

### 调试技巧

**看完整事件流**：turn 后打印 `log.events`，能看到所有事件（含 turn/step 边界）。

**监听事件**：`ctx.on('tool/call', (p) => console.log('调工具:', p.name))` 实时观察工具调用。

---

## 9. 常见陷阱与 FAQ

### Q1: 为什么每次都从 log 重新 deriveMessages，不维护一个 messages 数组？

log 是唯一真相源。如果自己维护 messages，就有两个数据源要同步——fork/resume 时会不一致。从 log 派生则永远一致。代价是每次遍历 log（O(n)），但 dsh 会缓存投影结果。

### Q2: maxSteps 到了会怎样？

循环结束，返回 `lastAssistantContent`（最后一个 assistant/message 的内容）。如果模型一直在调工具没给最终回复，`lastAssistantContent` 可能是空字符串。你可以检查返回值是否为空来判断是否超限。

### Q3: 一个 step 内多个工具调用是并行还是串行？

mini-dsh 是**串行**（for 循环依次 await）。dsh 的真实实现支持并行（Promise.all）。mini-dsh 简化了——串行更可预测、可调试。

### Q4: 模型调了不存在的工具会怎样？

`toolRegistry.executeCall(call)` 会抛错（工具未注册）。错误冒泡出 turn——turn 失败。dsh 的真实实现会优雅处理（返回错误消息给模型，让模型自己纠正）。

### Q5: 为什么 user/message 不 emit 事件？

因为 user/message 是**输入**，不是"进行中的工作"。emit 事件用于"扩展插件观察/干预进行中的工作"——turn/step/tool 是工作节点，user/message 是触发源。如果你需要监听用户输入，可以监听 `turn/start`（它带 content）。

---

## 10. 练习（可选）

1. **监听事件做 telemetry**：写一个插件，`ctx.on('tool/call', ...)` 记录每次工具调用的耗时，`ctx.on('turn/end', ...)` 打印本轮总耗时。

2. **多轮对话**：连续调 `loop.turn()` 三次，验证 log 累积了三轮的完整事件流。

3. **思考**：为什么 agent loop 每次都从 log 重新 deriveMessages，而不是维护一个 messages 数组往里 push？
   > 答：log 是唯一真相源。如果自己维护 messages，就有两个数据源要同步，fork/resume 时会不一致。从 log 派生则永远一致——单一真相源原则。

---

## 11. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| Turn/Step 对话流 | AgentLoop.turn() 内循环 step | dsh 的 turn/step 状态机 |
| Log 是真相源 | 每次 step 从 log.deriveMessages() | "deriveMessages projects from log" |
| 事件驱动扩展 | emit turn/step/tool 事件 | dsh 的事件总线 |
| Seam 可替换 | LlmSeam 换 provider 行为全变 | "one swap changes everything" |
| 万物皆插件 | session/tools/llm/agent-loop 都是插件 | dsh 的核心信条 |

---

## 10.5 补充：Agent Loop 深入

### Turn 和 Step 的关系

```
Turn（一轮对话）：
  用户发一条消息 → 可能多个 Step → 返回最终回复

Step（单步）：
  一次 LLM 请求 → 可能触发工具调用 → 可能继续下一个 Step

  Step 1: LLM → "调用 calc" → 执行 calc → 结果写入 log
  Step 2: LLM → "调用 readFile" → 执行 readFile → 结果写入 log
  Step 3: LLM → "最终回复" → 无工具调用 → Turn 结束
```

为什么一个 Turn 要多个 Step？因为模型可能连续调多个工具——每调一个工具，结果要写回 log，再让模型看新 log 决定下一步。

### Step 循环的终止条件

```ts
while (true) {
  const response = await llm.chat(messages, tools)
  // ...
  if (response.toolCalls === undefined || response.toolCalls.length === 0) {
    break  // 无工具调用 → Turn 结束
  }
  if (step >= maxSteps) {
    break  // 超过最大 step 数 → 强制结束
  }
}
```

两个终止条件：
1. **模型不调工具**——模型给出最终回复，Turn 自然结束
2. **超过 maxSteps**——防止无限循环（模型一直调工具不停）

### maxSteps 的作用

```
maxSteps = 20（默认）

如果模型一直调工具：
  Step 1: 调 calc
  Step 2: 调 readFile
  ...
  Step 20: 调 writeFile
  → 超过 maxSteps，强制结束
  → 返回最后的 assistant 消息（可能不完整）
```

maxSteps 是安全阀——防止模型陷入"工具调用死循环"。默认 20 对大多数场景够用。

### deriveMessages 的角色

每个 Step 开始时，从 SessionLog 投影出消息数组：

```
SessionLog 事件流：
  [0] turn/start
  [1] user/message "算 1+1"
  [2] step/start
  [3] assistant/message "" + toolCalls: [calc]
  [4] tool/result "2"
  [5] step/end
  [6] step/start
  [7] assistant/message "1+1=2"
  [8] step/end
  [9] turn/end

Step 1 的 messages = deriveMessages([0-1]) = [{ role: 'user', content: '算 1+1' }]
Step 2 的 messages = deriveMessages([0-4]) = [{ user: '算 1+1' }, { assistant: '', toolCalls: [calc] }, { tool: '2' }]
```

每个 Step 看到的 messages 越来越长——因为前一个 Step 的工具结果已经 append 到 log 了。

### 事件序列

一个完整的 Turn 产生这些事件：

```
turn/start       ← Turn 开始
  user/message   ← 用户消息写入 log
  step/start     ← Step 1 开始
    assistant/message  ← 模型回复（含 toolCalls）
    tool/call     ← 工具被调用
    tool/result   ← 工具返回
  step/end       ← Step 1 结束
  step/start     ← Step 2 开始
    assistant/message  ← 模型最终回复
  step/end       ← Step 2 结束
turn/end         ← Turn 结束
```

这些事件通过 `ctx.emit` 广播——监听器可以用来做日志、telemetry、UI 更新等。

### AgentLoop 和 LlmSeam 的关系

```
AgentLoop 不直接调 DeepSeek API：
  llm.chat(messages, tools)
    ↓
  LlmSeam 路由到当前 provider
    ↓
  provider 可能是 MockLlm / DeepSeekLlm / OpenAiLlm
```

AgentLoop 只依赖 `Llm` 接口——不知道背后是谁。换 provider（第 8 章）就是换 seam 的 provider，AgentLoop 代码不改。

### Q5: 模型一次返回多个工具调用会怎样？

```ts
// 模型返回
{ content: '', toolCalls: [{ name: 'calc', args: { expr: '1+1' } }, { name: 'echo', args: { msg: 'hi' } }] }
```

mini-dsh 顺序执行所有工具调用——逐个 `executeCall`，结果都写入 log。下一个 Step 模型看到所有工具结果。真实 dsh 支持并行执行（Promise.all），mini-dsh 简化为顺序。

### Q6: 如果 LLM 请求失败（如网络错误）会怎样？

`llm.chat()` 抛错 → 错误冒泡出 `turn()` → 调用者收到错误。mini-dsh 不在 turn 内部 catch——让调用者决定怎么处理（重试、显示错误等）。

### Q7: turn 能被中断吗？

mini-dsh 不能——`turn()` 是一个 await，一旦开始就跑到结束或抛错。真实 dsh 支持 `AbortSignal` 中断 turn——传入 signal，调 `abort()` 时 turn 停止。

### Q8: SessionLog 和 AgentLoop 是什么关系？

```
AgentLoop 依赖 SessionLog：
  - turn 开始时 append user message
  - 每个 step 从 log.deriveMessages() 取消息
  - 模型回复 append 到 log
  - 工具结果 append 到 log
```

AgentLoop 是 SessionLog 的**消费者**和**生产者**——读 log 投影消息，写 log 记录事件。这是"log 是真相源"的体现——所有状态都从 log 派生。

### Q9: AgentLoop 的状态机是怎样的？

```
Turn 状态机：
  idle → running → (step loop) → done/error

  idle ──turn(msg)──→ running
  running ──step 1──→ running（有 toolCalls）
  running ──step 2──→ running（有 toolCalls）
  ...
  running ──step N──→ done（无 toolCalls 或超 maxSteps）
  running ──error──→ error（LLM 或工具抛错）
```

### Q10: 为什么不在每个 step 之间加 sleep？

mini-dsh 的 step 循环是紧凑的——Step 1 结束立即开始 Step 2。DeepSeek API 的 429 重试（第 8 章）已经处理了限流。

### Q11: turn 的返回值是什么？

返回最终 assistant 消息的 `content` 字符串。如果最后一个 step 没有 assistant 消息（如 maxSteps 超限），返回空字符串。

### Q12: 能在 turn 过程中插入额外消息吗？

不能——`turn()` 是原子操作。要插入消息，等 turn 结束再调 `turn()`。真实 dsh 支持流式输入，mini-dsh 简化了。

### Q13: AgentLoop 和 ToolRegistry 的关系？

AgentLoop 是 ToolRegistry 的消费者——每个 step 从 `registry.specs()` 取工具列表给 LLM，用 `registry.executeCall()` 执行工具调用。工具可动态增删，AgentLoop 自动适应。

### Q14: 多个 turn 之间状态怎么传递？

通过 SessionLog——turn 1 的所有事件都在 log 里，turn 2 开始时 `deriveMessages()` 包含 turn 1 的全部消息。这让多轮对话自然连续——不需要显式传"上一轮的回复"。

```
turn 1: "我叫小明" → "你好小明"
turn 2: "我叫什么？" → deriveMessages 包含 turn 1 → "你叫小明"
```

---

## 11.5 Agent Loop 的状态机视角

### Turn 的状态转移

一个 turn 是一个有限状态机：

```
                    ┌─────────┐
                    │  IDLE   │ ← turn() 调用前
                    └────┬────┘
                         │ turn(userMsg)
                         ▼
                    ┌─────────┐
              ┌─────│ RUNNING │←────────┐
              │     └────┬────┘          │
              │          │               │ 有 tool_calls
              │          ▼               │
              │     ┌─────────┐          │
              │     │TOOL_CALL│──────────┘
              │     └────┬────┘
              │          │ 无 tool_calls
              │          ▼
              │     ┌─────────┐
              └────▶│  DONE   │ → 返回 content
                    └─────────┘

异常路径：
  RUNNING ──maxSteps超限──▶ DONE（返回当前最佳结果）
  RUNNING ──LLM抛错──▶ ERROR（抛出）
  TOOL_CALL ──工具抛错──▶ RUNNING（错误写进 log，继续下一 step）
```

每个 step 是 RUNNING → TOOL_CALL → RUNNING 的循环。没有 tool_calls 时退出循环，进入 DONE。

### Step 的数据流

```
Step N:
  ┌──────────────────────────────────────────────────┐
  │ 1. deriveMessages(log) → messages[]              │
  │    从 log 投影出模型可见的消息历史                 │
  │ 2. llm.chat(messages, tools) → assistantMsg      │
  │    调 LLM，拿到 assistant 回复（可能含 tool_calls）│
  │ 3. log.append(session/assistant, assistantMsg)   │
  │    先写 log——"Model-visible means logged"        │
  │ 4. assistantMsg.tool_calls 为空？                │
  │    是 → step 结束，turn 完成                      │
  │    否 → 对每个 tool_call:                        │
  │      4a. registry.executeCall(call) → result    │
  │      4b. log.append(session/tool_result, result) │
  │    → 继续下一个 step                             │
  └──────────────────────────────────────────────────┘
```

关键：**先写 log 再执行**。assistant 消息先 append 到 log，然后才执行 tool_calls。这保证了 log 是完整的真相源——即使 tool 执行中途崩溃，log 里已有 assistant 的请求。

### 和 ReAct 模式的关系

mini-dsh 的 agent loop 是 ReAct（Reasoning + Acting）模式的实现：

```
ReAct 循环：
  Thought → Action → Observation → Thought → Action → ...

mini-dsh 的 step：
  assistant 消息（含 reasoning）→ tool_call → tool_result → 下一个 assistant → ...
```

| ReAct | mini-dsh |
|---|---|
| Thought | assistant 消息的 content |
| Action | tool_calls 里的 name + arguments |
| Observation | tool_result 的 content |
| 循环终止 | 无 tool_calls（模型给出最终回答） |

ReAct 是 2022 年的论文，dsh 的 agent loop 是 ReAct 的工程化实现——加了 Session Log、权限控制、错误处理、事件驱动。

### 为什么不用 LangChain 的 Agent？

| 方面 | LangChain Agent | mini-dsh AgentLoop |
|---|---|---|
| 架构 | 框架预设流程 | 插件组合，无特权核心 |
| 工具 | 预定义 Tool 类 | 任意 Tool 接口，registry 管理 |
| 状态 | 框架管理 | Session Log（事件溯源） |
| 扩展 | 继承 / callback | 事件 + seam |
| 可测试 | mock 整个框架 | mock LLM seam，其余真实 |

mini-dsh 的设计更"原语化"——不预设"agent 应该怎么工作"，而是提供组合原子（log + event + seam + plugin），让 agent loop 本身也是插件。

### Agent Loop 的可测试性

Agent Loop 的所有外部依赖都通过 seam 注入：

```
LlmSeam     → mock LLM（返回预设响应）
ToolRegistry → 真实 registry + mock 工具
SessionLog  → 真实 log（内存）
EventBus    → 真实 bus
```

测试时只 mock LLM seam——其余用真实实现。这让测试既快又真实：快（mock LLM 不调 API），真实（log/event/registry 都是真实代码路径）。

```ts
// 测试 agent loop
const mockLlm = createMockLlm([
  { content: '', tool_calls: [{ name: 'calc', arguments: '{"expr":"1+1"}' }] },
  { content: '结果是 2' },
])
provideSeam(ctx, LlmSeam, mockLlm)
const reply = await agentLoop.turn('算 1+1')
assert(reply === '结果是 2')
```

---

## 12. 下一章预告

**第 7 章：工具管道**——把本章的极简 ToolRegistry 升级为完整工具管道：JSON Schema 参数验证、工具权限控制、并行调用限制、工具结果格式化。agent loop 代码不用改——工具管道的增强对 agent loop 透明。
