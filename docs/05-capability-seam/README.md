# 第 5 章：Capability Seam（可替换能力的三角色）

> **目标**：实现 dsh 的"可替换能力"抽象——Seam。理解为什么"one provider swap changes the whole product"：每个 seam 有三角色（**Service Definition** 声明接口、**Service Provider** 实现、**Consumer** 使用），consumer 只依赖接口，换 provider 行为全变而 consumer 代码不用改。
>
> 产出：`seam.ts`（Seam + defineSeam + SeamChangeHandler），`fs-seam.ts`（FileSystem 示例：三角色完整展示），`context.ts` 新增 `provideSeam`/`useSeam`/`tryUseSeam`/`onSeamChange`，新增 12 个测试。

---

## 1. dsh 的核心信条

> *"A seam is a swappable capability with three roles: a Service Definition declaring the interface, a Service Provider implementing it, and a Consumer using it."*
>
> *"Seams are why one provider swap changes the whole product."*

翻译：**seam 是一条可替换的能力缝**。沿着这条缝，整个产品可以被劈成两半——一半是"声明需要什么能力"的 consumer，一半是"提供这个能力"的 provider。把 provider 换掉，所有 consumer 自动跟着新实现走，**consumer 代码一行都不用改**。

dsh 原文举的例子：把 `ctx.fs`（文件系统 seam）从本地实现换成沙箱实现，Bash、PTY、LSP server……所有依赖文件系统的工具**瞬间全部跑在沙箱里**。这就是"one provider swap changes the whole product"。

---

## 2. 三角色

### 2.1 Service Definition —— 声明接口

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
- **Python 的 `Protocol`** + **`typing.TypeVar`**：声明接口但不提供实现
- **Java 的 `interface`**：声明契约
- **依赖注入的 `Token<T>`**：一个带类型的 key

### 2.2 Service Provider —— 实现接口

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

// Provider B：只读文件系统（从快照创建，writeFile 抛错）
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

`ctx.provideSeam(seam, impl)` 把实现塞进缝里。如果缝里已有实现，**新实现覆盖旧实现**（可替换），并通知所有 `onSeamChange` 监听器。

### 2.3 Consumer —— 使用接口

```ts
function createReadFileToolPlugin(): Plugin {
  return definePlugin('tool:read-file', (ctx) => {
    // 关键：每次调用时从 ctx 取当前 fs（seam 可动态替换）
    ctx.provide(ReadFileTool, (path) => ctx.useSeam(FsSeam).readFile(path))
  }, ['seam:fs']) // 依赖声明：fs seam 必须先有 provider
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

## 3. Seam vs ServiceKey —— 为什么要两套？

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

## 4. onSeamChange —— 切换通知

provider 切换时，consumer 往往需要重新初始化（清缓存、重连、重置状态）。`onSeamChange` 让 consumer 订阅切换事件：

```ts
definePlugin('cache', (ctx) => {
  let cache = new Map<string, string>()

  ctx.onSeamChange(FsSeam, (impl, prev) => {
    console.log(`fs 切换：${prev} → ${impl}`)
    cache.clear() // fs 变了，缓存失效
  })
})
```

handler 收到 `(impl, prev)`：新实现和旧实现。首次提供时 `prev === undefined`；provider 被 dispose 撤回时 `impl === undefined`。

`onSeamChange` 本身是可逆 effect——注册它的插件卸载时，监听器自动移除。

---

## 5. 可逆性 —— provider dispose 时

`provideSeam` 返回的 Disposable 被 dispose 时（通常是 provider 插件被 unmount）：

1. 如果当前实现还是自己（没被覆盖），从 seam 表删除
2. 通知 `onSeamChange` 监听器：`impl = undefined, prev = 原实现`

**反向依赖**：如果 consumer 插件声明了 `requires: ['seam:fs']`，provider 卸载时 consumer 也连带卸载（第 1 章的依赖机制）。所以"换 provider"的完整流程是：

```ts
host.unmount('seam:fs')                    // 连带卸载 tool:read-file
await host.boot([新 provider, consumer])    // 重新装
```

测试里就是这么写的（见 `seam.test.ts` 的"换 FS provider"用例）。

---

## 6. 代码导读

### `seam.ts`

极简——只有 `Seam<T>` 接口、`defineSeam` 工厂、`SeamChangeHandler` 类型。**Service Definition 角色就是这三个东西**。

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

注意 `defineSeam<T>` 的泛型 `T` 只在**编译期**存在——运行时 `Seam<T>` 就是个 `{ id, description }`。类型信息靠 TS 的结构类型系统在 `useSeam<T>` 处还原（和 `ServiceKey<T>` 同理）。

### `context.ts` 的 Seam API

```ts
provideSeam<T>(seam: Seam<T>, impl: T): Disposable
useSeam<T>(seam: Seam<T>): T
tryUseSeam<T>(seam: Seam<T>): T | undefined
onSeamChange<T>(seam: Seam<T>, handler: SeamChangeHandler<T>): Disposable
```

实现要点：
- `seams: Map<string, unknown>` —— 存当前实现
- `seamListeners: Map<string, Set<handler>>` —— 存切换监听器
- `provideSeam`：记下 prev → set 新实现 → notify → 返回 Disposable（dispose 时撤回）
- `onSeamChange`：加到 Set，返回 Disposable（dispose 时从 Set 删）
- 两者都 `this.track(d)` 跟踪到当前 scope（可逆 effect）

### `fs-seam.ts`

完整三角色的教学示例：

```
FileSystem 接口  ←—— Service Definition（defineSeam<FileSystem>('fs')）
    ↑                        ↑
    |                        |
