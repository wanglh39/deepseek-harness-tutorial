# 全局架构总览

> 本文是一张"地图"：13 章代码如何拼成完整系统，数据如何在层与层之间流动。
> 建议在开始第 01 章之前先读一遍本文建立全局印象，学完各章后再回来对照。

---

## 一、分层堆栈：13 章从下到上

mini-dsh 采用**严格分层**架构——上层只能依赖下层，不允许反向依赖。
这正是 dsh "万物皆插件" 的体现：没有特权核心，每一层都是对下层的组合与扩展。

```
┌───────────────────────────────────────────────────────────┐
│  扩展层 · Part 2（Ch 11-13）                               │
│  ┌─────────────┐ ┌─────────────┐ ┌─────────────┐          │
│  │ Ch11 Python │ │ Ch12 MCP    │ │ Ch13 Web UI │          │
│  │ SDK + HTTP  │ │ Server      │ │ 单文件聊天   │          │
│  └──────┬──────┘ └──────┬──────┘ └──────┬──────┘          │
│         └────────────────┴───────────────┘                │
│                    mount 到 ↓                              │
├───────────────────────────────────────────────────────────┤
│  Layer 9 · 整合（Ch 10）                                    │
│  createMiniDsh() · CLI · 内置工具(read_file/write_file)    │
├───────────────────────────────────────────────────────────┤
│  Layer 8 · 配置组合（Ch 09）                                │
│  Profile → Bundle → bootBundle() · host.boot() 拓扑排序     │
├───────────────────────────────────────────────────────────┤
│  Layer 7 · LLM 适配（Ch 08）                                │
│  DeepSeekLlm 适配器 · SSE Parser · 指数重试                 │
├───────────────────────────────────────────────────────────┤
│  Layer 6 · 工具管道（Ch 07）                                │
│  JSON Schema 验证 → 权限检查 → executeCall 统一入口          │
├───────────────────────────────────────────────────────────┤
│  Layer 5 · Agent Loop（Ch 06）                              │
│  Turn(多轮) → Step(单步) → LLM Seam → ToolRegistry          │
├───────────────────────────────────────────────────────────┤
│  Layer 4 · 能力缝隙（Ch 05）                                │
│  Seam<T> 三角色 · provideSeam / useSeam / onSeamChange      │
├───────────────────────────────────────────────────────────┤
│  Layer 3 · 真相源（Ch 04）                                  │
│  SessionLog(append-only) → deriveMessages → fork            │
├───────────────────────────────────────────────────────────┤
│  Layer 2 · 事件总线（Ch 03）                                │
│  SerialBus(顺序广播) + WaterfallBus(洋葱模型)               │
├───────────────────────────────────────────────────────────┤
│  Layer 1 · 插件框架（Ch 01-02）                             │
│  Disposable → Context → Plugin → PluginHost → effect        │
├───────────────────────────────────────────────────────────┤
│  Layer 0 · 基础（Ch 01）                                    │
│  Disposable 接口 · onDispose 回滚契约                       │
└───────────────────────────────────────────────────────────┘
```

### 分层规则

| 规则 | 说明 |
|---|---|
| **单向依赖** | Layer N 只能 import Layer N-1 及以下的模块 |
| **零运行时依赖** | 所有层只用 TypeScript 标准库，不引入 npm 包 |
| **可独立测试** | 每层有独立测试文件，mock 下层即可测本层 |
| **增量累积** | 后面的章不修改前面的代码，只在其上扩展 |

---

## 二、模块依赖图：谁 import 谁

```
mini-dsh/src/
│
├── core/
│   ├── disposable.ts      ← Layer 0  (无依赖)
│   ├── context.ts         ← Layer 1  (依赖 disposable)
│   ├── plugin.ts          ← Layer 1  (依赖 context)
│   ├── host.ts            ← Layer 1  (依赖 plugin, context)
│   ├── event-bus.ts       ← Layer 2  (依赖 context)
│   ├── session-log.ts     ← Layer 3  (依赖 disposable)
│   ├── session.ts         ← Layer 3  (依赖 session-log)
│   ├── seam.ts            ← Layer 4  (依赖 context, event-bus)
│   ├── tool-registry.ts   ← Layer 6  (依赖 seam, session-log, json-schema)
│   ├── agent-loop.ts      ← Layer 5  (依赖 seam, session, tool-registry, event-bus)
│   ├── json-schema.ts     ← Layer 6  (无依赖，纯函数)
│   ├── profile.ts         ← Layer 8  (依赖 host, plugin)
│   └── mini-dsh.ts        ← Layer 9  (依赖 host, agent-loop, 所有 seams, 内置工具)
│
├── seams/
│   ├── fs-seam.ts         ← Layer 4  (依赖 seam)
│   ├── llm-seam.ts        ← Layer 5  (依赖 seam, session-log)
│   ├── sse-parser.ts      ← Layer 7  (无依赖，纯函数)
│   └── deepseek-llm.ts    ← Layer 7  (依赖 llm-seam, sse-parser)
│
├── plugins/
│   ├── http-server.ts     ← 扩展层   (依赖 plugin, context)
│   └── mcp-server.ts      ← 扩展层   (依赖 plugin, tool-registry)
│
├── cli.ts                 ← Layer 9  (依赖 mini-dsh, profile)
└── index.ts               ← 包入口   (re-export 全部)
```

