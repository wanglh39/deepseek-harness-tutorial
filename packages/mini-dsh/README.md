# @tutorial/mini-dsh

mini DeepSeek Harness —— 渐进式复刻 dsh 的核心架构。

## 当前进度

| 章 | 状态 | 内容 | 测试 |
|---|---|---|---|
| 01 万物皆插件 | ✅ | Plugin 契约 + PluginHost + 插件树 + 子树回滚 + 拓扑序 | 16 |
| 02 可逆 effect | ✅ | onDispose/effect/effectAsync + 事务性 mount | 10 |
| 03 类型化事件 | ✅ | SerialBus + WaterfallBus（洋葱模型）+ 事件可逆 | 13 |
| 04 Session Log | ✅ | append-only 日志 + deriveMessages + fork + session 插件 | 18 |
| 05 Capability Seam | ✅ | Seam 三角色 + provideSeam/useSeam/onSeamChange + fs-seam 示例 | 12 |
| 06 Agent Loop | ✅ | Turn/Step 对话流 + LLM seam + ToolRegistry + 事件驱动 | 12 |
| 07 工具管道 | ✅ | JSON Schema 验证 + 权限控制 + 结果格式化 + executeCall | 26 |
| 08 LLM 适配器 | ✅ | DeepSeek API + SSE 流式 + 格式转换 + 重试 | 26 |
| 09 Profile/Bundle | ✅ | Profile + Bundle + 分层配置叠加 + bootBundle + 拓扑排序 | 16 |
| 10 整合 | ✅ | createMiniDsh 工厂 + 内置工具 + CLI 入口 + 端到端测试 | 14 |
| 11 Python SDK | ✅ | HTTP server 插件 + Python SDK（零依赖） | 8 |
| 12 MCP Server | ✅ | JSON-RPC over stdio + handleMcpRequest 纯函数 | 12 |
| 13 Web UI | ✅ | 单 HTML 文件（原生 JS + fetch + 暗色主题） | — |

**累计：184 个测试通过**（12 章 / 13 个测试文件）✅ Part 1 + Part 2 全部完成

## 文件结构

| 文件 | 职责 | 章 |
|---|---|---|
| `src/core/disposable.ts` | Disposable 接口 + DisposableScope | 01 |
| `src/core/context.ts` | Context（服务注册 + 事件 + seam + effect + scope 栈） | 01-05 |
| `src/core/plugin.ts` | Plugin 契约（带 requires 依赖声明） | 01 |
| `src/core/host.ts` | PluginHost（拓扑安装 + 子树回滚 + 事务性 + boot 拓扑排序） | 01-02,09 |
| `src/core/event-bus.ts` | SerialBus + WaterfallBus + EventBus | 03 |
| `src/core/session-log.ts` | SessionLog + deriveMessages + fork | 04 |
| `src/core/session.ts` | SessionLogKey + createSessionPlugin | 04 |
| `src/core/seam.ts` | Seam + defineSeam + SeamChangeHandler | 05 |
| `src/seams/fs-seam.ts` | FileSystem 示例（三角色完整展示） | 05 |
| `src/seams/llm-seam.ts` | LLM 后端 seam + mock provider | 06-07 |
| `src/core/tool-registry.ts` | Tool + ToolRegistry + executeCall + 权限 | 06-07 |
| `src/core/agent-loop.ts` | AgentLoop（turn/step 循环）+ 插件 | 06 |
| `src/core/json-schema.ts` | 极简 JSON Schema 验证器 | 07 |
| `src/seams/sse-parser.ts` | SSE 流解析器 | 08 |
| `src/seams/deepseek-llm.ts` | DeepSeek API provider + 格式转换 + 重试 | 08 |
| `src/core/profile.ts` | Profile + Bundle + resolveConfig + bootBundle | 09 |
| `src/core/mini-dsh.ts` | createMiniDsh 工厂 + 内置工具（calc/echo/fs） | 10 |
| `src/cli.ts` | CLI 入口（readline + --mock） | 10 |
| `src/plugins/http-server.ts` | HTTP server 插件（REST API） | 11 |
| `src/plugins/mcp-server.ts` | MCP server 插件（JSON-RPC over stdio） | 12 |

## 运行

```sh
pnpm --filter @tutorial/mini-dsh test          # 全部测试
pnpm --filter @tutorial/mini-dsh cli            # CLI（需 DEEPSEEK_API_KEY）
pnpm --filter @tutorial/mini-dsh cli -- --mock  # CLI（mock LLM）
```
