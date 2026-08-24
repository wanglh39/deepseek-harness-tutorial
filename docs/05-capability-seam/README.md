# 第 5 章：Capability Seam（可替换能力的三角色）

> **目标**：实现 dsh 的"可替换能力"抽象——Seam。理解为什么"one provider swap changes the whole product"：每个 seam 有三角色（**Service Definition** 声明接口、**Service Provider** 实现、**Consumer** 使用），consumer 只依赖接口，换 provider 行为全变而 consumer 代码不用改。
>
> 产出：`seam.ts`（Seam + defineSeam + SeamChangeHandler），`fs-seam.ts`（FileSystem 示例），`context.ts` 新增 `provideSeam`/`useSeam`/`tryUseSeam`/`onSeamChange`，新增 12 个测试。

---

## 1. 设计动机：为什么需要 Seam

### 1.1 问题：硬编码依赖

假设你写了一个 `readFile` 工具，直接 `import { readFileSync } from 'fs'`：

```ts
// 硬编码依赖
function readFile(path: string): string {
  return readFileSync(path)   // ← 直接调 Node.js 的 fs
}
```

问题：如果你想把这个工具跑在**浏览器**里（没有 `fs`）、或者**沙箱**里（只允许读某些路径）、或者**远程**文件系统——你得改 `readFile` 的代码。

每换一个环境就改一次代码——**不可替换**。

### 1.2 朴素方案：依赖注入

把 fs 作为参数传进去：

```ts
function readFile(fs: FileSystem, path: string): string {
  return fs.readFile(path)   // ← 依赖接口，不依赖具体实现
}
```

这好多了——`readFile` 依赖 `FileSystem` 接口，不关心具体实现。但问题是：**谁来传 fs？** 如果 `readFile` 被很多地方调用，每个调用方都要拿到 fs 再传——繁琐且容易不一致。

### 1.3 dsh 的方案：Seam（三角色）

dsh 把"依赖注入"提升为框架级的一等公民——**Seam**。三角色：

```
Service Definition     Service Provider       Consumer
defineSeam<T>('fs')     provideSeam(seam, impl)   useSeam(seam)
    声明接口               提供实现                 使用接口
```

- **Definition**：`const FsSeam = defineSeam<FileSystem>('fs')`——声明"这里有一条缝，流的是 FileSystem 能力"
- **Provider**：`ctx.provideSeam(FsSeam, createMemoryFs())`——把实现塞进缝里
- **Consumer**：`ctx.useSeam(FsSeam).readFile(path)`——从缝里取当前实现

**关键**：consumer 只依赖接口 `FileSystem`，不依赖具体实现。换 provider → consumer 自动用新实现，**代码一行不改**。

### 1.4 为什么不用 class 继承？

OOP 的经典方案是继承：

```ts
class BaseFs { abstract readFile(path): string }
class MemoryFs extends BaseFs { readFile(path) { ... } }
class ReadOnlyFs extends BaseFs { readFile(path) { ... } }
```

问题：
1. **静态绑定**：继承在编译时就定了，运行时不能换（除非重新 new）
2. **单一继承**：一个类只能继承一个基类，多个能力组合困难
3. **耦合**：子类知道父类的实现细节

Seam 是**组合优于继承**的体现——consumer 通过 seam 取能力，不关心谁提供的、什么时候提供的、会不会被换掉。

---

## 2. dsh 的核心信条

> *"A seam is a swappable capability with three roles: a Service Definition declaring the interface, a Service Provider implementing it, and a Consumer using it."*
>
> *"Seams are why one provider swap changes the whole product."*

dsh 原文举的例子：把 `ctx.fs`（文件系统 seam）从本地实现换成沙箱实现，Bash、PTY、LSP server……所有依赖文件系统的工具**瞬间全部跑在沙箱里**。这就是"one provider swap changes the whole product"。

---

## 3. 三角色详解

### 3.1 Service Definition —— 声明接口

```ts
interface FileSystem {
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
  listDir(prefix: string): Promise<string[]>
}

const FsSeam = defineSeam<FileSystem>('fs', '文件系统')
```