> **注意**：`agent-loop.ts`（Layer 5）和 `tool-registry.ts`（Layer 6）在编号上 5 < 6，
> 但 `agent-loop` 依赖 `tool-registry`。这是因为工具管道是 agent loop 的"子组件"，
> 分成两章是为了教学节奏——先讲对话骨架（Ch 06），再讲工具细节（Ch 07）。
> 代码依赖上 Ch 07 的 `json-schema.ts` 是纯函数无依赖，`tool-registry.ts` 同时被两者使用。

---

## 三、运行时数据流：一条消息的旅程

以用户输入 `"帮我读 package.json"` 为例，追踪数据如何在各层流动：

```
用户终端输入: "帮我读 package.json"
    │
    ▼
┌─────────────────────────────────────────────────────┐
│  cli.ts (Ch 10)                                      │
│  解析命令行参数 → 选择 profile → 读取 API key         │
└──────────────────────┬──────────────────────────────┘
                        ▼
┌─────────────────────────────────────────────────────┐
│  bootBundle() (Ch 09)                                │
│  Profile 配置 → 合并插件列表 → DFS 拓扑排序            │
│  产出: [fsPlugin, llmPlugin, toolPlugin, ...]        │
└──────────────────────┬──────────────────────────────┘
                        ▼
┌─────────────────────────────────────────────────────┐
│  host.boot(plugins) (Ch 01-02)                       │
│  逐个 mount:                                         │
│    · fsPlugin  → provideSeam('fs', fsSeam)           │
│    · llmPlugin → provideSeam('llm', deepSeekLlm)     │
│    · toolPlugin → 注册 read_file/write_file 工具      │
│  产出: host (含完整 context)                          │
└──────────────────────┬──────────────────────────────┘
                        ▼
┌─────────────────────────────────────────────────────┐
│  agentLoop.run(session, "帮我读 package.json") (Ch06)│
│                                                      │
│  ┌─── Step 1 ─────────────────────────────────────┐  │
│  │                                                 │  │
│  │  sessionLog.append(user: "帮我读...")  (Ch 04)  │  │
│  │         │                                       │  │
│  │         ▼                                       │  │
│  │  messages = sessionLog.deriveMessages() (Ch 04) │  │
│  │         │                                       │  │
│  │         ▼                                       │  │
│  │  llmSeam.chat(messages) ────────────── (Ch 05)  │  │
│  │         │                                       │  │
│  │         ▼  (seam 路由到真实适配器)               │  │
│  │  DeepSeekLlm.chat() ───────────────── (Ch 08)   │  │
│  │         │                                       │  │
│  │         ├─▶ POST /v1/chat/completions           │  │
│  │         │   (stream=true, SSE)                  │  │
│  │         │                                       │  │
│  │         ▼                                       │  │
│  │  sseParser.parse(chunk) ───────────── (Ch 08)   │  │
│  │  产出: {content: "", toolCalls: [read_file]}    │  │
│  │         │                                       │  │
│  │         ▼                                       │  │
│  │  sessionLog.append(assistant: tool_call)(Ch 04) │  │
│  └─────────┼────────────────────────────────────────┘  │
│            │                                          │
│  ┌─── 工具执行 ───┐                                   │
│  │                 │                                   │
│  │  toolRegistry.executeCall(                        │
│  │    "read_file",                                  │
│  │    {path: "package.json"}                        │
│  │  ) ───────────────────────────────── (Ch 07)     │
│  │    │                                              │
│  │    ├─ 1. JSON Schema 验证参数  (Ch 07)           │
│  │    ├─ 2. 权限检查 (auto-approve)  (Ch 07)        │
│  │    ├─ 3. fire 'tool:before' 事件 (Ch 03)         │
│  │    ├─ 4. fsSeam.readFile()      (Ch 05)          │
│  │    ├─ 5. fire 'tool:after' 事件 (Ch 03)          │
│  │    └─ 产出: "{ \"name\": \"mini-dsh\" ... }"     │
│  │         │                                        │
│  │         ▼                                        │
│  │  sessionLog.append(toolResult)      (Ch 04)      │
│  └─────────┼────────────────────────────────────────┘  │
│            │                                          │
│  ┌─── Step 2 ─────────────────────────────────────┐  │
│  │  messages = sessionLog.deriveMessages() (Ch 04) │  │
│  │  (现在 messages 包含工具结果)                     │  │
│  │         │                                       │  │
│  │         ▼                                       │  │
│  │  llmSeam.chat(messages) ────────────── (Ch 05)  │  │
│  │  产出: {content: "package.json 的内容是..."}    │  │
│  │         │                                       │  │
│  │         ▼                                       │  │
│  │  sessionLog.append(assistant: final)  (Ch 04)   │  │
│  └─────────────────────────────────────────────────┘  │
│                                                      │
│  Turn 结束 (无更多 tool_calls)                        │
└──────────────────────┬──────────────────────────────┘
                        ▼
终端输出: "package.json 的内容是..."
```

