# 第 10 章：整合（mini-dsh 收官）

> **目标**：把 1-9 章串成完整 mini-dsh。`createMiniDsh()` 工厂函数一行启动完整 agent，CLI 入口（`pnpm cli`）跑真实对话，端到端集成测试覆盖完整对话流。这是 mini-dsh 的收官章。
>
> 产出：`mini-dsh.ts`（工厂 + 内置工具），`cli.ts`（CLI 入口），`integration.test.ts`（14 个端到端测试）。

---

## 1. 一行启动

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

**一行启动，开箱即用。** 用户不需要了解插件/seam/profile 细节——想深度定制再下沉到 `bootBundle`。

---

## 2. createMiniDsh 做了什么

```
createMiniDsh(options)
  │
  ├─ 决定 LLM provider
  │   ├─ options.llm（自定义）> options.apiKey（DeepSeek）> mock
  │
  ├─ 定义 profiles
  │   └─ base: session + tools + builtin tools + memory-fs tools + agent-loop + llm
  │
  ├─ bootBundle(host, profiles, bundle)
  │   └─ resolveConfig → provide ConfigKey
  │   └─ resolvePlugins → topoSort → mount all
  │
  └─ 返回 MiniDsh 对象
      ├─ turn(message) → loop.turn(message)
      ├─ host / loop / log / registry / config（底层访问）
```

### 内置工具

| 工具 | 说明 | 参数 schema |
|---|---|---|
| `calc` | 安全算术计算器（只允许数字和 + - * / ( ) .） | `{ expr: string }` |
| `echo` | 回声（测试用） | `{ msg: string }` |
| `readFile` | 读内存 FS 文件 | `{ path: string }` |
| `writeFile` | 写内存 FS 文件 | `{ path, content }` |
| `listDir` | 列内存 FS 目录 | `{ prefix: string }` |

所有工具都带 JSON Schema 参数验证（第 7 章）。

### MiniDshOptions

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

## 3. CLI 入口

```sh
# 用真实 DeepSeek（需设 DEEPSEEK_API_KEY）
pnpm --filter @tutorial/mini-dsh cli

# 用 mock
pnpm --filter @tutorial/mini-dsh cli -- --mock

# 指定模型
pnpm --filter @tutorial/mini-dsh cli -- --model deepseek-reasoner

# 限制 maxSteps
pnpm --filter @tutorial/mini-dsh cli -- --max-steps 10
```

交互命令：
- 直接输入消息 → 对话
- `/exit` → 退出
- `/log` → 打印 session log（所有事件）
- `/tools` → 列出已注册工具

---

## 4. 1-9 章能力总览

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

**10 章串成完整 agent**——每一章都是前一章的渐进增强，没有推翻重来。

---

## 5. 端到端测试

```sh
pnpm --filter @tutorial/mini-dsh test
```

`test/integration.test.ts`（14 个测试）覆盖：
- **基本对话**：mock LLM 一轮、无 apiKey 默认 mock
- **工具调用**：calc/echo/内存FS 端到端、schema 验证失败
- **多轮对话**：连续两轮 log 累积
- **配置**：config 可读、自定义 LLM 优先于 apiKey
- **额外插件**：extraPlugins 注册额外工具
- **完整事件流**：含工具调用的完整事件序列、deriveMessages 投影正确
- **registry**：内置工具已注册、specs 含所有工具

---

## 6. 怎么扩展 mini-dsh

### 加一个工具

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
    }, ['core/tools']),
  ],
})
```

### 换 LLM 后端

```ts
// 用 OpenAI 兼容 API
const dsh = await createMiniDsh({
  llm: createDeepSeekLlm({ apiKey: 'sk-...', baseUrl: 'https://api.openai.com' }),
})
```

### 监听事件做 telemetry

```ts
const dsh = await createMiniDsh({ apiKey: 'sk-...' })
dsh.host.ctx.on('tool/call', (p) => console.log(`[tool] ${p.name}(${JSON.stringify(p.args)})`))
dsh.host.ctx.on('turn/end', () => console.log(`[turn] ${dsh.log.length} events`))

await dsh.turn('帮我算 1+1')
```

---

## 7. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| `createMiniDsh` | `agent = Agent(llm=..., tools=...)` |
| CLI 入口 | `python -m my_agent` + `argparse` + `input()` 循环 |
| 内置工具 | 预注册的 `@tool` 装饰器函数 |
| MiniDsh 对象 | Agent 实例（封装所有组件） |
| 一行启动 | `python -c "from my_agent import Agent; Agent().run()"` |

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 门面模式 | createMiniDsh 封装所有复杂度 | dsh 的 `createApp` 工厂 |
| 开箱即用 | 内置工具 + 默认配置 | dsh 的默认 profile |
| 可下沉 | host/loop/log/registry 暴露底层 | 需要定制时不用重写 |
| 渐进构建 | 10 章逐步搭建，无推翻 | 每章都是前一章的增强 |
| 端到端可用 | CLI 能跑真实对话 | 不是玩具——是可用的 agent |

---

## 9. mini-dsh vs 真实 dsh

| 方面 | mini-dsh | 真实 dsh |
|---|---|---|
| 插件系统 | ✅ Plugin + PluginHost | ✅ Cordis 框架 |
| 可逆 effect | ✅ onDispose/effect | ✅ Cordis 的 effect |
| 类型化事件 | ✅ Serial + Waterfall | ✅ Cordis 的 typed events |
| Session Log | ✅ append-only + deriveMessages | ✅ 完整事件流 |
| Capability Seam | ✅ Seam 三角色 | ✅ ctx.fs / ctx.shell / ctx.llm |
| Agent Loop | ✅ Turn/Step | ✅ Turn/Step 状态机 |
| 工具管道 | ✅ Schema + 权限 | ✅ JSON Schema + 权限 + 并行 |
| LLM 适配器 | ✅ DeepSeek + SSE | ✅ 多 LLM 后端 |
| Profile/Bundle | ✅ 分层配置 | ✅ 完整 profile/bundle 系统 |
| 沙箱 | ⬜ 未实现 | ✅ Landlock + seccomp |
| Web UI | ⬜ 未实现 | ✅ React + Vite |
| Python SDK | ⬜ 未实现 | ✅ dsh-python |
| MCP | ⬜ 未实现 | ✅ MCP server |

mini-dsh 复刻了 dsh 的**核心架构理念**，省略了生产级功能（沙箱、UI、SDK、MCP）——这些是 Part 2 加分章节的内容。

---

## 10. 全部 10 章完成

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

mini-dsh 的 10 章旅程到此结束。你从零开始，用 TypeScript 渐进式复刻了 DeepSeek Harness 的核心架构——万物皆插件、可逆 effect、类型化事件、Session Log、Capability Seam、Agent Loop、工具管道、LLM 适配器、Profile/Bundle。每一章都是可运行的、有测试的、有文档的。

**接下来**：Part 2 加分章节（Python SDK 接入、mini MCP server、极简 Web UI）——如果你想继续。