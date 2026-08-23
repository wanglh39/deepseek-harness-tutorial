# 第 1 章：万物皆插件

> **目标**：把 Part 0 的雏形正式化，造出 mini-dsh 的插件系统内核。你将理解 dsh 最核心的信条——"Everything is a Plugin"——以及它如何通过**插件树 + 可逆 effect + 拓扑序**实现"没有特权核心，一切可替换"。
>
> 产出：`packages/mini-dsh/` 的 `core/` 四件套，28 个测试全通过。

---

## 1. dsh 原文怎么说

> *"Every part of the product is a plugin, including the model adapter, the tool registry, the session log, and the agent loop itself, so every part is replaceable from configuration. There is no privileged core to patch: you extend dsh by mounting a plugin beside the others, and registrations are effects that unwind when their plugin unloads."*
>
> *"A running dsh is a plugin tree composed at boot from ordered layers."*

提炼出三个机制：

| 机制 | 含义 | 本章实现 |
|---|---|---|
| **万物皆插件** | 没有特权核心，连 agent loop 都是插件 | `Plugin` 契约 + `PluginHost` |
| **插件树** | 插件可挂子插件，形成树 | `ctx.mount(child)` |
| **可逆 effect** | 注册是副作用，卸载时自动回滚 | `Disposable` + `DisposableScope` |
| **拓扑序** | 依赖先装，卸载时依赖方先撤 | `requires` + `unmount` 反向依赖 |

---

## 2. 核心设计：为什么是"树"而不是"列表"

Part 0 的 `PluginRegistry` 是一个**扁平列表**——插件互相独立。但 dsh 是**树**：

```
host
├── base（模型适配器、工具、持久化…）
│   ├── llm-adapter
│   └── tool-registry
├── web-app（浏览器界面）
└── headless（命令行 runner）
```

为什么用树？因为**子插件的生命周期由父插件拥有**。父插件卸载，子插件整棵消失。这就是 `ctx.mount(child)` 的意义：插件 A 在 install 里挂了 B，B 就归 A 管，卸载 A 时 B 自动回滚。

**类比**：Python 的 `contextlib.ExitStack`。每个 `enter_context()` 进去的 context manager 在 stack 退出时 LIFO 清理。dsh 的插件树就是"嵌套的 ExitStack"——每层插件有自己的 stack，卸载时从叶子往根清理。

---

## 3. 代码导读

### 3.1 `disposable.ts` —— 可逆 effect 的原语

```ts
export interface Disposable {
  dispose(): void
}

export class DisposableScope implements Disposable {
  add(d: Disposable): void   // 纳入 d
  dispose(): void            // 逆序清理所有 d
}
```

**DisposableScope 是"一个插件 install 期间所有副作用的账本"**。install 期间每次 `provide`（注册服务）、每次 `mount`（挂子插件），产生的 Disposable 都 `add` 到这个 scope。卸载时 `scope.dispose()`，一切自动回滚。

关键细节：`disposeAll` 是**逆序**的——后注册的先撤，因为后注册的往往依赖先注册的。

### 3.2 `context.ts` —— 公共黑板 + scope 栈

三个要点：

**(1) 类型安全的服务 key**

```ts
const Logger = serviceKey<(msg: string) => void>('logger')
ctx.provide(Logger, (msg) => console.log(msg))
const log = ctx.consume(Logger)   // 自动推断为 (msg: string) => void
```

`ServiceKey<T>` 让 key 自带类型。`consume` 时自动还原类型，不用 cast。**这是 TS 相对 Python 的优势**——Python 里 `ctx.consume('logger')` 返回 `Any`，得手动 `cast`。

**(2) scope 栈**

```ts
private readonly scopeStack: DisposableScope[] = []
```

install 插件时 `push` 新 scope，install 结束 `pop`。期间所有 `provide`/`mount` 产生的 Disposable 自动 `add` 到栈顶（当前插件的 scope）。**这是子树回滚能自动工作的关键**——插件不需要手动管理 Disposable，框架自动跟踪。

**(3) ctx.mount(child)**