`defineSeam<T>(id)` 返回一个**带类型的标识符** `Seam<T>`。它本身不是实现，只是"我声明这里有一条缝，缝里流的是 `T` 类型的能力"。

类比：
- **Python 的 `Protocol`** + **注入 token**：声明接口但不提供实现
- **Java 的 `interface`**：声明契约
- **依赖注入的 `Token<T>`**：一个带类型的 key

### 3.2 Service Provider —— 实现接口

```ts
// Provider A：内存文件系统
function createMemoryFs(initial: Record<string, string> = {}): FileSystem {
  const files = new Map(Object.entries(initial))
  return {
    async readFile(path) { /* 从 Map 读 */ },
    async writeFile(path, content) { files.set(path, content) },
    async listDir(prefix) { /* 过滤 keys */ },
  }
}

// Provider B：只读文件系统（writeFile 抛错）
function createReadOnlyFs(snapshot: Record<string, string>): FileSystem {
  return {
    async readFile(path) { /* 从 snapshot 读 */ },
    async writeFile() { throw new Error('Read-only') },
    async listDir(prefix) { /* 过滤 snapshot keys */ },
  }
}
```

两个 provider，**同一接口 `FileSystem`，不同行为**。A 可读写、B 只读。这就是"可替换"的物质基础。

挂到 ctx 上：

```ts
function createFsPlugin(fs: FileSystem): Plugin {
  return definePlugin('seam:fs', (ctx) => {
    ctx.provideSeam(FsSeam, fs)
  })
}
```

### 3.3 Consumer —— 使用接口

```ts
function createReadFileToolPlugin(): Plugin {
  return definePlugin('tool:read-file', (ctx) => {
    // 关键：每次调用时从 ctx 取当前 fs（seam 可动态替换）
    ctx.provide(ReadFileTool, (path) => ctx.useSeam(FsSeam).readFile(path))
  }, ['seam:fs'])
}
```

consumer 只调 `ctx.useSeam(FsSeam)`，拿到的是 `FileSystem` 接口。**它不知道、也不需要知道**背后是内存 FS 还是只读 FS 还是远程沙箱 FS。

换 provider：

```ts
// 装内存 FS → readFile 能写能读
await host.boot([createFsPlugin(createMemoryFs({})), createReadFileToolPlugin()])

// 换只读 FS → readFile 自动变成只读，工具代码没动
host.unmount('seam:fs')
await host.boot([createFsPlugin(createReadOnlyFs({})), createReadFileToolPlugin()])
```

**这就是"one provider swap changes the whole product"在代码里的样子。**

---

## 4. Seam vs ServiceKey —— 为什么要两套？

你可能注意到 ctx 上有两套"提供服务"的 API：

| | `ServiceKey` + `provide`/`consume` | `Seam` + `provideSeam`/`useSeam` |
|---|---|---|
| 用途 | 一次性服务注册（如 `SessionLogKey`） | 可替换能力（如 `FsSeam`） |
| 覆盖语义 | 后 provide 覆盖先 provide（但不通知） | 后 provide 覆盖先 provide **并通知 onSeamChange** |
| 切换监听 | 无 | `onSeamChange(seam, handler)` |
| 何时用 | "这个能力在整个 app 生命周期里就一个实现" | "这个能力可能被换掉，consumer 要感知切换" |

**经验法则**：如果你写的东西可能被替换（fs、shell、网络、LLM 后端……），用 `Seam`；如果就是一次性服务（session log、配置表），用 `ServiceKey`。

dsh 里 `ctx.fs` / `ctx.shell` / `ctx.llm` 都是 seam；`ctx.sessions` 是 service。

---

## 5. 逐行代码讲解

### 5.1 `seam.ts` —— Service Definition

```ts
export interface Seam<T> {
  readonly id: string
  readonly description?: string
}

export function defineSeam<T>(id: string, description?: string): Seam<T> {
  return { id, description }
}

export type SeamChangeHandler<T> = (impl: T, prev: T | undefined) => void | Promise<void>
```