---

## 四、插件洋葱模型：三层包裹

dsh 的精髓在于**插件像洋葱一样层层包裹**，每一层都可以拦截和增强行为。
这是通过 `WaterfallBus`（Ch 03）的洋葱模型实现的：

```
                    ┌─────────────────┐
                    │   核心行为       │
                    │  (如 llm.chat)  │
                    └────────┬────────┘
                             │
              ┌──────────────┼──────────────┐
              │     插件 C: 日志记录         │  ← 最外层
              │  (before: 记录开始时间)      │
              │  (after: 记录耗时)           │
              └──────────────┬──────────────┘
                             │
              ┌──────────────┼──────────────┐
              │     插件 B: 限流             │
              │  (before: 检查速率)          │
              │  (after: 更新计数)           │
              └──────────────┬──────────────┘
                             │
              ┌──────────────┼──────────────┐
              │     插件 A: 缓存             │  ← 最内层
              │  (before: 查缓存)            │
              │  (after: 写缓存)             │
              └──────────────┬──────────────┘
                             │
                    ┌────────▼────────┐
                    │   实际执行       │
                    └─────────────────┘
```

**执行顺序**：C.before → B.before → A.before → 实际执行 → A.after → B.after → C.after

这就是 `WaterfallBus` 的 `dispatch(context, next)` 模式——
每个监听器收到一个 `next` 函数，调用它才继续向内层走。
和 Koa 的洋葱模型、Express middleware 链是同一思想。

---

## 五、Seam 三角色：定义 / 提供 / 消费

Capability Seam（Ch 05）是 mini-dsh 的可替换性核心。
每个能力（如文件读写、LLM 调用）都有三个角色：

```
    ┌──────────────────────────────────────────┐
    │          Seam<T> 定义 (Ch 05)             │
    │  "我需要一个满足 T 接口的能力"             │
    │  例: Seam<FsSeam>("fs")                  │
    └──────────────────────────────────────────┘
           │                          │
     provideSeam              useSeam
     (提供者)                  (消费者)
           │                          │
           ▼                          ▼
    ┌──────────────┐          ┌──────────────┐
    │  Provider    │          │  Consumer    │
    │  (插件 A)    │          │  (插件 B)    │
    │              │          │              │
    │  实现真正的  │          │  调用 seam   │
    │  readFile()  │          │  来读文件    │
    │  writeFile() │          │  (不关心谁   │
    │              │          │   提供的)    │
    └──────────────┘          └──────────────┘
           │                          │
           └──────────┬───────────────┘
                      ▼
              ┌──────────────┐
              │  onSeamChange │
              │  (策略事件)   │
              │              │
              │  提供者切换时 │
              │  消费者收到   │
              │  通知，可重连 │
              └──────────────┘
```

**为什么这样设计？**

- **消费者不绑定具体实现**：agent loop 只依赖 `LlmSeam` 接口，不依赖 `DeepSeekLlm`
- **提供者可替换**：测试时 mock 一个假 LLM，生产时换真实 API
- **热切换**：运行中替换提供者（如 LLM 降级），消费者通过 `onSeamChange` 自动适配

---

## 六、Session Log：事件溯源

Session Log（Ch 04）是整个系统的**唯一真相源**。
所有对话内容都以事件形式 append 到 log，任何视图都从 log 派生：

```
    SessionLog (append-only)
    ┌─────────────────────────────────────────┐
    │  [0] {type: "user",      content: "..."} │
    │  [1] {type: "assistant", content: "..."} │
    │  [2] {type: "tool_call", name: "read"}   │
    │  [3] {type: "tool_result", content: "..."}│
    │  [4] {type: "assistant", content: "..."} │
    │  [5] {type: "user",      content: "..."} │  ← 只追加，不修改
    └─────────────────────────────────────────┘
           │
           ├─▶ deriveMessages()  → DeepSeek API 格式的消息数组
           ├─▶ fork()            → 分支出新 session（不污染原 log）
           └─▶ subscribe()       → 实时监听新事件（UI 刷新用）
```

