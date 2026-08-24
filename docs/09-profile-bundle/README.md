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

### 1.2 心智模型：施工方案

把 Profile 想象成"施工图纸"，Bundle 想象成"施工方案"：

```
Profile（图纸）：
  base 图纸    = 地基 + 水电（核心插件 + 默认配置）
  dev 图纸     = 简装修 + 测试家具（mock LLM + 调试配置）
  prod 图纸    = 精装修 + 真家具（真实 LLM + 生产配置）

Bundle（施工方案）：
  选哪些图纸叠加 + 最后微调（overrides）
  
  dev 方案  = base + dev
  prod 方案 = base + prod + CLI 微调
```

换 bundle 就是换施工方案——同一套图纸，不同组合出不同结果。

### 1.3 你熟悉 Python 的分层配置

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

### 1.4 为什么不用 if/else？

```ts
// ❌ 命令式：换环境改代码
const llm = env === 'dev' ? mockLlm : realLlm
const maxSteps = env === 'dev' ? 5 : 20
await host.boot([..., createLlmPlugin(llm), ...])

// ✅ 声明式：换 bundle 不改代码
await bootBundle(host, profiles, devBundle)  // 或 prodBundle
```

声明式的好处：
- 配置和代码分离——换环境只换 bundle，不改源码
- 可组合——base + dev + 临时覆盖 自由组合
- 可测试——测试用 dev bundle，生产用 prod bundle，同一套代码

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

Profile 不是最终配置——多个 profile 叠加 + overrides 才是最终配置（由 Bundle 决定）。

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

**图示：三层叠加的优先级**

```
优先级    来源              agent.maxSteps    llm.timeout    llm.backend
─────────────────────────────────────────────────────────────────────────
低       base profile       20                30             -
中       dev profile        5  ← 覆盖         -              mock
高       bundle overrides   3  ← 再覆盖       -              -
─────────────────────────────────────────────────────────────────────────
         最终结果           3                 30             mock
```

---

## 3. 扁平 Config

```ts
type Config = Record<string, unknown>
// { 'agent.maxSteps': 20, 'llm.model': 'deepseek-chat', 'llm.apiKey': 'sk-...' }
```

用**扁平 dot-notation key**，不用嵌套对象。原因：

| 方案 | 问题 |
|---|---|
| 扁平 key | ✅ patch 简单：`Object.assign(result, layer.config)`，逐 key 后覆盖前 |
| 扁平 key | ✅ 可预测：`{ 'a.b': 1 }` 叠加 `{ 'a.b': 2 }` → `{ 'a.b': 2 }` |
| 扁平 key | ✅ CLI 友好：`--agent.maxSteps=3` 直接对应一个 key |
| 嵌套对象 | ❌ 深合并歧义：数组是替换还是拼接？ |
| 嵌套对象 | ❌ 浅合并还是深合并？要定义策略 |

如果用嵌套对象，深合并会引入"数组是替换还是拼接？"等歧义。扁平 key 避免这一切。

```
扁平 key（mini-dsh 用的）：
  { 'agent.maxSteps': 20 }
  叠加 { 'agent.maxSteps': 5 }
  → { 'agent.maxSteps': 5 }  ← 简单覆盖

嵌套对象（不用的）：
  { agent: { maxSteps: 20, timeout: 30 } }
  叠加 { agent: { maxSteps: 5 } }
  → 深合并？{ agent: { maxSteps: 5, timeout: 30 } }
  → 浅合并？{ agent: { maxSteps: 5 } }  ← timeout 丢了！
  → 哪个对？要定义策略，增加复杂度
```

---

## 4. 代码逐行讲解

### 4.1 `resolveConfig` —— 配置叠加

```ts
export function resolveConfig(
  profileMap: Readonly<Record<string, Profile>>,
  bundle: Bundle,
): Config {
  const result: Config = {}
  for (const profileName of bundle.profiles) {
    const profile = profileMap[profileName]
    if (profile === undefined) {
      throw new Error(`Bundle "${bundle.name}" references unknown profile "${profileName}"`)
    }
    Object.assign(result, profile.config)  // 逐 profile 叠加
  }
  Object.assign(result, bundle.overrides)  // 最后叠加 overrides
  return result
}
```

