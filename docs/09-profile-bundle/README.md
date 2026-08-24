# 第 9 章：Profile/Bundle（配置组合系统）

> **目标**：实现 dsh 的配置组合系统。**Profile** 定义一组插件 + 配置值（如 dev = mock LLM + 调试日志）。**Bundle** 分层叠加（base → profile → CLI overrides），任何配置行可被覆盖。换 bundle 就换环境——开发/生产/沙箱一行切换。
>
> 产出：`profile.ts`（Profile + Bundle + resolveConfig + bootBundle），扩展 `host.ts`（boot 自动拓扑排序），新增 16 个测试。

---

## 1. 设计动机：为什么需要 Profile/Bundle

### 1.1 前 8 章的痛点

前 8 章每次 boot 都手动列插件：

```ts
await host.boot([
  createSessionPlugin(),
  createToolRegistryPlugin(),
  createLlmPlugin(mock),
  createAgentLoopPlugin(),
])
```

三个问题：

1. **换环境要改代码**——dev 用 mock LLM，prod 用真实 DeepSeek，要 if/else
2. **配置散落**——maxSteps、model、apiKey 散在各处，没有统一管理
3. **无法覆盖**——想临时把 maxSteps 改成 3（CLI 参数），要改源码

### 1.2 心智模型：分层配置

你熟悉 Python 的分层配置：

```python
# Flask 的配置叠加
app.config.from_object('config.DefaultConfig')   # 基础
app.config.from_envvar('APP_CONFIG_FILE')         # 环境变量指向的文件
app.config['DEBUG'] = True                        # CLI/代码覆盖
```

dsh 的 Profile/Bundle 是同样的思路：

```
base profile（基础插件 + 默认配置）
  ↓ 叠加
dev/prod profile（环境特定插件 + 配置）
  ↓ 叠加
bundle overrides（CLI 参数 / 临时覆盖）
  ↓
最终配置
```

**任何配置行都可被覆盖**——这是 dsh 的承诺。

---

## 2. 两个概念

### 2.1 Profile —— 环境/角色

```ts
interface Profile {
  name: string
  plugins: readonly Plugin[]   // 这个 profile 启用的插件
  config: Config               // 这个 profile 的配置值
}
```

Profile 是一组插件 + 配置的集合，代表一个"环境"或"角色"：

```ts
const devProfile = defineProfile('dev', [
  createLlmPlugin(createMockLlm([...])),
], { 'llm.backend': 'mock' })

const prodProfile = defineProfile('prod', [
  createLlmPlugin(createDeepSeekLlm({ apiKey: process.env.DEEPSEEK_API_KEY! })),
], { 'llm.backend': 'deepseek', 'llm.model': 'deepseek-chat' })
```

### 2.2 Bundle —— 分层叠加

```ts
interface Bundle {
  name: string
  profiles: readonly string[]  // 按顺序叠加的 profile 名
  overrides: Config            // 额外覆盖（如 CLI args）
}
```

```ts
// 开发：base + dev
const devBundle = defineBundle('dev', ['base', 'dev'])

// 生产：base + prod + CLI 覆盖 maxSteps
const prodBundle = defineBundle('prod', ['base', 'prod'], { 'agent.maxSteps': 10 })
```

### 2.3 分层优先级

```
profiles[0].config → profiles[1].config → ... → bundle.overrides
低优先级 ────────────────────────────────────────→ 高优先级
```

**图示：配置叠加过程**

```
base profile config:
  { 'agent.maxSteps': 20, 'llm.timeout': 30 }

dev profile config:
  { 'llm.backend': 'mock', 'agent.maxSteps': 5 }  ← 覆盖 base 的 maxSteps

bundle overrides:
  { 'agent.maxSteps': 3 }  ← 再覆盖 dev 的

resolveConfig 结果：
  { 'agent.maxSteps': 3,    ← overrides 胜出
    'llm.timeout': 30,      ← base 的，没被覆盖
    'llm.backend': 'mock' } ← dev 的
```

同 key 后覆盖前。这是"任何配置行可被覆盖"的实现。

---

## 3. 扁平 Config

```ts
type Config = Record<string, unknown>
// { 'agent.maxSteps': 20, 'llm.model': 'deepseek-chat', 'llm.apiKey': 'sk-...' }
```

用**扁平 dot-notation key**，不用嵌套对象。原因：
- **patch 简单**：`Object.assign(result, layer.config)`，逐 key 后覆盖前
- **可预测**：`{ 'a.b': 1 }` 叠加 `{ 'a.b': 2 }` → `{ 'a.b': 2 }`，没有"深合并"的歧义
- **CLI 友好**：`--agent.maxSteps=3` 直接对应一个 key

如果用嵌套对象，深合并会引入"数组是替换还是拼接？"等歧义。扁平 key 避免这一切。

---

## 4. bootBundle

```ts
async function bootBundle(host, profileMap, bundle): Promise<void>
```

1. `resolveConfig` → 叠加所有 profile config + overrides → 最终 Config
2. `resolvePlugins` → 合并所有 profile plugins（去重）
3. 先 provide Config 到 ctx（`ConfigKey`），再 boot 所有插件
4. 插件可通过 `ctx.consume(ConfigKey)` 读最终配置

```ts
await bootBundle(host, profiles, devBundle)
const config = host.ctx.consume(ConfigKey)
console.log(config['agent.maxSteps'])  // 20（base）或 10（overrides）
```

---

## 5. host.boot 拓扑排序（第 9 章扩展）

