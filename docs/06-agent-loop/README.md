# 第 6 章：Agent Loop（Turn/Step 对话流）

> **目标**：把前 5 章攒的能力组装成 mini-dsh 的心脏——Agent Loop。一轮对话（**turn**）= 多个 **step**，每个 step = 一次模型请求 + 可能的工具调用 + 工具执行 + 结果回填。Session Log 记录全过程，事件总线驱动扩展，LLM seam 提供模型后端。
>
> 产出：`llm-seam.ts`（LLM 后端 seam + mock provider），`tool-registry.ts`（工具注册表），`agent-loop.ts`（AgentLoop + 插件），扩展 `session-log.ts`（ModelMessage 支持 toolCalls），新增 12 个测试。

---

## 1. dsh 的对话流模型

dsh 把一次用户对话拆成两层循环：

```
turn（一轮用户对话）
├── turn/start
├── user/message
├── step 1（第一次问模型）
│   ├── step/start
│   ├── assistant/message（带 toolCalls：模型要求调工具）
│   ├── tool/call → tool/result（执行工具）
│   └── step/end
├── step 2（工具结果回填后，再问模型）
│   ├── step/start
│   ├── assistant/message（最终回复，无 toolCalls）
│   └── step/end
└── turn/end
```

- **turn**：用户发一条消息 → 助手给出完整回应（可能中间调多次工具）
- **step**：一次模型请求。模型要么调工具（继续下一个 step），要么给出最终回复（turn 结束）
- **为什么分层**：turn 是"用户视角的一轮"，step 是"模型视角的一次请求"。一个 turn 可能含多个 step（模型调工具→看结果→再调→…→最终回复）。日志、telemetry、UI 都按 step 粒度更新，但用户只看到 turn 粒度。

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

注册是可逆的：`registerTool(ctx, registry, tool)` 内部调 `ctx.onDispose(unregister)`，插件卸载时工具自动消失。

### 3.3 Agent Loop（`agent-loop.ts`）

```ts
class AgentLoop {
  constructor(ctx: Context, maxSteps: number = 20)
  async turn(userMessage: string): Promise<string>  // 返回助手最终回复
}
```

`turn()` 的算法（伪代码）：

```
log.append('turn/start')
log.append('user/message', { content })
emit('turn/start')

for step in 0..maxSteps:
    log.append('step/start')
    messages = log.deriveMessages()       // 从 log 投影出模型上下文
    response = llm.chat(messages, tools)  // 调 LLM

    if response.toolCalls:
        log.append('assistant/message', { content, toolCalls })
        for call in toolCalls:
            log.append('tool/call', ...)
            result = toolRegistry.get(call.name).handler(call.args)
            log.append('tool/result', ...)
        log.append('step/end')
        continue                          // 工具结果已回填，下一个 step 再问模型
    else:
        log.append('assistant/message', { content })  // 最终回复
        log.append('step/end')
        break                             // turn 结束

log.append('turn/end')
emit('turn/end')
return lastAssistantContent
```

**关键点**：
1. **每次 step 都从 log 重新 deriveMessages**——工具结果已经 append 到 log，下次投影自动带上。这就是"log 是真相源"的力量：agent loop 不自己维护消息数组，全从 log 派生。
2. **maxSteps 防死循环**——模型一直调工具不停时强制终止（默认 20）。
3. **全程 emit 事件**——扩展插件可以监听 `turn/start`、`step/start`、`tool/call` 等做日志、telemetry、UI 更新。

---

## 4. 事件流详解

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

注意 `user/message`、`assistant/message`、`tool/call`、`tool/result` 只 append 到 log，不单独 emit——它们是"事实记录"。而 `turn/*`、`step/*` 既 append 又 emit——它们既是结构标记，又是扩展点。

---

## 5. deriveMessages 的扩展

第 4 章的 `ModelMessage` 只支持纯文本。第 6 章扩展它支持工具调用（**向后兼容**，加可选字段）：