- `Object.assign(result, profile.config)`——把 profile.config 的所有 key 复制到 result，同 key 覆盖
- 顺序就是优先级：先叠 base，再叠 dev，最后叠 overrides——后叠的覆盖先叠的
- `if (profile === undefined)`——bundle 引用了不存在的 profile 名时抛错，快速失败

### 4.2 `resolvePlugins` —— 插件合并去重

```ts
export function resolvePlugins(
  profileMap: Readonly<Record<string, Profile>>,
  bundle: Bundle,
): Plugin[] {
  const seen = new Set<string>()    // 已见插件名
  const result: Plugin[] = []
  for (const profileName of bundle.profiles) {
    const profile = profileMap[profileName]
    if (profile === undefined) {
      throw new Error(`Bundle "${bundle.name}" references unknown profile "${profileName}"`)
    }
    for (const plugin of profile.plugins) {
      if (!seen.has(plugin.name)) {   // 同名插件只保留第一个
        seen.add(plugin.name)
        result.push(plugin)
      }
    }
  }
  return result
}
```

- 去重按 `plugin.name`——同名插件只保留第一次出现的
- 为什么保留第一个？base profile 通常在前，它的核心插件不应被 dev profile 的同名插件意外覆盖
- `Set<string>`——O(1) 查重，比 `Array.includes` 快

### 4.3 `bootBundle` —— 解析 + boot

```ts
export async function bootBundle(
  host: PluginHost,
  profileMap: Readonly<Record<string, Profile>>,
  bundle: Bundle,
): Promise<void> {
  const config = resolveConfig(profileMap, bundle)     // 1. 解析最终配置
  const plugins = resolvePlugins(profileMap, bundle)    // 2. 解析最终插件列表

  // 3. 先 provide config（用内部插件，确保 config 在其他插件 install 前可用）
  const configPlugin = definePlugin('core/config', (ctx) => {
    ctx.provide(ConfigKey, config)
  })

  await host.boot([configPlugin, ...plugins])           // 4. boot
}
```

- 关键顺序：**先 provide Config，再 boot 其他插件**——这样任何插件的 install 里都能 `ctx.consume(ConfigKey)` 读到最终配置
- 用一个内部 `configPlugin` 来 provide——因为 `host.boot` 是逐个 mount 的，configPlugin 排在最前面保证最先安装
- `host.boot` 会自动拓扑排序（见 4.4），所以即使其他插件 requires 某些依赖，boot 也会正确排序

### 4.4 `host.boot` 拓扑排序（第 9 章扩展）

第 1 章的 `host.boot` 按数组顺序安装，要求调用者排好依赖顺序。第 9 章扩展为**自动拓扑排序**：

```ts
async boot(plugins: readonly Plugin[]): Promise<void> {
  const sorted = this.topoSort(plugins)  // 按 requires 重排
  for (const p of sorted) await this.mount(p)
}
```

#### 为什么需要拓扑排序？

`bootBundle` 合并多 profile 的插件时，顺序可能不满足依赖：

```
dev profile 的插件列表：
  [createLlmPlugin(mock)]              ← core/llm

base profile 的插件列表：
  [createSessionPlugin(),              ← core/session
   createToolRegistryPlugin(),         ← core/tools
   createAgentLoopPlugin()]            ← core/agent-loop (requires seam:llm)

合并后（dev profile 在前）：
  [core/llm, core/session, core/tools, core/agent-loop]

  碰巧顺序对的。但如果 prod profile 在前：
  [core/session, core/tools, core/agent-loop, core/llm]
                                    ↑ requires seam:llm
                                      但 core/llm 还没装！
```

拓扑排序自动把 `core/llm` 排到 `core/agent-loop` 前面，调用者不用手动排。

#### DFS 后序实现

