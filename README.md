# DeepSeek Harness 教学项目（mini-dsh）

> 📖 **[在线教学书](https://wanglh39.github.io/deepseek-harness-tutorial/)** — 可浏览全部 14 章文档

通过**渐进式文档 + 可运行代码**，学习 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的设计理念。

> 本项目不追求 1:1 复刻 dsh，而是提炼其核心设计思想，用最小的可运行代码让你"边造边学"。

## dsh 的核心设计理念

| 理念 | 一句话 |
|---|---|
| **万物皆插件** | 没有特权核心，模型适配器、工具表、会话日志、agent loop 本身都是插件 |
| **Cordis 框架** | 插件向共享 context 贡献 services / typed events / reversible effects |
| **Session Log 是真相源** | append-only 事件流，"模型可见即已记录" |
| **Capability Seam** | 每个可替换能力有 定义/提供者/消费者 三角色 |
| **事件驱动扩展** | Session 事件(持久) / Agent 事件(实时) / Capability 事件(策略) |
| **Turn/Step 对话流** | turn = 多个 step，step = 一次模型请求 + 工具调用 |
| **Profile/Bundle 组合** | 分层 patch，任何配置行都可被覆盖 |

## 学习路线

### Part 0：TypeScript 速通（前置）
> 你没系统学过 TS。这里用一个"事件总线 + 插件注册"的可运行 demo，串讲 TS 核心，**同时它就是 harness 雏形**。

- 📄 文档：[`docs/00-ts-primer/README.md`](docs/00-ts-primer/README.md)
- 💻 代码：`packages/ts-primer/`

### Part 1：渐进式造 mini-harness（10 章）
> 每章一个理念 + 完整可运行代码 + 测试。抄写 → 跑测试 → 读文档理解。

| 章 | 理念 | 产出 |
|---|---|---|
| 01 | 万物皆插件 | plugin registry + shared context |
| 02 | 可逆 effect | 注册即 effect，卸载自动回滚 |
| 03 | 类型化事件 | typed event bus |
| 04 | Session Log | append-only 真相源 + deriveMessages |
| 05 | Capability Seam | 定义/提供者/消费者三角色 |
| 06 | Agent Loop | turn/step 流转 + waterfall 事件 |
| 07 | 工具管道 | tools registry + pre/execute/post |
| 08 | LLM 适配器 | adapter seam + 流式 |
| 09 | Profile/Bundle | 配置驱动的插件组合 |
| 10 | 整合 | 可跑真对话的 mini-dsh |

### Part 2：加分章节（3 章）

| 章 | 内容 |
|---|---|
| 11 | Python SDK 接入（JSON-RPC 接入 mini-harness） |
| 12 | mini MCP server 接入（agent 通信协议） |
| 13 | 极简 Web UI（React + Vite 聊天界面） |

## 如何使用

```sh
pnpm install          # 安装依赖
pnpm test             # 跑所有测试
pnpm --filter ts-primer exec tsx src/demo.ts   # 跑 Part 0 demo
```

## 技术栈

- **语言**：TypeScript（主体）、Python（第 11 章 SDK 接入）
- **工具链**：pnpm workspace、vitest、tsx
- **LLM**：接真实 DeepSeek API（Part 1 第 8 章起）

## 说明

- TS 生态惯例是 **camelCase**，dsh 也用 camelCase，本项目遵循以贴近真实项目
- 代码含详细中文注释（教学用），真实工程中注释会更精简
- 每章代码增量累积，第 10 章组装出完整 mini-dsh