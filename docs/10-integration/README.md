# 第 10 章：整合（mini-dsh 收官）

> **目标**：把 1-9 章串成完整 mini-dsh。`createMiniDsh()` 工厂函数一行启动完整 agent，CLI 入口跑真实对话，端到端集成测试覆盖完整对话流。这是 mini-dsh 的收官章。
>
> 产出：`mini-dsh.ts`（工厂 + 内置工具），`cli.ts`（CLI 入口），`integration.test.ts`（14 个端到端测试）。

---

## 1. 设计动机：为什么需要工厂函数

### 1.1 前 9 章的门槛

前 9 章用 mini-dsh 要写一堆 boot 代码：

```ts
const host = new PluginHost()
await host.boot([
  createSessionPlugin(),
  createToolRegistryPlugin(),
  createLlmPlugin(createDeepSeekLlm({ apiKey: '...' })),
  createAgentLoopPlugin(),
])
// 还要注册工具...
const loop = host.ctx.consume(AgentLoopKey)
const reply = await loop.turn('hi')
```

对初学者太复杂——要了解插件、seam、boot 顺序。**大多数用户只想跑一个 agent**，不想管这些。

### 1.2 心智模型：餐厅的"套餐"

把 `createMiniDsh()` 想象成餐厅的"套餐"：

```
单点（前 9 章）：
  你要分别点：session（米饭）+ tools（小菜）+ llm（主菜）+ agent-loop（汤）
  还要注意上菜顺序（boot 顺序）

套餐（第 10 章）：
  createMiniDsh()  ← 一句"来份套餐"
  → 厨房自动配好所有菜，按正确顺序上
  → 你只管吃（dsh.turn()）
```

想吃单点？`dsh.host` / `dsh.loop` / `bootBundle` 给你全套厨房控制权。
只想吃饭？`dsh.turn('你好')` 就够了。

### 1.3 门面模式

`createMiniDsh()` 是**门面（Facade）**——把 9 章的复杂度封装在一行调用里：

```ts
const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY! })
const reply = await dsh.turn('1+1=?')
```

**一行启动，开箱即用。** 想深度定制再下沉到 `dsh.host` / `dsh.loop` / `bootBundle`。

### 1.4 渐进式 API

```
createMiniDsh(options)              ← 90% 用户：一行启动
    ↓ 需要更多控制
bootBundle(host, profiles, bundle)  ← 10% 用户：自定义 profile
    ↓ 需要完全控制
host.boot(plugins)                  ← 1% 用户：手动 boot
    ↓ 需要完全控制
host.mount(plugin)                  ← 0.1% 用户：逐个挂载
```

每层暴露更多控制权，但上层封装了下层的复杂度。这和 dsh 的设计一致——`createApp()` → `bootBundle()` → `host.boot()` → `host.mount()`。

---

## 2. 一行启动

```ts
import { createMiniDsh } from '@tutorial/mini-dsh'

// 用真实 DeepSeek
const dsh = await createMiniDsh({ apiKey: process.env.DEEPSEEK_API_KEY! })
const reply = await dsh.turn('1+1=?')
console.log(reply)  // "1+1=2"

// 用 mock（测试）
const dsh2 = await createMiniDsh({
  llm: createMockLlm([{ content: 'hello' }]),
})
const reply2 = await dsh2.turn('hi')
console.log(reply2)  // "hello"
```

---

## 3. createMiniDsh 做了什么

### 3.1 执行流程

```
createMiniDsh(options)
  │
  ├─ 1. 决定 LLM provider
  │   ├─ options.llm（自定义）> options.apiKey（DeepSeek）> mock
  │   │
  │   └─ 优先级示例：
  │       options.llm = createMockLlm(...)  → 用 mock
  │       options.llm = undefined, apiKey = 'sk-...'  → 用 DeepSeek
  │       options.llm = undefined, apiKey = undefined  → 用默认 mock
  │
  ├─ 2. 定义 profiles
  │   └─ base: session + tools + builtin tools + memory-fs tools + agent-loop + llm
  │
  ├─ 3. bootBundle(host, profiles, bundle)
  │   └─ resolveConfig → provide ConfigKey
  │   └─ resolvePlugins → topoSort → mount all
  │
  └─ 4. 返回 MiniDsh 对象
      ├─ turn(message) → loop.turn(message)
      ├─ host / loop / log / registry / config（底层访问）
```