```ts
private topoSort(plugins: readonly Plugin[]): Plugin[] {
  const byName = new Map(plugins.map((p) => [p.name, p]))
  const sorted: Plugin[] = []
  const visited = new Set<string>()    // 已完成访问
  const visiting = new Set<string>()   // 正在访问（用于检测环）

  const visit = (plugin: Plugin): void => {
    if (visited.has(plugin.name)) return       // 已完成，跳过
    if (visiting.has(plugin.name)) {           // 正在访问 → 循环依赖！
      throw new Error(`Circular plugin dependency detected at "${plugin.name}"`)
    }
    visiting.add(plugin.name)
    for (const dep of plugin.requires ?? []) {  // 先访问所有依赖
      const depPlugin = byName.get(dep)
      if (depPlugin !== undefined) visit(depPlugin)
    }
    visiting.delete(plugin.name)
    visited.add(plugin.name)
    sorted.push(plugin)                         // 依赖都访问完了，加入结果
  }

  for (const p of plugins) visit(p)
  return sorted
}
```

**图示：DFS 后序排序**

```
插件列表：[A(requires B), B(requires C), C]

visit(A):
  visiting = {A}
  A requires B → visit(B):
    visiting = {A, B}
    B requires C → visit(C):
      visiting = {A, B, C}
      C 无 requires
      sorted = [C]
      visited = {C}
    sorted = [C, B]
    visited = {C, B}
  sorted = [C, B, A]
  visited = {C, B, A}

最终顺序：[C, B, A]  ← 依赖在前，被依赖在后
```

- `visited`——已完成访问的插件，跳过避免重复
- `visiting`——当前 DFS 路径上的插件，如果再次遇到说明有环
- 环检测：A→B→A 会抛 `Circular plugin dependency`

**向后兼容**：已有测试都按正确顺序传，拓扑排序后顺序不变。

---

## 5. 完整示例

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

**图示：dev vs prod 的配置差异**

```
                    dev bundle              prod bundle
                    ['base', 'dev']         ['base', 'prod']
                        │                       │
          ┌─────────────┴───────────┐   ┌───────┴─────────────┐
          │                         │   │                     │
    base profile              dev profile              prod profile
    agent.maxSteps: 20        llm.backend: mock       llm.backend: deepseek
    (session, tools,          (mock LLM)              (real DeepSeek)
     agent-loop)
          │                         │   │                     │
          └─────────┬───────────────┘   └─────────┬───────────┘
                    │                               │
              最终配置                         最终配置
              maxSteps: 20                     maxSteps: 10 (overrides)
              backend: mock                    backend: deepseek
              LLM: mock                        LLM: real DeepSeek
```

---

## 6. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| Profile | `@dataclass class DevProfile: plugins=...; config=...` |
| Bundle | 分层配置：`defaults < env < user < CLI` |
| resolveConfig | `ChainMap(dict1, dict2, dict3)` 合并 |
| 扁平 dot-notation key | `config['agent.max_steps']` 而非 `config['agent']['max_steps']` |
| overrides | `argparse` 的 CLI 参数覆盖配置文件 |
| 拓扑排序 | `graphlib.TopologicalSorter` |
| DFS 后序 | `graphlib.TopologicalSorter.static_order()` |

Python 的类似模式：

```python
from collections import ChainMap

# 分层配置
defaults = {'max_steps': 20, 'timeout': 30}
dev_config = {'backend': 'mock', 'max_steps': 5}
cli_overrides = {'max_steps': 3}

# ChainMap 后面的优先级更高
config = ChainMap(cli_overrides, dev_config, defaults)
print(config['max_steps'])  # 3（cli_overrides 胜出）
print(config['timeout'])    # 30（defaults 的）
```

mini-dsh 的 `resolveConfig` 用 `Object.assign` 实现了类似 `ChainMap` 的效果——但展开成普通对象，不是链式查找。

---

## 7. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例（16 个）：

```
resolveConfig（4 个）：
  ├─ 单 profile：直接用 profile config
  ├─ 多 profile 叠加：后覆盖前
  ├─ overrides 最后覆盖
  └─ 三层覆盖：base → dev → overrides

resolvePlugins（3 个）：
  ├─ 多 profile 合并
  ├─ 同名去重保留第一个
  └─ 引用不存在的 profile 抛错

bootBundle（5 个）：
  ├─ config 可从 ctx 读
  ├─ 插件能读 config
  ├─ config 在插件 install 前可用
  ├─ 拓扑排序：依赖先装
  └─ 循环依赖抛错

端到端（4 个）：
  ├─ dev bundle → mock LLM
  ├─ prod bundle → 真实 LLM（mock fetch）
  ├─ CLI overrides 覆盖 profile 配置
  └─ 同名插件去重
```

