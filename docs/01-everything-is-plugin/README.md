# 第 1 章：万物皆插件

> **目标**：把 Part 0 的雏形正式化，造出 mini-dsh 的插件系统内核。你将理解 dsh 最核心的信条——"Everything is a Plugin"——以及它如何通过**插件树 + 可逆 effect + 拓扑序**实现"没有特权核心，一切可替换"。
>
> 产出：`packages/mini-dsh/` 的 `core/` 四件套，28 个测试全通过。

---

## 1. dsh 原文怎么说

> *"Every part of the product is a plugin, including the model adapter, the tool registry, the session log, and the agent loop itself, so every part is replaceable from configuration. There is no privileged core to patch: you extend dsh by mounting a plugin beside the others, and registrations are effects that unwind when their plugin unloads."*
>
> *"A running dsh is a plugin tree composed at boot from ordered layers."*

提炼出四个机制：

| 机制 | 含义 | 本章实现 |
|---|---|---|
| **万物皆插件** | 没有特权核心，连 agent loop 都是插件 | `Plugin` 契约 + `PluginHost` |
| **插件树** | 插件可挂子插件，形成树 | `ctx.mount(child)` |
| **可逆 effect** | 注册是副作用，卸载时自动回滚 | `Disposable` + `DisposableScope` |
| **拓扑序** | 依赖先装，卸载时依赖方先撤 | `requires` + `topoSort` |

---

## 2. 设计动机：为什么是"树"而不是"列表"

### 2.1 Part 0 的局限

Part 0 的 `PluginRegistry` 是一个**扁平列表**——插件互相独立，谁也不能 mount 子插件。这在简单场景够用，但 dsh 的插件会**组合**：

```
host
├── base（模型适配器、工具、持久化…）
│   ├── llm-adapter          ← base 在 install 里 mount 了 llm-adapter
│   └── tool-registry        ← base 在 install 里 mount 了 tool-registry
├── web-app（浏览器界面）
│   └── http-server          ← web-app mount 了 http-server
└── headless（命令行 runner）
```

`base` 插件在 install 时 mount 了 `llm-adapter` 和 `tool-registry` 作为自己的子插件。**子插件的生命周期由父插件拥有**——卸载 `base` 时，`llm-adapter` 和 `tool-registry` 整棵消失。

### 2.2 为什么不用列表 + 手动清理？

你可能会想：列表也能做到，只要 `base` 的 dispose 里手动卸载子插件就行。问题在于：

1. **容易忘**：插件作者要手动写"卸载时清理什么"，忘了就泄漏。dsh 的哲学是"框架自动跟踪，不信任作者手动管理"。
2. **事务性**：如果 `base` 的 install 执行到一半抛错，已 mount 的子插件需要回滚。手动写 try-catch 很容易漏。
3. **嵌套**：子插件还能 mount 孙插件，手动管理会变成噩梦。

**解决方案**：用 `DisposableScope` 自动跟踪。插件 install 期间，每次 `provide`/`mount` 产生的 Disposable 自动 add 到当前 scope。卸载时 `scope.dispose()`，一切自动回滚。**插件不需要写任何清理代码**。

### 2.3 心智模型：嵌套的 ExitStack

如果你用过 Python 的 `contextlib.ExitStack`，这个模型很好理解：

```python
with ExitStack() as base_stack:
    llm = base_stack.enter_context(start_llm_adapter())
    tools = base_stack.enter_context(start_tool_registry())
    # base_stack 退出时，LIFO 清理 tools → llm
```

dsh 的插件树就是**嵌套的 ExitStack**：

```python
with ExitStack() as host_stack:
    # install base
    with ExitStack() as base_scope:
        llm = base_scope.enter_context(start_llm())       # 自动进 base_scope
        tools = base_scope.enter_context(start_tools())   # 自动进 base_scope
    host_stack.push(base_scope)  # base 的 scope 挂到 host

    # 卸载 base → base_scope.dispose() → tools 和 llm 自动清理
```

每个插件有自己的 scope（ExitStack），install 期间的一切自动进去，卸载时整棵回滚。