### 3.2 逐行讲解

```ts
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
```

- 解构 + 默认值——`model = 'deepseek-chat'` 表示没传就用默认
- `llm: customLlm`——重命名，避免和下面的 `llm` 变量冲突

```ts
  // 决定 LLM provider
  let llm: Llm
  if (customLlm !== undefined) {
    llm = customLlm                                    // 优先：自定义 LLM
  } else if (apiKey !== undefined) {
    llm = createDeepSeekLlm({ apiKey, model, stream })  // 其次：用 apiKey 创建 DeepSeek
  } else {
    llm = createMockLlm([{ content: '(mock LLM: no apiKey provided)' }])  // 兜底：mock
  }
```

三级优先级——让用户灵活选择 LLM 后端，同时保证不传任何东西也能跑（mock 兜底）。

```ts
  // 定义 profiles
  const profiles = {
    base: defineProfile(
      'base',
      [
        createSessionPlugin(),          // Ch 04: session log
        createToolRegistryPlugin(),     // Ch 07: 工具管道
        createBuiltinToolsPlugin(),     // calc + echo
        createMemoryFsToolsPlugin(),    // readFile + writeFile + listDir
        createAgentLoopPlugin(maxSteps), // Ch 06: agent loop
        createLlmPlugin(llm),           // Ch 05+08: LLM seam + provider
        ...extraPlugins,                // 用户额外插件
      ],
      { 'agent.maxSteps': maxSteps, 'llm.model': model, ...extraConfig },
    ),
  }

  const bundle = defineBundle('default', ['base'], extraConfig)
```

- 所有 1-9 章的核心插件都在这里组装
- `...extraPlugins`——用户传入的额外插件（如自定义工具）
- 顺序看起来 agent-loop 在 llm 前面，但 `host.boot` 会拓扑排序（Ch 09），所以没问题

```ts
  // boot
  const host = new PluginHost()
  await bootBundle(host, profiles, bundle)

  // 组装 MiniDsh 对象
  const loop = host.ctx.consume(AgentLoopKey)
  const log = host.ctx.consume(SessionLogKey)
  const registry = host.ctx.consume(ToolRegistryKey)
  const config = host.ctx.consume(ConfigKey)

  return {
    host, loop, log, registry, config,
    turn: (message: string) => loop.turn(message),  // 快捷方式
  }
}
```

- `consume(Key)`——从 context 取出服务实例
- `turn` 是 `loop.turn` 的快捷方式——用户不用写 `dsh.loop.turn()`
- 返回的 `MiniDsh` 对象同时暴露高层（`turn`）和底层（`host/loop/log/registry`）接口

### 3.3 内置工具

| 工具 | 说明 | 参数 schema | 权限 |
|---|---|---|---|
| `calc` | 安全算术计算器（只允许数字和 + - * / ( ) .） | `{ expr: string }` | 无 |
| `echo` | 回声（测试用） | `{ msg: string }` | 无 |
| `readFile` | 读内存 FS 文件 | `{ path: string }` | 无 |
| `writeFile` | 写内存 FS 文件 | `{ path, content }` | 无 |
| `listDir` | 列内存 FS 目录 | `{ prefix: string }` | 无 |

所有工具都带 JSON Schema 参数验证（第 7 章）。

#### `calc` 工具的安全设计

```ts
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
    if (!/^[\d+\-*/().\s]+$/.test(expr)) {           // 白名单验证
      throw new Error(`calc: expression contains invalid characters: "${expr}"`)
    }
    return new Function(`return (${expr})`)()         // 安全执行
  },
}
```