---

## 8. 常见陷阱与 FAQ

### Q1: 为什么用扁平 key 而非嵌套对象？

深合并有歧义——数组是替换还是拼接？嵌套对象是浅合并还是深合并？扁平 key 逐 key 后覆盖前，无歧义。且 CLI 友好（`--agent.maxSteps=3` 直接对应一个 key）。

### Q2: 两个 profile 注册了同名插件会怎样？

`resolvePlugins` 去重——**保留第一个**（先列的 profile 里的）。后列的 profile 里的同名插件被丢弃。这让 base profile 的插件不会被 dev profile 意外覆盖。

```
base profile: [sessionPlugin(name='core/session')]
dev profile:  [sessionPlugin(name='core/session')]  ← 同名

resolvePlugins → 只保留 base 的那个
```

如果你想覆盖插件，用不同名字 + requires 声明依赖。

### Q3: overrides 能覆盖插件列表吗？

不能——overrides 只覆盖 config。插件列表由 profiles 的 plugins 合并决定。如果你想换插件（如 mock LLM → 真实 LLM），用不同 profile，不是 overrides。

```
overrides 能做的：  { 'agent.maxSteps': 3 }  ← 改配置值
overrides 不能做的：换掉 LLM 插件            ← 要换 profile
```

### Q4: 拓扑排序对已有测试有影响吗？

没有。已有测试都按正确顺序传插件，拓扑排序后顺序不变。拓扑排序只在顺序不满足依赖时才重排。

### Q5: ConfigKey 什么时候 provide？

`bootBundle` 在 boot 所有插件**之前**先 provide ConfigKey。这样任何插件的 install 里都能 `ctx.consume(ConfigKey)` 读到最终配置。

```
bootBundle 执行顺序：
  1. resolveConfig → 最终 config
  2. resolvePlugins → 最终插件列表
  3. 创建 configPlugin（provide ConfigKey）
  4. host.boot([configPlugin, ...其他插件])
       → 先 mount configPlugin（config 可用）
       → 再 mount 其他插件（install 里能 consume ConfigKey）
```

### Q6: 循环依赖怎么检测？

`topoSort` 用 `visiting` Set 检测环：如果 visit(A) 时 A 正在 visiting 中，说明 A 的依赖链绕回了 A——抛 `Circular plugin dependency`。

```
A requires B, B requires A:

visit(A):
  visiting = {A}
  A requires B → visit(B):
    visiting = {A, B}
    B requires A → visit(A):
      A 在 visiting 中！→ 抛循环依赖错误
```

---

## 9. 练习（可选）

1. **加 sandbox profile**：定义一个 sandbox profile，用只读 FS + 受限工具权限。bootBundle 后验证工具权限生效。

2. **配置驱动插件**：写一个插件，install 时读 `ConfigKey` 的 `agent.maxSteps`，用它创建 AgentLoop（而非硬编码 20）。

   ```ts
   // 提示
   const agentLoopPlugin = definePlugin('core/agent-loop', (ctx) => {
     const config = ctx.consume(ConfigKey)
     const maxSteps = config['agent.maxSteps'] as number
     const loop = new AgentLoop(..., maxSteps)
     ctx.provide(AgentLoopKey, loop)
   })
   ```

3. **思考**：为什么用扁平 key 而非嵌套对象？
   > 答：深合并有歧义——数组是替换还是拼接？嵌套对象是浅合并还是深合并？扁平 key 逐 key 后覆盖前，无歧义。

4. **加 YAML 加载**：写一个 `loadProfileFromYaml(path)` 函数，从 YAML 文件读 profile 定义（需加 `yaml` 依赖，或手写极简解析器）。

5. **验证拓扑排序**：构造一个 A→B→C 的依赖链，打乱顺序传给 boot，验证安装顺序是 C→B→A。

---