---

## 3. 逐文件逐行代码导读

### 3.1 `disposable.ts` —— 可逆 effect 的原语

#### disposeAll

```ts
export function disposeAll(items: readonly Disposable[]): void {
  for (let i = items.length - 1; i >= 0; i--) {
    items[i]!.dispose()
  }
}
```

- `readonly Disposable[]`：只读数组（不能 push，但元素本身可调 dispose）
- 从**末尾往前**遍历（`i = length - 1; i >= 0; i--`）——**逆序**
- `items[i]!`：非空断言

**为什么逆序**：后注册的通常依赖先注册的。比如先注册数据库连接，再注册使用该连接的缓存。清理时要先撤缓存（释放对连接的引用），再撤连接。

#### DisposableScope

```ts
export class DisposableScope implements Disposable {
  private readonly items: Disposable[] = []
  private _disposed = false

  add(d: Disposable): void {
    if (this._disposed) {
      d.dispose()    // 已 dispose，立即清理避免泄漏
      return
    }
    this.items.push(d)
  }

  dispose(): void {
    if (this._disposed) return   // 幂等
    this._disposed = true
    disposeAll(this.items)       // 逆序清理
  }
}
```

逐行：
- `implements Disposable`：DisposableScope 本身也是 Disposable——所以 scope 可以 add 到另一个 scope（嵌套回滚）
- `items: Disposable[]`：累积的 Disposable 列表
- `_disposed: boolean`：是否已 dispose（幂等保护）
- `add`：如果 scope 已 dispose，立即清理新加的（避免泄漏）；否则 push 到列表
- `dispose`：幂等（多次调用安全），标记后逆序清理所有 items

**幂等为什么重要**：卸载时可能多次触发同一个 scope 的 dispose（比如父 scope dispose 触发子 scope dispose，然后手动又调了一次）。幂等保证不会重复清理导致错误。

### 3.2 `plugin.ts` —— 契约

```ts
export interface Plugin {
  readonly name: string
  readonly requires?: readonly string[]
  install(ctx: Context): void | Promise<void>
}
```

比 Part 0 多了两个东西：

1. **`requires?: readonly string[]`**：声明依赖的插件名。`?` 表示可选——没依赖的插件不写。`readonly` 表示数组不可变。
2. **`install` 返回 `void` 而不是 `Disposable`**：这是关键变化！Part 0 里插件手动返回 Disposable，现在框架用 scope 栈自动跟踪，插件不需要返回任何东西。

**为什么 install 不再返回 Disposable**：因为 `ctx.provide`/`ctx.mount`/`ctx.on` 等方法内部已经把 Disposable 自动 add 到当前 scope 了。插件作者不需要手动管理，减少出错机会。

#### definePlugin 辅助函数

```ts
export function definePlugin(
  name: string,
  install: (ctx: Context) => void | Promise<void>,
  requires?: readonly string[],
): Plugin {
  return { name, install, requires }
}
```

语法糖，少写一层 interface：

```ts
// 不用 definePlugin
const myPlugin: Plugin = {
  name: 'my-plugin',
  requires: ['core/session'],
  async install(ctx) { ... }
}

// 用 definePlugin
const myPlugin = definePlugin('my-plugin', async (ctx) => { ... }, ['core/session'])
```

### 3.3 `context.ts` —— 公共黑板 + scope 栈

这是本章最复杂的文件，分三部分讲。

#### (1) 类型安全的服务 Key

```ts
export interface ServiceKey<T> {
  readonly id: string
  readonly description?: string
}

export function serviceKey<T>(id: string, description?: string): ServiceKey<T> {
  return { id, description }
}
```

**这是什么**：一个"带类型的 key"。`ServiceKey<T>` 把字符串 id 和类型 T 绑在一起。

**怎么用**：

```ts
const Logger = serviceKey<(msg: string) => void>('logger')
//    ^^^^^^ 类型是 ServiceKey<(msg: string) => void>

ctx.provide(Logger, (msg) => console.log(msg))   // provide 时检查值类型匹配
const log = ctx.consume(Logger)                   // consume 时自动还原类型
//      ^^^ 类型自动是 (msg: string) => void，不用 cast
```