- 正则 `/^[\d+\-*/().\s]+$/` 只允许数字和运算符——防止代码注入
- `new Function` 比 `eval` 安全一点（不访问局部作用域），但仍需白名单
- 模型传 `expr: "1+2*3"` → 验证通过 → `return (1+2*3)` → 7
- 模型传 `expr: "require('fs')"` → 正则不通过 → 抛错

### 3.4 MiniDshOptions

| 字段 | 默认 | 说明 |
|---|---|---|
| `apiKey` | — | DeepSeek API key（提供则用真实 API） |
| `model` | `'deepseek-chat'` | 模型名 |
| `maxSteps` | `20` | 最大 step 数 |
| `stream` | `false` | 是否流式 |
| `llm` | — | 自定义 LLM（覆盖 apiKey） |
| `extraPlugins` | `[]` | 额外插件 |
| `config` | `{}` | 额外配置 |

---

## 4. CLI 入口

### 4.1 用法

```sh
# 用真实 DeepSeek（需设 DEEPSEEK_API_KEY）
pnpm --filter @tutorial/mini-dsh cli

# 用 mock
pnpm --filter @tutorial/mini-dsh cli -- --mock

# 指定模型
pnpm --filter @tutorial/mini-dsh cli -- --model deepseek-reasoner

# 限制最大 step 数
pnpm --filter @tutorial/mini-dsh cli -- --max-steps 10
```

### 4.2 交互命令

| 命令 | 说明 |
|---|---|
| 直接输入消息 | 对话 |
| `/exit` | 退出 |
| `/log` | 打印 session log（所有事件） |
| `/tools` | 列出已注册工具 |

### 4.3 CLI 逐行讲解

```ts
async function main(): Promise<void> {
  const args = process.argv.slice(2)          // 去掉 node 和脚本路径
  const useMock = args.includes('--mock')     // 检查 --mock 标志
  const modelIdx = args.indexOf('--model')
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'deepseek-chat'  // --model 后面取参数
  const maxStepsIdx = args.indexOf('--max-steps')
  const maxSteps = maxStepsIdx >= 0 ? parseInt(args[maxStepsIdx + 1], 10) : 20
```

- `process.argv`——命令行参数数组。`[0]=node路径, [1]=脚本路径, [2...]=参数`
- 手动解析——不引入 `commander` 等库，保持零依赖
- `args.indexOf('--model')` 找到 `--model` 的位置，下一个元素就是值

```ts
  const dsh = await createMiniDsh({
    apiKey: useMock ? undefined : apiKey,
    model,
    maxSteps,
    llm: useMock
      ? createMockLlm([{ content: '我是 mock 助手。...' }])
      : undefined,
  })
```

- `useMock` 时传 mock LLM，否则传 undefined（让 createMiniDsh 根据 apiKey 决定）

```ts
  const readline = await import('node:readline/promises')  // 动态 import
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

  while (true) {
    const input = await rl.question('\n你> ').catch(() => null)
    if (input === null) break  // EOF（Ctrl+D）

    const trimmed = input.trim()
    if (trimmed === '') continue       // 空行跳过
    if (trimmed === '/exit') break     // 退出
    if (trimmed === '/log') { ... }    // 打印日志
    if (trimmed === '/tools') { ... }  // 列工具

    try {
      const reply = await dsh.turn(trimmed)
      console.log(`\n助手> ${reply}`)
    } catch (err) {
      console.log(`\n[错误] ${(err as Error).message}`)
    }
  }
```

- `await import('node:readline/promises')`——动态 import，ESM 方式加载 Node.js 内置模块
- `.catch(() => null)`——EOF（Ctrl+D）时 question 抛错，catch 成 null 退出循环
- `try/catch`——turn 可能抛错（如 LLM API 错误），捕获后打印而非崩溃

---

## 5. 1-9 章能力总览