极简——三个东西：
- `Seam<T>`：带类型的标识符（id + description）
- `defineSeam<T>`：工厂函数，创建 Seam<T>
- `SeamChangeHandler<T>`：切换监听器类型

**注意**：`defineSeam<T>` 的泛型 `T` 只在**编译期**存在——运行时 `Seam<T>` 就是个 `{ id, description }`。类型信息靠 TS 的结构类型系统在 `useSeam<T>` 处还原（和 `ServiceKey<T>` 同理）。

### 5.2 `context.ts` 的 provideSeam（逐行）

```ts
provideSeam<T>(seam: Seam<T>, impl: T): Disposable {
  const prev = this.seams.get(seam.id)          // ① 取出旧实现
  this.seams.set(seam.id, impl)                  // ② 存新实现
  this.notifySeamChange(seam.id, impl, prev)     // ③ 通知监听器

  const d: Disposable = {
    dispose: () => {
      if (this.seams.get(seam.id) === impl) {    // ④ 只有还是自己时才删
        this.seams.delete(seam.id)
        this.notifySeamChange(seam.id, undefined, impl)  // ⑤ 通知撤回
      }
    },
  }
  this.track(d)                                  // ⑥ 跟踪到 scope
  return d
}
```

逐行：
- ① `prev = this.seams.get(seam.id)`：取出当前实现（可能没有，`undefined`）
- ② `this.seams.set(seam.id, impl)`：存新实现（覆盖旧的）
- ③ `notifySeamChange`：通知所有 `onSeamChange` 监听器 `(impl, prev)`
- ④ dispose 时检查 `this.seams.get(seam.id) === impl`：**只有当前还是自己时才删**（防误删被覆盖的，和 provide 同理）
- ⑤ 通知监听器 `(undefined, impl)`：impl 变 undefined 表示撤回
- ⑥ `this.track(d)`：跟踪到当前 scope（可逆 effect）

### 5.3 useSeam / tryUseSeam

```ts
useSeam<T>(seam: Seam<T>): T {
  const impl = this.seams.get(seam.id)
  if (impl === undefined) {
    throw new Error(`Seam "${seam.id}" has no provider...`)
  }
  return impl as T
}

tryUseSeam<T>(seam: Seam<T>): T | undefined {
  return this.seams.get(seam.id) as T | undefined
}
```

- `useSeam`：没有 provider 时抛错（硬依赖）
- `tryUseSeam`：没有时返回 undefined（软依赖，可选能力）

### 5.4 onSeamChange

```ts
onSeamChange<T>(seam: Seam<T>, handler: SeamChangeHandler<T>): Disposable {
  let set = this.seamListeners.get(seam.id)
  if (set === undefined) {
    set = new Set()
    this.seamListeners.set(seam.id, set)
  }
  const stored = handler as (impl: unknown, prev: unknown) => void
  set.add(stored)
  const d: Disposable = {
    dispose: () => set!.delete(stored),
  }
  this.track(d)
  return d
}
```

和 `on`（事件监听）同理：加到 Set，返回 Disposable，跟踪到 scope。卸载/回滚时自动移除。

---

## 6. onSeamChange —— 切换通知

provider 切换时，consumer 往往需要重新初始化（清缓存、重连、重置状态）。`onSeamChange` 让 consumer 订阅切换事件：

```ts
definePlugin('cache', (ctx) => {
  let cache = new Map<string, string>()

  ctx.onSeamChange(FsSeam, (impl, prev) => {
    console.log(`fs 切换：${prev} → ${impl}`)
    cache.clear()   // fs 变了，缓存失效
  })
})
```

handler 收到 `(impl, prev)`：
- 首次提供时：`prev === undefined`
- provider 被 dispose 撤回时：`impl === undefined`
- 正常替换时：两者都有值

`onSeamChange` 本身是可逆 effect——注册它的插件卸载时，监听器自动移除。

---

## 7. 可逆性 —— provider dispose 时

`provideSeam` 返回的 Disposable 被 dispose 时（通常是 provider 插件被 unmount）：

1. 如果当前实现还是自己（没被覆盖），从 seam 表删除
2. 通知 `onSeamChange` 监听器：`impl = undefined, prev = 原实现`