**对比 Part 0**：Part 0 用 `getService<T>('logger')`，调用方每次要手动写 `<T>`。现在用 `ServiceKey<T>`，key 自带类型，consume 时自动还原——**更安全、更简洁**。

**Python 对比**：Python 里通常用字符串 key + 手动 cast：

```python
ctx.provide('logger', log_fn)
log = cast(Callable[[str], None], ctx.consume('logger'))  # 每次都要 cast
```

TS 的 `ServiceKey<T>` 模式让 key 自带类型信息，consume 时自动还原。**这是 TS 相对 Python 的优势**。

#### (2) provide / consume

```ts
provide<T>(key: ServiceKey<T>, service: T): Disposable {
  this.services.set(key.id, service)
  const d: Disposable = {
    dispose: () => {
      if (this.services.get(key.id) === service) {  // 防误删被覆盖的
        this.services.delete(key.id)
      }
    },
  }
  this.track(d)   // 自动跟踪到当前 scope
  return d
}
```

- `this.services.set(key.id, service)`：存服务（覆盖已有的）
- dispose 里检查 `this.services.get(key.id) === service`：**只有当前值还是自己时才删**（和 Part 0 的 owners 机制同理，防误删被覆盖的）
- `this.track(d)`：**自动跟踪到当前 scope**——这是和 Part 0 的关键区别

**track 做了什么**：

```ts
private track(d: Disposable): void {
  const top = this.scopeStack[this.scopeStack.length - 1]
  if (top !== undefined) {
    top.add(d)
  }
}
```

取 scope 栈顶（当前正在 install 的插件的 scope），把 d add 进去。如果栈为空（不在 install 期间），不跟踪——这时返回的 Disposable 由调用方自己管理。

#### (3) scope 栈 + mount

```ts
private readonly scopeStack: DisposableScope[] = []

async mount(plugin: Plugin): Promise<Disposable> {
  if (this.mountFn === null) {
    throw new Error('Context is not booted (no mount function injected).')
  }
  const d = await this.mountFn(plugin)   // 实际由 PluginHost.mount 实现
  this.track(d)                           // 子插件的 Disposable 跟踪到当前 scope
  return d
}
```

- `mountFn`：由 PluginHost 注入的 mount 实现。**为什么用注入而不是直接调 host**：因为 Context 和 PluginHost 互相引用，直接调会循环依赖。注入函数打破了循环。
- `this.track(d)`：子插件的 Disposable 跟踪到**父插件的 scope**——这就是子树回滚能自动工作的关键

**scope 栈的变化过程**（图示）：

```
安装 parent：
  ctx._pushScope(parentScope)     栈: [parentScope]
  parent.install(ctx):
    ctx.provide(Store, ...)       → track → parentScope.add(d1)
    ctx.mount('child'):
      ctx._pushScope(childScope)  栈: [parentScope, childScope]
      child.install(ctx):
        ctx.provide(ChildStore)   → track → childScope.add(d2)
      ctx._popScope()             栈: [parentScope]
      track(child的Disposable)    → parentScope.add(child的Disposable)
  ctx._popScope()                  栈: []

卸载 parent：
  parentScope.dispose():
    逆序:
      child的Disposable.dispose() → unmount('child') → childScope.dispose() → d2 回滚
      d1 回滚
```

**关键观察**：child 的 Disposable 被 add 到 parent 的 scope。所以 dispose parent scope 时，先 dispose child 的 Disposable（触发 unmount child），再 dispose d1。**子树自动回滚，不需要手动管理**。

### 3.4 `host.ts` —— 插件树生命周期

#### mount 流程