## 10. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 配置组合 | Profile + Bundle | dsh 的 profile/bundle 系统 |
| 分层覆盖 | resolveConfig 逐 key 后覆盖前 | "any config line can be overridden" |
| 声明式环境 | defineProfile/defineBundle | 换 bundle 换环境 |
| 扁平配置 | dot-notation key | 简单可预测 |
| 拓扑排序 | host.boot 自动排 | 调用者不用手动排 |
| 环检测 | visiting Set | 防止循环依赖导致死循环 |
| 向后兼容 | 已有顺序不变 | 渐进增强不破坏已有 |

---

## 10.5 补充：设计决策深入

### 为什么 Profile 不支持继承？

dsh 的 Profile 是平面的——不支持 `extends` 关键字。组合通过 Bundle 的 `profiles` 数组实现：

```
// 不用继承（mini-dsh 的选择）
const devProfile = defineProfile('dev', [...], { ... })
const prodProfile = defineProfile('prod', [...], { ... })
// 组合：bundle 选哪些 profile 叠加
const bundle = defineBundle('my-env', ['base', 'dev'])

// 对比：继承方式（不用）
const devProfile = baseProfile.extend({ ... })  // 继承
```

为什么不用继承？继承是**编译期固定**的，而 Bundle 的组合是**运行时可选**的——同一个 profile 可以被不同 bundle 以不同顺序组合。

### resolveConfig 的 Object.assign 为什么能工作？

```ts
Object.assign(result, profile.config)  // 浅复制 key-value
```

`Object.assign` 逐 key 复制——后复制的覆盖先复制的。这正好实现了"后叠的覆盖先叠的"。但它只做浅复制：

```ts
// 扁平 key（mini-dsh 用的）——Object.assign 完美工作
{ 'agent.maxSteps': 20 } + { 'agent.maxSteps': 5 } → { 'agent.maxSteps': 5 }

// 嵌套对象（不用的）——Object.assign 有问题
{ agent: { maxSteps: 20, timeout: 30 } } + { agent: { maxSteps: 5 } }
→ { agent: { maxSteps: 5 } }  ← timeout 丢了！浅合并！
```

这正是 mini-dsh 用扁平 key 的原因——Object.assign 的浅合并对扁平 key 就是正确的"逐 key 覆盖"。

### Q7: bundle 的 profiles 顺序写反了会怎样？

```ts
// 正确：base 在前，dev 在后
defineBundle('dev', ['base', 'dev'])

// 写反：dev 在前，base 在后
defineBundle('dev', ['dev', 'base'])
```

写反后，base 的配置会覆盖 dev 的配置（因为后叠的覆盖先叠的）。这通常不是你想要的——base 应该是基础配置，dev/prod 应该覆盖 base。所以 **base 要写在前面**。

### Q8: 能在运行时换 bundle 吗？

不能直接换——`bootBundle` 是一次性的（boot 后插件已 mount）。要换环境，创建新的 `PluginHost` 再 `bootBundle`：

```ts
// 换环境 = 换 host
const hostDev = new PluginHost()
await bootBundle(hostDev, profiles, devBundle)

// 切到 prod
hostDev.dispose()  // 清理
const hostProd = new PluginHost()
await bootBundle(hostProd, profiles, prodBundle)
```

dsh 的真实实现支持热重载（unmount 旧插件 + mount 新插件），但 mini-dsh 简化了。

### Q9: Profile 能继承吗？

mini-dsh 的 profile 是"扁平"的——一个 profile 定义一组插件 + 配置。要"继承"，用 bundle 组合多个 profile：

```ts
defineProfile('base', { plugins: ['core'], config: { ... } })
defineProfile('extended', { plugins: ['extra'], config: { ... } })
defineBundle('full', ['base', 'extended'])  // 组合 = "继承"
```

bundle 的叠加顺序就是"继承链"——后叠的覆盖先叠的。

### Q10: 配置能验证吗？

mini-dsh 不验证配置——`config` 是 `Record<string, unknown>`，任意结构。真实 dsh 用 JSON Schema 验证配置——profile 声明 schema，boot 时验证。mini-dsh 简化了——配置错误会在插件 install 时自然暴露。

---

## 11. 下一章预告

**第 10 章：整合**——把 1-9 章串成完整 mini-dsh。写一个 `createMiniDsh()` 工厂函数，一行启动完整 agent。加一个 CLI 入口，能跑真实对话。