```ts
async mount(plugin: Plugin): Promise<Disposable> {
  const d = await this.mountFn(plugin)  // 实际由 PluginHost 实现
  this.track(d)                          // 跟踪到当前 scope（父插件的 scope）
  return d
}
```

`mountFn` 由 `PluginHost` 注入（打破 Context↔Host 循环依赖）。子插件的 Disposable 被跟踪到父插件的 scope——所以卸载父时，子的 Disposable 也被 dispose，触发子整棵回滚。

### 3.3 `plugin.ts` —— 契约

```ts
export interface Plugin {
  readonly name: string
  readonly requires?: readonly string[]   // 依赖声明
  install(ctx: Context): void | Promise<void>
}
```

比 Part 0 多了 `requires`：声明依赖的插件名。`PluginHost` 保证依赖先装（拓扑序），且卸载被依赖的插件时，依赖方先撤。

### 3.4 `host.ts` —— 插件树生命周期

**mount 流程**：

```
mount(plugin):
  1. 重复检查
  2. 依赖检查（requires 里的必须已装）
  3. push scope → plugin.install(ctx) → pop scope
  4. 记录，返回 Disposable
```

**unmount 流程（子树回滚的核心）**：

```
unmount(name):
  1. 找反向依赖（谁 requires 我）
  2. 先递归 unmount 它们
  3. dispose 我的 scope → 我 install 期间的一切全部回滚
```

第 2 步是"依赖方先撤"：如果 B requires A，卸 A 时先卸 B，否则 B 会拿着已失效的 A 的服务。

第 3 步是"子树回滚"：scope 里有我 provide 的服务 Disposable + 我 mount 的子插件 Disposable。dispose scope → 服务消失 + 子插件 unmount → 子插件的 scope dispose → ……递归到底。

---

## 4. 一图看懂子树回滚

```
mount('parent'):
  push(parentScope)
  parent.install(ctx):
    ctx.provide(Store, ...)     → parentScope.add(d1)
    ctx.mount('child'):
      push(childScope)
      child.install(ctx):
        ctx.provide(ChildStore) → childScope.add(d2)
      pop()
      parentScope.add(child的Disposable)   ← 子挂到父的 scope
  pop()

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

dsh 用 TS 而非 Python，核心原因之一就是 `ServiceKey<T>` 这种"带类型的 key"在 Python 里做不到编译期安全。

---

## 6. 运行

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `子树回滚：父插件 mount 子插件，卸载父则子也卸载` —— 验证整棵子树消失
- `卸载被依赖的插件时，依赖方先卸载` —— 验证反向依赖
- `后 provide 覆盖先 provide，先者 dispose 不误删` —— 验证安全回滚

---

## 7. 练习（可选）

1. **三层插件树**：写 parent → child → grandchild 三层，验证 unmount parent 时三层全卸。
2. **兄弟插件**：parent 挂 childA 和 childB 两个兄弟，验证 unmount parent 时两个都卸，且互不影响。
3. **思考**：如果 child 的 install 里 `ctx.mount` 了 grandchild，但 child 没有把返回的 Disposable 交给 scope（假设忘了 track），会发生什么？（答：grandchild 不会被回滚——泄漏。这就是为什么 `ctx.mount` 内部自动 `track`，不信任插件作者手动管理。）

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 万物皆插件 | `Plugin` + `PluginHost` | dsh 的每个包都是一个 plugin |
| 插件树 | `ctx.mount(child)` | dsh boot 时按 profile/bundle 分层组合 |
| 可逆 effect | `DisposableScope` 自动跟踪 | "registrations are effects that unwind" |
| 拓扑序 | `requires` + 反向依赖卸载 | bundle 按列出的顺序叠加 |
| 类型安全服务 | `ServiceKey<T>` | dsh 的 `ctx.sessions` / `ctx.tools` 等 |

---

## 9. 下一章预告

**第 2 章：可逆 effect**——深入 Disposable 的语义。我们会实现 effect 的**事务性**：一次 install 里多个 effect 要么全部成功、要么全部回滚（install 抛错时自动撤销已注册的）。还会引入 `ctx.effect(fn)` 让任意副作用都变成可逆的。