```ts
async mount(plugin: Plugin): Promise<Disposable> {
  // 1. 重复检查
  if (this.installed.has(plugin.name)) {
    throw new Error(`Plugin "${plugin.name}" is already mounted.`)
  }

  // 2. 依赖检查
  if (plugin.requires) {
    for (const dep of plugin.requires) {
      if (!this.installed.has(dep)) {
        throw new Error(`Plugin "${plugin.name}" requires "${dep}"...`)
      }
    }
  }

  // 3. push scope → install → pop scope（事务性）
  const scope = new DisposableScope()
  this.rootCtx._pushScope(scope)
  try {
    await plugin.install(this.rootCtx)
  } catch (error) {
    this.rootCtx._popScope()
    scope.dispose()    // 事务性回滚
    throw error
  }
  this.rootCtx._popScope()

  // 4. 记录
  this.installed.set(plugin.name, { plugin, scope })
  this.order.push(plugin.name)

  return { dispose: () => this.unmount(plugin.name) }
}
```

逐步讲解：

**步骤 1-2**：重复检查和依赖检查。`requires` 里的依赖必须已经 installed——这保证了依赖先装（拓扑序）。

**步骤 3（事务性）**：
- `_pushScope(scope)`：新 scope 压栈，install 期间的 provide/mount 自动跟踪到这个 scope
- `await plugin.install(ctx)`：执行插件安装
- **如果抛错**：`_popScope()` + `scope.dispose()`——**事务性回滚**！install 执行到一半失败，已注册的所有 effect 全部撤销，插件不记录为已装。这保证了"要么全部成功，要么全部回滚"。
- 成功则 `_popScope()`，scope 保留在 `installed` 记录里

**步骤 4**：记录插件 + scope，返回 Disposable（dispose = unmount 这个插件）。

#### unmount 流程（子树回滚的核心）

```ts
unmount(name: string): void {
  const entry = this.installed.get(name)
  if (entry === undefined) return

  // 1. 找反向依赖（谁 requires 我）
  const dependents = this.order.filter((n) => {
    const p = this.installed.get(n)
    return p?.plugin.requires?.includes(name) ?? false
  })

  // 2. 先递归卸载依赖方
  for (const dep of dependents) {
    this.unmount(dep)
  }

  // 3. dispose 这个插件的 scope
  entry.scope.dispose()
  this.installed.delete(name)
  // ...从 order 里删
}
```

**三步**：

1. **找反向依赖**：遍历所有已装插件，找出 `requires` 里包含 `name` 的——它们依赖我
2. **先卸依赖方**：递归 unmount 它们。为什么？如果 B requires A，B 可能持有 A 的服务引用。先卸 A 会让 B 处于"引用已失效服务"的状态
3. **dispose scope**：scope 里有我 provide 的服务 Disposable + 我 mount 的子插件 Disposable。dispose scope → 服务消失 + 子插件 unmount → 子插件的 scope dispose → ……递归到底

**图示：卸载被依赖的插件**

```
假设：C requires B，B requires A
已装顺序：A → B → C

unmount('A'):
  找反向依赖：谁 requires A？→ B
  unmount('B'):
    找反向依赖：谁 requires B？→ C
    unmount('C'):
      找反向依赖：无
      dispose C 的 scope
    dispose B 的 scope
  dispose A 的 scope

卸载顺序：C → B → A（依赖方先撤）
```

#### boot + topoSort（拓扑排序）

```ts
async boot(plugins: readonly Plugin[]): Promise<void> {
  const sorted = this.topoSort(plugins)
  for (const p of sorted) {
    await this.mount(p)
  }
}
```

`boot` 接收一个插件列表，**自动按依赖关系重排**，然后依次 mount。调用方不用自己排顺序。

```ts
private topoSort(plugins: readonly Plugin[]): Plugin[] {
  const byName = new Map(plugins.map((p) => [p.name, p]))
  const sorted: Plugin[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()

  const visit = (plugin: Plugin): void => {
    if (visited.has(plugin.name)) return
    if (visiting.has(plugin.name)) {
      throw new Error(`Circular plugin dependency detected at "${plugin.name}"`)
    }
    visiting.add(plugin.name)
    for (const dep of plugin.requires ?? []) {
      const depPlugin = byName.get(dep)
      if (depPlugin !== undefined) visit(depPlugin)
    }
    visiting.delete(plugin.name)
    visited.add(plugin.name)
    sorted.push(plugin)
  }

  for (const p of plugins) visit(p)
  return sorted
}
```