createMemoryFs          createFsPlugin（把 fs 挂到 ctx）
createReadOnlyFs             ↑
    ↑                        |
    |                        |  provideSeam(FsSeam, fs)
    +---- 都实现 FileSystem --+
                ↑
                |  useSeam(FsSeam)
                |
        createReadFileToolPlugin（Consumer）
```

`createReadFileToolPlugin` 里的关键一行：

```ts
ctx.provide(ReadFileTool, (path) => ctx.useSeam(FsSeam).readFile(path))
```

**每次调用 `readFile` 时才 `useSeam`**——这样 seam 被替换后，下一次调用自动用新 provider。如果 install 时就 `const fs = ctx.useSeam(FsSeam)` 把 fs 固定下来，后续替换就感知不到（除非配合 `onSeamChange` 重新取）。

---

## 7. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| `Seam<T>` | `Protocol[T]` + 注入 token |
| `defineSeam<T>('fs')` | `class FsToken(TypeId): pass` + `Protocol` |
| `provideSeam` / `useSeam` | `provider.provide(token, impl)` / `container.get(token)` |
| 三角色 | 依赖注入的 `Interface` / `Implementation` / `Caller` |
| `onSeamChange` | 观察者模式 + 依赖注入容器重绑定时发事件 |
| "one provider swap changes everything" | 换掉 DI 容器里的 binding，所有 inject 的地方自动用新的 |

Python 依赖注入框架（如 `dependency_injector`）的类似模式：

```python
from dependency_injector import containers, providers

class Container(containers.DeclarativeContainer):
    fs = providers.Factory(MemoryFs)   # ← 换成 ReadOnlyFs 就全变

fs = Container.fs()
# 所有依赖 fs 的代码自动用新实现
```

dsh 的 seam 比这更进一步：**运行时可替换**（不用重启容器），且有类型安全的 `onSeamChange` 通知。

---

## 8. 运行

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例（`test/seam.test.ts`，12 个）：
- `defineSeam → provideSeam → useSeam` —— 三角色基本流程
- `useSeam 无 provider 时抛错` —— 防御性
- `后 provideSeam 覆盖先 provideSeam` —— 可替换
- `unmount provider 后 seam 消失` —— 可逆 effect
- `onSeamChange 在 provider 变化时回调` —— 切换通知
- `provider dispose 时通知变为 undefined` —— 撤回通知
- `onSeamChange 可逆` —— 监听器随插件卸载移除
- `内存 FS provider → readFile 工具能读` —— fs-seam 集成
- `换 FS provider → 连带卸载 consumer，重新安装后用新 provider` —— **核心：one swap changes everything**
- `只读 FS 的 writeFile 抛错` —— 同接口不同行为
- `readFile 工具依赖 fs seam，未提供时 install 失败` —— 依赖声明生效

---

## 9. 练习（可选）

1. **加第三个 provider**：写一个 `createRemoteFs(url)`，通过 fetch 调远程 HTTP 文件服务。验证 readFile 工具不用改就能读远程文件。
2. **onSeamChange 实战**：写一个"缓存插件"，`onSeamChange(FsSeam, ...)` 时清缓存。换 fs provider，验证缓存被清。
3. **多 seam 组合**：定义 `ShellSeam`（执行命令）和 `FsSeam`，写一个 `grepTool` 同时依赖两者（`requires: ['seam:shell', 'seam:fs']`）。体会"多个 seam 组合出复杂工具"。
4. **思考**：为什么 `useSeam` 在每次工具调用时调，而不是 install 时一次性取？（答：seam 可运行时替换，install 时取会拿到旧实现；每次调用时取总能拿到当前 provider。代价是每次调用的开销，但 `Map.get` 是 O(1)，可忽略。）

---

## 10. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 可替换能力 | `Seam<T>` + `provideSeam`/`useSeam` | dsh 的 `ctx.fs` / `ctx.shell` / `ctx.llm` |
| 三角色 | Definition / Provider / Consumer | dsh 原文的三角色 |
| One swap changes everything | 换 fs provider → readFile 工具自动跟着走 | dsh 沙箱切换 |
| 切换通知 | `onSeamChange` | dsh 的 capability change event |
| 能力即插件 | provider 是插件、consumer 是插件 | 万物皆插件（第 1 章）的延续 |

---

## 11. 下一章预告

**第 6 章：Agent Loop（Turn/Step 对话流）**——把前 5 章攒的能力组装成真正的 agent。一轮对话（turn）= 多个 step，每个 step = 一次模型请求 + 工具调用循环。Session Log 记录全过程，事件总线驱动扩展，seam 提供 LLM 后端。这是 mini-dsh 的"心脏"。