| 章 | 能力 | 在 createMiniDsh 里的体现 |
|---|---|---|
| 01 万物皆插件 | Plugin + PluginHost | 所有组件都是插件，host 管理生命周期 |
| 02 可逆 effect | onDispose/effect | 工具注册随插件卸载移除 |
| 03 类型化事件 | Serial + Waterfall | turn/step/tool 事件驱动扩展 |
| 04 Session Log | append-only + deriveMessages | log 记录全过程，turn 从 log 投影 |
| 05 Capability Seam | Seam 三角色 | LLM 后端是 seam，可替换 |
| 06 Agent Loop | Turn/Step 循环 | loop.turn() 驱动对话 |
| 07 工具管道 | Schema + 权限 + 格式化 | executeCall 统一入口 |
| 08 LLM 适配器 | DeepSeek API + SSE | createDeepSeekLlm provider |
| 09 Profile/Bundle | 分层配置 | bootBundle 组合 profiles |

**图示：createMiniDsh 组装全景**

```
createMiniDsh()
  │
  ├─ SessionPlugin (Ch 04) ──→ SessionLog ──→ dsh.log
  ├─ ToolRegistryPlugin (Ch 07) ──→ ToolRegistry ──→ dsh.registry
  │    ├─ BuiltinToolsPlugin ──→ calc, echo
  │    └─ MemoryFsToolsPlugin ──→ readFile, writeFile, listDir
  ├─ AgentLoopPlugin (Ch 06) ──→ AgentLoop ──→ dsh.loop ──→ dsh.turn()
  └─ LlmPlugin (Ch 05+08) ──→ LlmSeam ──→ DeepSeek/Mock provider
                                    ↓
                          dsh.turn("1+1=?")
                                    ↓
                          AgentLoop.run()
                                    ↓
                    ┌─────────────────────────────┐
                    │ Step 1: LLM → "调用 calc"    │
                    │ tool.executeCall("calc")     │
                    │ Step 2: LLM → "1+1=2"        │
                    └─────────────────────────────┘
                                    ↓
                          "1+1=2"
```

**10 章串成完整 agent**——每一章都是前一章的渐进增强，没有推翻重来。

---

## 6. 怎么扩展 mini-dsh

### 6.1 加一个工具

```ts
const dsh = await createMiniDsh({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  extraPlugins: [
    definePlugin('tool:weather', (ctx) => {
      const registry = ctx.consume(ToolRegistryKey)
      registerTool(ctx, registry, {
        name: 'weather',
        description: '查天气',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        handler: async (args) => `晴天 ${(args as { city: string }).city}`,
      })
    }, ['core/tools']),  // requires core/tools（保证 ToolRegistry 先装）
  ],
})
```

### 6.2 换 LLM 后端

```ts
const dsh = await createMiniDsh({
  llm: createDeepSeekLlm({ apiKey: 'sk-...', baseUrl: 'https://api.openai.com' }),
})
```

### 6.3 监听事件做 telemetry

```ts
const dsh = await createMiniDsh({ apiKey: 'sk-...' })
dsh.host.ctx.on('tool/call', (p) => console.log(`[tool] ${p.name}(${JSON.stringify(p.args)})`))
dsh.host.ctx.on('turn/end', () => console.log(`[turn] ${dsh.log.length} events`))

await dsh.turn('帮我算 1+1')
```

### 6.4 运行时动态加工具

```ts
const dsh = await createMiniDsh({ apiKey: 'sk-...' })

// 先对话
await dsh.turn('你好')

// 运行时加工具
await dsh.host.mount(definePlugin('tool:time', (ctx) => {
  const registry = ctx.consume(ToolRegistryKey)
  registerTool(ctx, registry, {
    name: 'now',
    description: '当前时间',
    parameters: { type: 'object' },
    handler: async () => new Date().toISOString(),
  })
}, ['core/tools']))

// 现在模型能用 now 工具了
await dsh.turn('现在几点？')
```

---

## 7. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| `createMiniDsh` | `agent = Agent(llm=..., tools=...)` |
| CLI 入口 | `python -m my_agent` + `argparse` + `input()` 循环 |
| 内置工具 | 预注册的 `@tool` 装饰器函数 |
| MiniDsh 对象 | Agent 实例（封装所有组件） |
| `dsh.turn()` | `agent.run("message")` |
| `extraPlugins` | `agent.add_tool(my_tool)` |
| `dsh.log` | `agent.history`（对话历史） |