这是经典的 **DFS 后序拓扑排序**：

- `visited`：已完成的节点
- `visiting`：当前递归栈上的节点——如果再次遇到，说明有**循环依赖**，抛错
- 对每个插件：先递归 visit 它的依赖，再把自己加入 sorted

**图示**：

```
插件列表：[C, A, B]，其中 C requires B，B requires A

visit(C):
  visiting = {C}
  C requires B → visit(B):
    visiting = {C, B}
    B requires A → visit(A):
      visiting = {C, B, A}
      A 无依赖
      visited = {A}, sorted = [A]
    visited = {A, B}, sorted = [A, B]
  visited = {A, B, C}, sorted = [A, B, C]

最终安装顺序：A → B → C（依赖先装）
即使列表里 C 排第一，boot 也会重排成 A, B, C
```

**循环依赖检测**：

```
A requires B，B requires A

visit(A):
  visiting = {A}
  A requires B → visit(B):
    visiting = {A, B}
    B requires A → visit(A):
      A 在 visiting 里！→ 抛错 "Circular dependency"
```

---

## 4. 一图看懂子树回滚

```
mount('parent'):
  push(parentScope)                     栈: [parentScope]
  parent.install(ctx):
    ctx.provide(Store, ...)             → parentScope.add(d1)
    ctx.mount('child'):
      push(childScope)                  栈: [parentScope, childScope]
      child.install(ctx):
        ctx.provide(ChildStore)         → childScope.add(d2)
      pop()                             栈: [parentScope]
      parentScope.add(child的Disposable)  ← 子挂到父的 scope
  pop()                                 栈: []

unmount('parent'):
  dispose(parentScope):
    逆序:
      child的Disposable.dispose() → unmount('child') → dispose(childScope) → d2 回滚
      d1 回滚
```

卸载 parent，child 自动跟着消失，所有服务自动撤回。**插件不需要写任何清理代码**——只要 install 时用 `provide`/`mount`，框架保证回滚。

---

## 5. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| `Disposable` | `__exit__` / `contextlib.AbstractContextManager` |
| `DisposableScope` | `contextlib.ExitStack`（LIFO 清理） |
| `Plugin.install(ctx)` | `__enter__` 往共享对象上挂东西 |
| `ctx.mount(child)` | `stack.enter_context(child)` |
| 子树回滚 | 嵌套 ExitStack 退出 |
| `ServiceKey<T>` | Python 无直接对应（TS 独有的编译期类型安全） |
| `requires` + topoSort | `@depends_on` 装饰器 + 拓扑排序 |
| 事务性 install | `try: install() except: scope.dispose()` |

dsh 用 TS 而非 Python，核心原因之一就是 `ServiceKey<T>` 这种"带类型的 key"在 Python 里做不到编译期安全。

---

## 6. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `子树回滚：父插件 mount 子插件，卸载父则子也卸载` —— 验证整棵子树消失
- `卸载被依赖的插件时，依赖方先卸载` —— 验证反向依赖
- `后 provide 覆盖先 provide，先者 dispose 不误删` —— 验证安全回滚
- `install 抛错时已注册的 effect 全部回滚` —— 验证事务性
- `boot 自动拓扑排序` —— 验证依赖先装
- `循环依赖检测` —— 验证抛错

### 调试技巧

**看插件安装顺序**：`host.list()` 返回按安装顺序排列的插件名。在 boot 后打印它，验证拓扑排序是否正确。

**故意制造循环依赖**：写两个互相 requires 的插件，调 `boot`，看报什么错。

**观察 scope 回滚**：在插件的 install 里 `ctx.onDispose(() => console.log('卸载了'))`，然后 unmount，看是否打印。

---

## 7. 常见陷阱与 FAQ

### Q1: 为什么 install 不返回 Disposable 了？

Part 0 的 Plugin.install 返回 Disposable，本章的返回 `void`。因为框架用 scope 栈自动跟踪——install 期间的 `provide`/`mount`/`on` 内部已经把 Disposable add 到当前 scope。插件作者不需要手动管理，减少出错机会。