```ts
interface ModelMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  toolCalls?: readonly ToolCall[]   // ← 新增：assistant 消息带的工具调用
  toolName?: string
  toolCallId?: string
}
```

`deriveMessages` 处理 `assistant/message` 事件时，如果 data 含 `toolCalls`，投影到 `message.toolCalls`。这样模型 API 能看到完整的工具调用历史（OpenAI/DeepSeek 格式要求 assistant 消息带 tool_calls，tool 消息带 tool_call_id）。

**这就是"渐进扩展"**——第 4 章先做基础版，第 6 章需要工具调用时再扩展，不破坏已有测试。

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
| turn / step | 外层循环 / 内层循环（ReAct agent 的 thought-action-observation） |
| AgentLoop | `class Agent: async def turn(self, msg): ...` |
| LlmSeam | 依赖注入的 LLM 后端 token |
| ToolRegistry | `dict[str, Tool]` + register/get |
| maxSteps | `for _ in range(max_steps): ...` 防死循环 |
| 事件发射 | `for cb in listeners: cb(event)` |
| log 是真相源 | 每次循环从 log 重新派生 messages，不自己维护 |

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

## 8. 运行

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例（`test/agent-loop.test.ts`，12 个）：
- `无工具：user → assistant 一步完成` —— 基本对话
- `单工具：user → assistant(call) → tool/result → assistant` —— 工具调用完整流程
- `工具结果正确回填到 log 并被下次 deriveMessages 看到` —— log 是真相源
- `多工具链：连续调两个不同工具` —— 多 step 链式
- `一个 step 内多个工具调用` —— 并行工具调用
- `模型调未注册的工具 → 抛错` —— 防御性
- `turn/step/tool 事件正确发射` —— 事件驱动扩展
- `达到 maxSteps 强制停止` —— 防死循环
- `默认 maxSteps=20` —— 默认值
- `换 LLM provider 后行为跟着变` —— **seam 可替换：one swap changes everything**
- `工具插件卸载后工具从注册表消失` —— 可逆 effect

---

## 9. 练习（可选）

1. **监听事件做 telemetry**：写一个插件，`ctx.on('tool/call', ...)` 记录每次工具调用的耗时，`ctx.on('turn/end', ...)` 打印本轮总耗时。
2. **自定义 step 中间件**：用 waterfall 事件（第 3 章）在 `step/start` 前插入"token 计数检查"——如果 messages 总长度超阈值，抛错阻止请求。
3. **多轮对话**：连续调 `loop.turn()` 三次，验证 log 累积了三轮的完整事件流，deriveMessages 输出三轮的完整消息历史。
4. **思考**：为什么 agent loop 每次都从 log 重新 deriveMessages，而不是维护一个 messages 数组往里 push？（答：log 是唯一真相源。如果自己维护 messages，就有两个数据源要同步，fork/resume 时会不一致。从 log 派生则永远一致——单一真相源原则。）

---

## 10. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| Turn/Step 对话流 | AgentLoop.turn() 内循环 step | dsh 的 turn/step 状态机 |
| Log 是真相源 | 每次 step 从 log.deriveMessages() | "deriveMessages projects from log" |
| 事件驱动扩展 | emit turn/step/tool 事件 | dsh 的事件总线 |
| Seam 可替换 | LlmSeam 换 provider 行为全变 | "one swap changes everything" |
| 万物皆插件 | session/tools/llm/agent-loop 都是插件 | dsh 的核心信条 |
| 可逆 effect | 工具注册随插件卸载移除 | 第 2 章的延续 |
| 渐进扩展 | 第 4 章 ModelMessage 扩展 toolCalls | 不破坏已有能力向前演进 |

---

## 11. 下一章预告

**第 7 章：工具管道**——把本章的极简 ToolRegistry 升级为完整工具管道：JSON Schema 参数验证、工具权限控制、并行调用限制、工具结果格式化。agent loop 代码不用改——工具管道的增强对 agent loop 透明（只通过 ToolRegistry 接口交互）。