第 1 章的 `host.boot` 按数组顺序安装，要求调用者排好依赖顺序。第 9 章扩展为**自动拓扑排序**：

```ts
async boot(plugins: readonly Plugin[]): Promise<void> {
  const sorted = this.topoSort(plugins)  // 按 requires 重排
  for (const p of sorted) await this.mount(p)
}
```

这样 `bootBundle` 合并多 profile 的插件时不用手动排序——`core/agent-loop` 依赖 `seam:llm`，即使 agent-loop 在列表里排在 llm 前面，boot 也会先装 llm。

**向后兼容**：已有测试都按正确顺序传，拓扑排序后顺序不变。

---

## 6. 完整示例

```ts
// ---- 定义 profiles ----
const profiles = {
  base: defineProfile('base', [
    createSessionPlugin(),
    createToolRegistryPlugin(),
    createAgentLoopPlugin(),
  ], { 'agent.maxSteps': 20 }),

  dev: defineProfile('dev', [
    createLlmPlugin(createMockLlm([{ content: 'mock reply' }])),
  ], { 'llm.backend': 'mock' }),

  prod: defineProfile('prod', [
    createLlmPlugin(createDeepSeekLlm({ apiKey: process.env.DEEPSEEK_API_KEY! })),
  ], { 'llm.backend': 'deepseek', 'llm.model': 'deepseek-chat' }),
}

// ---- 开发环境 ----
const hostDev = new PluginHost()
await bootBundle(hostDev, profiles, defineBundle('dev', ['base', 'dev']))
const replyDev = await hostDev.ctx.consume(AgentLoopKey).turn('hi')
// → 'mock reply'

// ---- 生产环境（CLI 覆盖 maxSteps）----
const hostProd = new PluginHost()
await bootBundle(hostProd, profiles,
  defineBundle('prod', ['base', 'prod'], { 'agent.maxSteps': 10 }))
const replyProd = await hostProd.ctx.consume(AgentLoopKey).turn('hi')
// → 真实 DeepSeek 回复
```

**换 bundle 就换环境**——dev/prod/sandbox 一行切换，配置自动叠加。

---

## 7. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| Profile | `@dataclass class DevProfile: plugins=...; config=...` |
| Bundle | 分层配置：`defaults < env < user < CLI` |
| resolveConfig | `ChainMap(dict1, dict2, dict3)` 合并 |
| 扁平 dot-notation key | `config['agent.max_steps']` 而非 `config['agent']['max_steps']` |
| overrides | `argparse` 的 CLI 参数覆盖配置文件 |
| 拓扑排序 | `graphlib.TopologicalSorter` |

---

## 8. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例（16 个）：
- **resolveConfig**：单 profile、多 profile 叠加后覆盖前、overrides 最后覆盖、三层覆盖
- **resolvePlugins**：多 profile 合并、同名去重保留第一个
- **bootBundle**：config 可从 ctx 读、插件能读 config
- **端到端**：dev vs prod bundle 不同 LLM、CLI overrides 覆盖 profile 配置

---

## 9. 常见陷阱与 FAQ

### Q1: 为什么用扁平 key 而非嵌套对象？

深合并有歧义——数组是替换还是拼接？嵌套对象是浅合并还是深合并？扁平 key 逐 key 后覆盖前，无歧义。且 CLI 友好（`--agent.maxSteps=3` 直接对应一个 key）。

### Q2: 两个 profile 注册了同名插件会怎样？

`resolvePlugins` 去重——**保留第一个**（先列的 profile 里的）。后列的 profile 里的同名插件被丢弃。这让 base profile 的插件不会被 dev profile 意外覆盖。

### Q3: overrides 能覆盖插件列表吗？

不能——overrides 只覆盖 config。插件列表由 profiles 的 plugins 合并决定。如果你想换插件（如 mock LLM → 真实 LLM），用不同 profile，不是 overrides。

### Q4: 拓扑排序对已有测试有影响吗？

没有。已有测试都按正确顺序传插件，拓扑排序后顺序不变。拓扑排序只在顺序不满足依赖时才重排。

### Q5: ConfigKey 什么时候 provide？

`bootBundle` 在 boot 所有插件**之前**先 provide ConfigKey。这样任何插件的 install 里都能 `ctx.consume(ConfigKey)` 读到最终配置。

---

## 10. 练习（可选）

1. **加 sandbox profile**：定义一个 sandbox profile，用只读 FS + 受限工具权限。bootBundle 后验证工具权限生效。

2. **配置驱动插件**：写一个插件，install 时读 `ConfigKey` 的 `agent.maxSteps`，用它创建 AgentLoop（而非硬编码 20）。

3. **思考**：为什么用扁平 key 而非嵌套对象？
   > 答：深合并有歧义——数组是替换还是拼接？嵌套对象是浅合并还是深合并？扁平 key 逐 key 后覆盖前，无歧义。

---

## 11. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 配置组合 | Profile + Bundle | dsh 的 profile/bundle 系统 |
| 分层覆盖 | resolveConfig 逐 key 后覆盖前 | "any config line can be overridden" |
| 声明式环境 | defineProfile/defineBundle | 换 bundle 换环境 |
| 扁平配置 | dot-notation key | 简单可预测 |
| 拓扑排序 | host.boot 自动排 | 调用者不用手动排 |

---

## 12. 下一章预告

**第 10 章：整合**——把 1-9 章串成完整 mini-dsh。写一个 `createMiniDsh()` 工厂函数，一行启动完整 agent。加一个 CLI 入口，能跑真实对话。