如果你在 install 里做了**框架不知道的**副作用（比如 `setInterval`），需要用 `ctx.onDispose(() => clearInterval(timer))` 告诉框架怎么回滚。

### Q2: `requires` 和 `ctx.mount` 有什么区别？

- `requires: ['A']`：声明**同级**依赖。host 保证 A 先装，但 A 和你都是根级插件。
- `ctx.mount(child)`：挂**子级**插件。child 的生命周期由你拥有，你卸载时 child 跟着消失。

用法：如果你依赖某个公共服务（如 session log），用 `requires`。如果你想在 install 里创建一个归你管的子组件，用 `ctx.mount`。

### Q3: 如果 child 的 install 抛错，parent 会怎样？

child 的 install 抛错 → child 的 mount 事务性回滚（已注册的 effect 全部撤销）→ **错误向上抛给 parent 的 install** → parent 的 mount 也事务性回滚 → 错误继续向上抛。

所以子插件安装失败会导致父插件也安装失败。这是合理的——父插件可能依赖子插件提供的服务。

### Q4: `track` 在栈为空时不跟踪，会泄漏吗？

如果不在 install 期间调 `ctx.provide`（比如直接在根 context 上调），`track` 不跟踪，返回的 Disposable 由调用方自己管理。这在测试里常见——测试代码直接 `const d = ctx.provide(...)`，用完手动 `d.dispose()`。不会泄漏，但要手动管理。

### Q5: 拓扑排序稳定吗？相同依赖关系下顺序确定吗？

`topoSort` 按列表原始顺序遍历，DFS 后序。相同输入产生相同输出——**是稳定的**。但如果你改变了插件列表的顺序，且插件间没有依赖关系，输出顺序可能变。有依赖关系的部分是确定的（依赖永远先装）。

### Q6: `readonly` 的 `requires` 能在运行时改吗？

`readonly` 是编译期约束，运行时不阻止。但改 `requires` 没意义——boot 时已经读完了，改了也不影响已安装的顺序。

---

## 8. 练习（可选）

1. **三层插件树**：写 parent → child → grandchild 三层，验证 unmount parent 时三层全卸。

2. **兄弟插件**：parent 挂 childA 和 childB 两个兄弟，验证 unmount parent 时两个都卸，且互不影响。

3. **事务性回滚**：写一个插件，install 里先 provide 一个服务，然后抛错。验证服务被回滚（consume 会抛"not provided"）。

4. **拓扑排序**：给 boot 传 `[C, A, B]`（C requires B，B requires A），打印 `host.list()`，验证顺序是 A, B, C。

5. **思考**：如果 child 的 install 里 `ctx.mount` 了 grandchild，但 child 没有把返回的 Disposable 交给 scope（假设忘了 track），会发生什么？
   > 答：grandchild 不会被回滚——泄漏。这就是为什么 `ctx.mount` 内部自动 `track`，不信任插件作者手动管理。

---

## 9. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 万物皆插件 | `Plugin` + `PluginHost` | dsh 的每个包都是一个 plugin |
| 插件树 | `ctx.mount(child)` | dsh boot 时按 profile/bundle 分层组合 |
| 可逆 effect | `DisposableScope` 自动跟踪 | "registrations are effects that unwind" |
| 拓扑序 | `requires` + `topoSort` + 反向依赖卸载 | bundle 按列出的顺序叠加 |
| 事务性 | install 抛错自动回滚 | "mount is transactional" |
| 类型安全服务 | `ServiceKey<T>` | dsh 的 `ctx.sessions` / `ctx.tools` 等 |

---

## 9.5 补充：设计决策对比

### 为什么不用 class 继承？

传统 OOP 用继承扩展功能——基类定义核心，子类覆盖方法。但插件系统不适合继承：

```
继承（不适合）：
  BaseAgent → WithTools(继承) → WithLogging(继承) → WithCache(继承)
  问题：继承链固定、编译期决定、不能运行时增删

插件（适合）：
  host.boot([toolsPlugin, loggingPlugin, cachePlugin])
  优点：运行时增删、顺序自由、可组合
```