**心智模型**：Session Log 是"账本"，`deriveMessages` 是"出报表"。
你永远不擦账本，只往上加条目。想看当前状态？从原始条目重新算。

---

## 七、章节依赖速查表

| 章 | 依赖的前置章 | 被谁依赖 |
|---|---|---|
| 00 TS 速通 | 无 | 全部（语言基础） |
| 01 万物皆插件 | 00 | 02, 03, 05, 09 |
| 02 可逆 effect | 01 | 09（事务性 boot） |
| 03 类型化事件 | 01 | 05, 06, 07 |
| 04 Session Log | 01 | 06, 07 |
| 05 Capability Seam | 01, 03 | 06, 07, 08 |
| 06 Agent Loop | 03, 04, 05 | 10 |
| 07 工具管道 | 03, 04, 05 | 06（运行时）, 10 |
| 08 LLM 适配器 | 05 | 10 |
| 09 Profile/Bundle | 01, 02 | 10 |
| 10 整合 | 01-09 全部 | 11, 12, 13 |
| 11 Python SDK | 10 | 无 |
| 12 MCP Server | 07, 10 | 无 |
| 13 Web UI | 10 | 无 |

> **建议学习顺序**：00 → 01 → 02 → 03 → 04 → 05 → 06 → 07 → 08 → 09 → 10 → (11/12/13 任选)
>
> 其中 06 和 07 可以互换——先看 07 工具管道再回头看 06 agent loop 也行，
> 但默认顺序（先 06 再 07）更符合"先骨架后细节"的教学节奏。

---

## 八、测试分布

```
packages/mini-dsh/test/
├── disposable.test.ts        ← 01  (16 tests)
├── reversible-effect.test.ts ← 02  (10 tests)
├── event-bus.test.ts         ← 03  (13 tests)
├── session-log.test.ts       ← 04  (18 tests)
├── seam.test.ts              ← 05  (12 tests)
├── agent-loop.test.ts        ← 06  (12 tests)
├── tool-pipeline.test.ts     ← 07  (26 tests)
├── llm-adapter.test.ts       ← 08  (26 tests)
├── profile-bundle.test.ts    ← 09  (16 tests)
├── integration.test.ts       ← 10  (14 tests)
├── python-sdk.test.ts        ← 11  ( 8 tests)
├── mcp-server.test.ts        ← 12  (12 tests)
└── web-ui.test.ts            ← 13  (  ? tests)
                               合计 184+ tests
```

每个测试文件只测本层逻辑，下层通过 mock 或 fake 替换。
例如 `agent-loop.test.ts` 用 mock LlmSeam，不真正调用 API。

---

## 九、和真实 dsh 的对应关系

| mini-dsh 概念 | dsh 对应 | 缩放程度 |
|---|---|---|
| `Disposable` | Cordis `Disposable` | 1:1（接口完全一致） |
| `Context` | Cordis `Context` | 简化版（去掉一些高级特性） |
| `PluginHost` | dsh `PluginHost` | 简化版（无 hot reload） |
| `Seam<T>` | dsh `Seam` | 1:1（核心三角色一致） |
| `SessionLog` | dsh `SessionLog` | 简化版（无序列化/持久化） |
| `AgentLoop` | dsh `AgentLoop` | 大幅简化（无并发、无中断恢复） |
| `Profile/Bundle` | dsh `Profile/Bundle` | 简化版（无 YAML 加载） |
| `DeepSeekLlm` | dsh `DeepSeekAdapter` | 简化版（无 function calling 的高级格式） |

> mini-dsh 是 dsh 的"骨架"——保留了所有核心设计模式，去掉了生产级特性。
> 理解 mini-dsh 后，读 dsh 源码会非常顺畅，因为架构完全对应。

---

## 十、一句话总结

```
                    ┌─────────────────────┐
                    │   你要学的全部      │
                    └─────────┬───────────┘
                              │
          ┌───────────────────┼───────────────────┐
          │                   │                   │
    "万物皆插件"        "事件驱动"          "可替换 Seam"
    (Ch 01-02)         (Ch 03-04)         (Ch 05)
          │                   │                   │
          └───────────┬───────┴───────────────────┘
                      │
                "组合成 Agent"
                (Ch 06-10)
                      │
                "扩展接入"
                (Ch 11-13)
```

**核心记忆口诀**：
> **插件是砖，事件是砂浆，Seam 是插槽，Session Log 是图纸，Profile 是施工方案。**
> 砖块（插件）通过砂浆（事件）粘合，插入插槽（Seam）形成可替换结构，
> 所有施工记录在图纸（Session Log）上，按施工方案（Profile）组装成楼。