Python 的类似模式：

```python
from some_framework import Agent, DeepSeekLLM, tool

# 一行启动
agent = Agent(
    llm=DeepSeekLLM(api_key="sk-..."),
    tools=[calc_tool, read_file_tool],
    max_steps=20,
)

# 对话
reply = await agent.run("1+1=?")
print(reply)  # "1+1=2"
```

---

## 8. 常见陷阱与 FAQ

### Q1: 不传 apiKey 也不传 llm 会怎样？

默认用 mock LLM（返回固定回复）。这让你不配 API key 也能跑起来——适合快速试用和测试。

```ts
const dsh = await createMiniDsh()  // 啥都不传
await dsh.turn('hi')  // → "(mock LLM: no apiKey provided)"
```

### Q2: extraPlugins 的依赖怎么处理？

`bootBundle` 合并所有插件后，`host.boot` 自动拓扑排序。你的插件声明 `requires: ['core/tools']`，即使 core/tools 在 base profile 里，boot 也会保证 core/tools 先装。

### Q3: dsh.turn 和 dsh.loop.turn 一样吗？

一样。`dsh.turn(msg)` 是 `dsh.loop.turn(msg)` 的快捷方式。`dsh.loop` 是底层的 AgentLoop 实例，暴露更多控制权。

### Q4: 能在运行时加工具吗？

能。`dsh.host.mount(definePlugin(...))` 运行时挂插件。工具注册是可逆 effect，unmount 时自动移除。

### Q5: calc 工具用 `new Function` 安全吗？

有白名单正则保护——只允许数字和 `+-*/().` ，不允许字母。所以 `require('fs')` 会被正则拒绝。但生产环境建议用表达式解析库（如 `mathjs`）而非 `new Function`。

### Q6: 为什么 CLI 用动态 import readline？

```ts
const readline = await import('node:readline/promises')
```

因为 `node:readline/promises` 是 Node.js 内置模块，在 ESM 模式下用动态 import 更兼容。静态 import 在某些打包配置下可能有问题。且 readline 只在 CLI 模式需要，动态 import 让库代码不依赖 readline。

---

## 9. mini-dsh vs 真实 dsh

| 方面 | mini-dsh | 真实 dsh |
|---|---|---|
| 插件系统 | ✅ | ✅ Cordis 框架 |
| 可逆 effect | ✅ | ✅ |
| 类型化事件 | ✅ | ✅ |
| Session Log | ✅ | ✅ |
| Capability Seam | ✅ | ✅ |
| Agent Loop | ✅ | ✅ |
| 工具管道 | ✅ | ✅ |
| LLM 适配器 | ✅ | ✅ |
| Profile/Bundle | ✅ | ✅ |
| 沙箱 | ⬜ | ✅ Landlock + seccomp |
| Web UI | ⬜ | ✅ React + Vite |
| Python SDK | ⬜ | ✅ |
| MCP | ⬜ | ✅ |
| 持久化 | ⬜ | ✅ |
| 并发/中断恢复 | ⬜ | ✅ |

mini-dsh 复刻了 dsh 的**核心架构理念**，省略了生产级功能——这些是 Part 2 加分章节的内容。

---

## 9.5 补充：端到端流程详解

### 一条消息的完整旅程

以 `dsh.turn('帮我算 23*45')` 为例，追踪数据在 10 章各层中的完整流动：