**反向依赖**：如果 consumer 插件声明了 `requires: ['seam:fs']`，provider 卸载时 consumer 也连带卸载（第 1 章的依赖机制）。

**图示：换 provider 完整流程**

```
初始：seam:fs = MemoryFs, tool:read-file 依赖 seam:fs

unmount('seam:fs'):
  找反向依赖：tool:read-file requires seam:fs
  unmount('tool:read-file'):
    dispose tool scope → ReadFileTool 服务消失
  dispose seam:fs scope:
    MemoryFs 从 seams 表删除
    notifySeamChange(undefined, MemoryFs) → 监听器收到撤回通知

重新 boot：
  provideSeam(FsSeam, ReadOnlyFs) → seams['fs'] = ReadOnlyFs
  notifySeamChange(ReadOnlyFs, undefined) → 监听器收到新实现
  tool:read-file 重新 install → useSeam(FsSeam) 拿到 ReadOnlyFs

结果：readFile 工具现在用 ReadOnlyFs，代码没改
```

---

## 8. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| `Seam<T>` | `Protocol[T]` + 注入 token |
| `defineSeam<T>('fs')` | `class FsToken(TypeId): pass` + `Protocol` |
| `provideSeam` / `useSeam` | `provider.provide(token, impl)` / `container.get(token)` |
| 三角色 | 依赖注入的 `Interface` / `Implementation` / `Caller` |
| `onSeamChange` | 观察者模式 + DI 容器重绑定时发事件 |

Python 依赖注入框架（如 `dependency_injector`）：

```python
from dependency_injector import containers, providers

class Container(containers.DeclarativeContainer):
    fs = providers.Factory(MemoryFs)   # ← 换成 ReadOnlyFs 就全变

fs = Container.fs()
# 所有依赖 fs 的代码自动用新实现
```

dsh 的 seam 比这更进一步：**运行时可替换**（不用重启容器），且有类型安全的 `onSeamChange` 通知。

---

## 9. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `defineSeam → provideSeam → useSeam` —— 三角色基本流程
- `useSeam 无 provider 时抛错` —— 防御性
- `后 provideSeam 覆盖先 provideSeam` —— 可替换
- `unmount provider 后 seam 消失` —— 可逆 effect
- `onSeamChange 在 provider 变化时回调` —— 切换通知
- `换 FS provider → 连带卸载 consumer，重新安装后用新 provider` —— **核心：one swap changes everything**
- `只读 FS 的 writeFile 抛错` —— 同接口不同行为

---

## 10. 常见陷阱与 FAQ

### Q1: 为什么 `useSeam` 在每次工具调用时调，而不是 install 时一次性取？

seam 可**运行时替换**。如果 install 时 `const fs = ctx.useSeam(FsSeam)` 把 fs 固定下来，后续替换就感知不到（除非配合 `onSeamChange` 重新取）。

每次调用时 `ctx.useSeam(FsSeam)` 总能拿到当前 provider。代价是每次调用的开销，但 `Map.get` 是 O(1)，可忽略。

### Q2: Seam 和 ServiceKey 能互相替代吗？

功能上能（都是"存取带类型的东西"），但语义不同：
- ServiceKey：一次性，覆盖不通知
- Seam：可替换，覆盖通知 onSeamChange

用 ServiceKey 做"可替换"也行，但 consumer 没法感知切换。用 Seam 做"一次性"也行，但多了 onSeamChange 的开销。**按语义选**。

### Q3: 两个 provider 同时 provideSeam 同一个 seam 会怎样？

后 provide 的覆盖先提供的。先提供的 dispose 时不会误删（有 `=== impl` 检查）。onSeamChange 监听器会收到两次通知：第一次 `(implA, undefined)`，第二次 `(implB, implA)`。

### Q4: consumer 能在 provider 之前 install 吗？

不能——`requires: ['seam:fs']` 保证 provider 先装。如果 consumer 先装，`useSeam` 会抛 "no provider"。这是依赖声明的意义。

### Q5: `tryUseSeam` 什么时候用？