dsh 选插件而非继承——因为 agent 的能力（工具、日志、缓存）是**运行时组合**的，不是编译期固定的。

### 为什么不用事件发射器（EventEmitter）？

Node.js 的 EventEmitter 也能做插件通信，但有局限：

| 方面 | EventEmitter | mini-dsh 插件 |
|---|---|---|
| 类型安全 | 无（字符串事件名） | 有（ServiceKey<T>） |
| 生命周期 | 手动管理 | 自动（onDispose） |
| 依赖声明 | 无 | 有（requires） |
| 卸载顺序 | 无保证 | 反向依赖先卸 |

### 为什么用 `Map` 而非普通对象存插件？

```ts
// ✅ 用 Map（mini-dsh 的选择）
private readonly installed = new Map<string, ...>()

// ❌ 用普通对象
private readonly installed: Record<string, ...> = {}
```

Map 的优势：
- 键可以是任意字符串（包括 `__proto__`、`constructor` 等保留字）
- 有 `.size` 属性，O(1) 大小查询
- 迭代顺序是插入顺序（对象键的顺序在 ES2015 后也是插入序，但 Map 更明确）
- 性能更好（V8 优化了 Map）

### Q7: `requires` 检查在 mount 时还是 boot 时？

mount 时。每次 `mount(plugin)` 都检查 `plugin.requires` 里的依赖是否已安装。这比 boot 时统一检查更早发现问题——但要求调用者排好顺序（或用 `boot` 自动拓扑排序）。

### Q8: 插件能访问其他插件的服务吗？

能。通过 `ctx.consume(ServiceKey)` 取出其他插件 provide 的服务。但要在 `requires` 里声明依赖——否则 consume 时服务可能还没 provide。

```ts
definePlugin('my-plugin', (ctx) => {
  const registry = ctx.consume(ToolRegistryKey)  // 取别的插件 provide 的服务
  // ...
}, ['core/tools'])  // 声明依赖，保证 core/tools 先装
```

### Q9: 插件能热加载吗？

mini-dsh 支持——`host.mount(plugin)` 可以在运行时随时调，不限于 boot 时。`mount` 返回 Disposable，`dispose()` 卸载。这让"运行时加插件"成为可能——比如用户执行某个命令时才加载对应工具插件。

### Q10: 为什么插件用函数而不是类？

```ts
// 函数式（mini-dsh 的选择）
definePlugin('my-plugin', (ctx) => { ... })

// 类式（不用）
class MyPlugin implements Plugin { install(ctx) { ... } }
```

函数式更轻量——不需要 `new`、不需要 `this`、不需要继承。插件就是一个"安装函数"——给它 context，它往上面注册东西。这也和 dsh 的"函数式优先"风格一致。

### Q11: boot 和逐个 mount 有什么区别？

`boot(plugins)` 是"批量 mount + 拓扑排序"——自动按 `requires` 依赖排顺序，然后逐个 mount。逐个 `mount` 需要调用者自己排顺序。boot 是便捷方法，底层还是调 mount。

### Q12: 插件能 mount 自己吗？

不能——`mount` 是 `PluginHost` 的方法，插件 install 时拿到的是 `Context`，不是 `PluginHost`。但插件可以通过 `ctx.mount(child)` mount 子插件——Context 暴露了受限的 mount 能力。这是"插件可以组合子插件，但不能自引用"的设计。

---

## 10. 下一章预告

**第 2 章：可逆 effect**——深入 Disposable 的语义。我们会实现 effect 的**事务性**：一次 install 里多个 effect 要么全部成功、要么全部回滚（install 抛错时自动撤销已注册的）。还会引入 `ctx.effect(fn)` 让任意副作用都变成可逆的。

本章的 `DisposableScope` 已经实现了自动跟踪，第 2 章会把它和 `ctx.effect`/`ctx.effectAsync` 结合，展示更复杂的可逆 effect 模式（打开文件→回滚关闭、连数据库→回滚断开、注册定时器→回滚清除）。