```
dsh.turn('帮我算 23*45')
  │
  ▼ 1. AgentLoop.turn (Ch 06)
  │   sessionLog.append({ type: 'user', content: '帮我算 23*45' })
  │
  ▼ 2. Step 1 (Ch 06)
  │   messages = sessionLog.deriveMessages()  (Ch 04)
  │   tools = registry.specs()               (Ch 07)
  │   │
  │   ▼ llmSeam.chat(messages, tools)        (Ch 05 seam → Ch 08 adapter)
  │   │   toApiMessages(messages)             (Ch 08 格式转换)
  │   │   fetch('https://api.deepseek.com/...')
  │   │   parseSSE(resp.body)                 (Ch 08 SSE 解析)
  │   │   mergeChunks(chunks)                 (Ch 08 chunk 合并)
  │   │   fromApiMessage(apiResponse)         (Ch 08 格式转换)
  │   │   ← { content: '', toolCalls: [{ name: 'calc', args: { expr: '23*45' } }] }
  │   │
  │   sessionLog.append({ type: 'assistant', toolCalls: [...] })
  │
  ▼ 3. 工具执行 (Ch 07)
  │   registry.executeCall({ name: 'calc', args: { expr: '23*45' } })
  │   │   ① 查工具 → calcTool
  │   │   ② 检查权限 → 通过（默认全授予）
  │   │   ③ 验证 schema → { expr: 'string' } ✓
  │   │   ④ handler: /^[\d+\-*/().\s]+$/.test('23*45') ✓ → new Function('return (23*45)')() → 1035
  │   │   ⑤ formatResult(1035) → '1035'
  │   │   ← { raw: 1035, formatted: '1035' }
  │   │
  │   sessionLog.append({ type: 'tool', name: 'calc', content: '1035' })
  │
  ▼ 4. Step 2 (Ch 06)
  │   messages = sessionLog.deriveMessages()  // 现在含工具结果
  │   llmSeam.chat(messages, tools)
  │   ← { content: '23*45 = 1035', toolCalls: undefined }
  │   sessionLog.append({ type: 'assistant', content: '23*45 = 1035' })
  │
  ▼ 5. Turn 结束
  │   无更多 tool_calls → 返回 '23*45 = 1035'
  │
  ▼ 6. 返回
  '23*45 = 1035'
```

### 10 章各层的职责分工

```
┌─────────────────────────────────────────────────────────────┐
│  Ch 10 整合：createMiniDsh() 组装所有组件，提供 turn() 快捷方式 │
├─────────────────────────────────────────────────────────────┤
│  Ch 09 配置：bootBundle 解析 profile/bundle，拓扑排序插件      │
├─────────────────────────────────────────────────────────────┤
│  Ch 08 LLM：DeepSeek API 适配器，SSE 解析，格式转换，重试      │
├─────────────────────────────────────────────────────────────┤
│  Ch 07 工具：JSON Schema 验证，权限检查，executeCall 统一入口   │
├─────────────────────────────────────────────────────────────┤
│  Ch 06 Agent：Turn/Step 循环，调 LLM → 调工具 → 再调 LLM      │
├─────────────────────────────────────────────────────────────┤
│  Ch 05 Seam：LlmSeam 路由到具体 provider（mock/DeepSeek）      │
├─────────────────────────────────────────────────────────────┤
│  Ch 04 Log：SessionLog append-only，deriveMessages 投影        │
├─────────────────────────────────────────────────────────────┤
│  Ch 03 事件：Serial/WaterfallBus 驱动 turn/step/tool 事件      │
├─────────────────────────────────────────────────────────────┤
│  Ch 02 Effect：onDispose 自动回滚，事务性 mount                │
├─────────────────────────────────────────────────────────────┤
│  Ch 01 插件：Plugin + PluginHost，万物皆插件                   │
└─────────────────────────────────────────────────────────────┘
```

### Q7: calc 工具为什么用正则白名单而非 `eval`？

`eval` 会执行任意 JS 代码——模型传 `expr: "require('child_process').execSync('rm -rf /')"` 就能删文件。正则 `/^[\d+\-*/().\s]+$/` 只允许数字和运算符，杜绝代码注入。

### Q8: createMiniDsh 返回的 MiniDsh 对象有哪些字段？

```ts
interface MiniDsh {
  host: PluginHost       // 底层 host（可 mount 额外插件）
  loop: AgentLoop        // agent loop（可调 loop.turn）
  log: SessionLog        // session log（可读 log.events）
  registry: ToolRegistry // 工具注册表（可 registry.register）
  config: Config         // 最终配置
  turn(message): Promise<string>  // 快捷方式 = loop.turn
}
```