当能力是**可选**的——consumer 能在没有这个能力时降级运行。比如"如果有 fs 就加个 readFile 工具，没有也行"。用 `tryUseSeam` 检查，undefined 则不注册工具。

---

## 11. 练习（可选）

1. **加第三个 provider**：写一个 `createRemoteFs(url)`，通过 fetch 调远程 HTTP 文件服务。验证 readFile 工具不用改就能读远程文件。

2. **onSeamChange 实战**：写一个"缓存插件"，`onSeamChange(FsSeam, ...)` 时清缓存。换 fs provider，验证缓存被清。

3. **多 seam 组合**：定义 `ShellSeam`（执行命令）和 `FsSeam`，写一个 `grepTool` 同时依赖两者（`requires: ['seam:shell', 'seam:fs']`）。

4. **思考**：为什么 `useSeam` 在每次工具调用时调，而不是 install 时一次性取？
   > 答：seam 可运行时替换，install 时取会拿到旧实现；每次调用时取总能拿到当前 provider。代价是每次调用的开销，但 `Map.get` 是 O(1)，可忽略。

---

## 12. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 可替换能力 | `Seam<T>` + `provideSeam`/`useSeam` | dsh 的 `ctx.fs` / `ctx.shell` / `ctx.llm` |
| 三角色 | Definition / Provider / Consumer | dsh 原文的三角色 |
| One swap changes everything | 换 fs provider → readFile 工具自动跟着走 | dsh 沙箱切换 |
| 切换通知 | `onSeamChange` | dsh 的 capability change event |
| 能力即插件 | provider 是插件、consumer 是插件 | 万物皆插件（第 1 章）的延续 |

---

## 11.5 补充：Seam 设计深入

### Seam vs 依赖注入（DI）

Seam 和传统 DI 都解决"可替换依赖"问题，但有关键区别：

```
传统 DI（如 Spring、NestJS）：
  容器在启动时注入依赖，运行时不变
  @Injectable() class A { constructor(private b: B) {} }
  // B 在启动时确定，运行时不能换

Seam（dsh 的方式）：
  运行时可替换——onSeamChange 通知消费者
  const fs = useSeam(ctx, FsSeam)
  // fs 的 provider 可以运行时换（如从本地切到远程沙箱）
```

Seam 支持**运行时热切换**——这是 dsh 沙箱切换的基础。

### Seam vs Interface（接口）

```
TypeScript Interface：
  interface Fs { readFile(path: string): Promise<string> }
  // 只是类型约束，不提供运行时查找、切换、通知

Seam：
  const FsSeam = defineSeam<Fs>('fs')
  // 运行时：provideSeam → useSeam → onSeamChange
  // 有查找（useSeam）、切换（provideSeam 覆盖）、通知（onSeamChange）
```

Interface 是编译期的类型约束，Seam 是运行时的可替换能力——多了查找、切换、通知三个运行时能力。

### 三角色的职责边界

```
Definition（定义者）：
  const FsSeam = defineSeam<Fs>('fs')
  职责：声明能力接口，不关心谁提供、谁消费
  
Provider（提供者）：
  provideSeam(ctx, FsSeam, realFs)
  职责：实现接口，注册到 ctx
  
Consumer（消费者）：
  const fs = useSeam(ctx, FsSeam)
  职责：使用接口，不关心谁提供
```

**关键约束**：消费者只依赖接口（`Fs`），不依赖具体实现（`RealFs`）。这让提供者可替换。

### onSeamChange 的使用场景

```ts
// 消费者监听 provider 切换
useSeam(ctx, FsSeam, (fs, onChange) => {
  // 用当前 fs 注册工具
  registerReadFile(ctx, registry, fs)

  onChange((newFs) => {
    // provider 换了！重新注册工具
    // 旧的 readFile 闭包了旧 fs，要重新注册
    unregisterReadFile()
    registerReadFile(ctx, registry, newFs)
  })
})
```

场景：运行时从本地 FS 切换到远程沙箱 FS——消费者自动重新绑定工具到新 provider。

### provideSeam 的覆盖语义

```ts
// 第一次 provide
provideSeam(ctx, FsSeam, localFs)
useSeam(ctx, FsSeam) === localFs  // ✅

// 第二次 provide（覆盖）
provideSeam(ctx, FsSeam, remoteFs)
useSeam(ctx, FsSeam) === remoteFs  // ✅ 覆盖了
// onSeamChange 触发，通知消费者
```

后 provide 的覆盖先 provide 的——和 Profile/Bundle 的配置叠加一样，后到的优先。

### Seam 和插件生命周期的关系

```
插件 A mount → provideSeam(FsSeam, fsA)
  ↓ onSeamChange
插件 B（consumer）→ 用 fsA

插件 A unmount → fsA 被撤销
  ↓ onSeamChange
插件 B → fsA 不可用，自动降级或报错
```

Provider 插件卸载时，它的 seam provide 也撤销——消费者收到 onSeamChange 通知。这是"可逆 effect"在 seam 层面的体现。

### Q5: 一个 seam 能有多个 provider 吗？

不能同时有多个——`provideSeam` 覆盖前一个。但可以顺序切换：

```ts
provideSeam(ctx, FsSeam, fs1)  // fs1 是 provider
provideSeam(ctx, FsSeam, fs2)  // fs2 覆盖 fs1
// useSeam 返回 fs2
```

dsh 的真实实现支持多 provider 优先级（如 fs1 优先，fs1 失败 fallback 到 fs2），mini-dsh 简化为单 provider。

### Q6: useSeam 在 provider 还没 provide 时会怎样？

返回 undefined（或抛错，取决于实现）。mini-dsh 返回 undefined——消费者要处理"能力不可用"的情况。真实 dsh 用 `requires` 声明依赖，保证 provider 先 mount。

### Q7: Seam 和 ServiceKey 有什么区别？

```
ServiceKey（Ch 01）：
  ctx.provide(Key, service)  // 直接 provide，无切换通知
  ctx.consume(Key)           // 直接取

Seam（Ch 05）：
  provideSeam(ctx, Seam, provider)  // provide + 触发 onSeamChange
  useSeam(ctx, Seam)                // 取 + 可监听切换
```

Seam 是 ServiceKey 的增强版——多了切换通知。简单服务用 ServiceKey，可替换能力用 Seam。

### Q8: 为什么 seam 用字符串名而非 Symbol？

```ts
const FsSeam = defineSeam<Fs>('fs')  // 字符串名 'fs'
```

字符串名方便调试（日志里看到 'fs' 而非 Symbol）。且 dsh 的 profile/bundle 配置用字符串 key 引用 seam——`'seam:fs'` 对应配置行。Symbol 不能从 JSON 配置引用。

### Q9: Seam 在 dsh 里的真实例子

```
dsh 的 seam（部分）：
  ctx.fs    — 文件系统（本地/远程沙箱/内存）
  ctx.shell — Shell 执行（本地/远程/禁用）
  ctx.llm   — LLM 后端（DeepSeek/OpenAI/Mock）
  ctx.pty   — 终端（本地/远程）
  ctx.lsp   — 语言服务器（本地/远程）
```

换 `ctx.fs` 的 provider 从本地切到远程沙箱，所有用 `ctx.fs` 的工具自动跟着走——"one swap changes everything"。

### Q10: provideSeam 和 ctx.provide 有什么区别？

`provideSeam` 内部调 `ctx.provide`，但额外触发 `onSeamChange` 通知。这是 Seam 比 ServiceKey 多出的能力——运行时切换通知。

### Q11: Seam 能嵌套吗？

能——一个 seam 的 provider 可以用另一个 seam：

```ts
// RemoteFs 依赖 NetworkSeam
provideSeam(ctx, FsSeam, createRemoteFs(useSeam(ctx, NetworkSeam)))
```

这让 seam 可以组合——换 Network provider 时 RemoteFs 自动适应。

### Q12: 消费者怎么处理 provider 不可用？

mini-dsh 返回 undefined——消费者要检查。真实 dsh 用 `requires` 声明依赖，保证 provider 先 mount，useSeam 不会返回 undefined。