高层用 `turn`，低层用 `host/loop/log/registry`——渐进式 API。

---

## 10. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 门面模式 | createMiniDsh 封装所有复杂度 | dsh 的 `createApp` 工厂 |
| 开箱即用 | 内置工具 + 默认配置 | dsh 的默认 profile |
| 可下沉 | host/loop/log/registry 暴露底层 | 需要定制时不用重写 |
| 渐进构建 | 10 章逐步搭建，无推翻 | 每章都是前一章的增强 |
| 端到端可用 | CLI 能跑真实对话 | 不是玩具——是可用的 agent |
| 安全默认 | calc 白名单 + mock 兜底 | 生产级安全默认值 |

### 整合的"惊验"

整合章的代码量很少——大部分是 import + 组装。这是设计好的架构的标志：**整合 = 组装**，不需要写新逻辑。

```
createMiniDsh() 做的事：
  1. new PluginHost()           ← 第 1 章
  2. host.mount(corePlugins)    ← 第 2-9 章的插件
  3. host.mount(llmPlugin)      ← 第 8 章
  4. host.mount(toolPlugins)    ← 第 7 章
  5. return host                ← 完了
```

没有"整合逻辑"——因为所有逻辑都在插件里。整合只是"把这些插件装到一起"。这就是"万物皆插件"的回报——整合变成纯粹的组装。

### 从 mini-dsh 到真实 dsh

| mini-dsh | 真实 dsh |
|---|---|
| 10 章 ~2000 行 | 完整框架 ~数万行 |
| calc + echo 工具 | FS + Bash + PTY + LSP + ... |
| mock LLM / DeepSeek | 多 LLM 后端 + 流式 + 重试 |
| 内存 session log | 持久化 + COW fork |
| 单进程 | 多进程 + 沙箱 |

架构理念完全一致——mini-dsh 是 dsh 的"教学精简版"，去掉了生产级的复杂度（持久化、多进程、沙箱），保留了核心架构（插件、effect、事件、log、seam）。

---

## 11. 全部 10 章完成

| 章 | 测试 | 累计 |
|---|---|---|
| 01 万物皆插件 | 16 | 16 |
| 02 可逆 effect | 10 | 26 |
| 03 类型化事件 | 13 | 39 |
| 04 Session Log | 18 | 57 |
| 05 Capability Seam | 12 | 69 |
| 06 Agent Loop | 12 | 81 |
| 07 工具管道 | 26 | 107 |
| 08 LLM 适配器 | 26 | 133 |
| 09 Profile/Bundle | 16 | 149 |
| 10 整合 | 14 | 163 |

**164 个测试，11 个测试文件，0 依赖（除 vitest/typescript/tsx 开发依赖）。**

mini-dsh 的 10 章旅程到此结束。你从零开始，用 TypeScript 渐进式复刻了 DeepSeek Harness 的核心架构——每一章都是可运行的、有测试的、有文档的。

**接下来**：Part 2 加分章节（Python SDK 接入、mini MCP server、极简 Web UI）。

### 回顾：10 章的渐进式构建

```
第 1 章：PluginHost + DisposableScope     → 能装/卸插件
第 2 章：事务性 mount + effect API       → install 失败自动回滚
第 3 章：EventBus（serial + waterfall）  → 事件驱动扩展
第 4 章：SessionLog + deriveMessages     → 真相源 + 消息投影
第 5 章：Seam（define/provide/use）     → 可替换能力
第 6 章：AgentLoop（turn + step）        → 对话流
第 7 章：ToolRegistry + JSON Schema      → 工具管道
第 8 章：LlmAdapter + DeepSeek API       → LLM 后端
第 9 章：Profile + Bundle                → 配置组合
第 10 章：createMiniDsh + CLI            → 整合成可用产品
```

每一章都是前一章的**增量增强**——不推翻、不重写。这就是渐进式构建的力量。