---

## 12.5 Seam 设计哲学与对比

### Seam vs 依赖注入

传统 DI（依赖注入）：

```ts
// 传统 DI：容器管理依赖图
class FileTool {
  constructor(private fs: FileSystem) {}  // 构造时注入
}
container.register(FileTool, [FileSystem])  // 声明依赖
```

Seam：

```ts
// Seam：运行时通过 context 取
definePlugin('file-tool', (ctx) => {
  const fs = useSeam(ctx, FsSeam)  // 运行时取
  // ...
})
```

| 方面 | 传统 DI | Seam |
|---|---|---|
| 注入时机 | 构造时（一次性） | 运行时（可切换） |
| 切换实现 | 重建整个对象图 | `provideSeam` 换 provider |
| 通知机制 | 无 | `onSeamChange` 自动通知 |
| 依赖方向 | 容器 → 对象 | 插件 → context → seam |

Seam 的核心优势：**运行时可切换**。传统 DI 构造后不能换实现，Seam 可以——换 FsSeam 的 provider 从本地切到远程，所有用 `useSeam(ctx, FsSeam)` 的插件自动适应。

### Seam vs Interface（面向接口编程）

```ts
// 面向接口：编译时确定实现
interface FileSystem { readFile(path: string): Promise<string> }
class LocalFs implements FileSystem { ... }
class FileTool {
  constructor(private fs: FileSystem) {}  // 可以传 LocalFs 或 RemoteFs
}
```

Seam 是"面向接口 + 运行时切换 + 通知机制"：

```
Interface：  编译时多态（传不同实现）
Seam：      运行时多态（换 provider）+ 自动通知消费者
```

Seam 比 Interface 多了"运行时切换"和"通知"——这是 dsh "one swap changes everything" 的基础。

### 三角色分离的意义

```
Service Definition（声明）：
  不关心谁实现、怎么实现——只定义"接口契约"
  → 可以有多个 provider（本地、远程、mock）

Service Provider（实现）：
  不关心谁消费——只实现契约
  → 可以被多个消费者用（FileTool、GrepTool、LsTool）

Consumer（使用）：
  不关心谁提供——只用契约
  → provider 切换时不用改代码
```

三角色分离 = **关注点分离**。定义者不依赖实现者，消费者不依赖提供者——所有耦合通过 Seam 中介。这让每个角色可以独立变化：

- 加新 provider（如 S3Fs）→ 不改消费者
- 加新消费者（如 GlobTool）→ 不改 provider
- 改接口契约 → 所有角色一起改（但这是合理的，契约变了大家都得跟）

### 真实 dsh 的 Seam 例子

```
FsSeam        — 文件系统（本地 / 远程沙箱 / 内存 mock）
PtySeam       — 终端（本地 PTY / 远程 PTY / mock）
LspSeam       — 语言服务器（本地 / 远程）
FetchSeam     — HTTP 客户端（真实 fetch / mock fetch）
LlmSeam       — LLM 后端（DeepSeek / OpenAI / mock）
```

换 `FsSeam` 的 provider 从 `LocalFs` 切到 `RemoteFs`——FileTool、GrepTool、GlobTool 全部自动指向远程文件系统。这就是 dsh 的"沙箱模式"——一个 seam 切换，整个产品变沙箱。

### Seam 的命名约定

mini-dsh 的 seam 用 `XxxSeam` 命名（`FsSeam`、`LlmSeam`），provider 用 `LocalXxx`/`RemoteXxx`/`MockXxx` 命名。这让代码自文档化——看到 `FsSeam` 知道是文件系统能力 seam，看到 `RemoteFs` 知道是远程文件系统实现。

---

## 13. 下一章预告

**第 6 章：Agent Loop（Turn/Step 对话流）**——把前 5 章攒的能力组装成真正的 agent。一轮对话（turn）= 多个 step，每个 step = 一次模型请求 + 工具调用循环。Session Log 记录全过程，事件总线驱动扩展，seam 提供 LLM 后端。这是 mini-dsh 的"心脏"。
