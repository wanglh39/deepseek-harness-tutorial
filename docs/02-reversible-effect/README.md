# 第 2 章：可逆 effect

> **目标**：深入 Disposable 的语义，让"注册"真正**可逆**且**事务性**。你将理解 dsh 为什么说"registrations are effects that unwind"——不仅卸载时回滚，**install 失败时也自动回滚**。
>
> 产出：Context 新增 `onDispose` / `effect` / `effectAsync` 三个 API，PluginHost.mount 加事务性回滚。新增 10 个测试。

---

## 1. 设计动机：为什么需要事务性

### 1.1 从第 1 章的遗留问题说起

第 1 章的 `mount` 有个漏洞。如果 `install` 抛错：

```ts
// 假设 mount 没有事务性回滚
const scope = new DisposableScope()
ctx._pushScope(scope)
try {
  await plugin.install(ctx)   // ← 如果这里抛错？
} finally {
  ctx._popScope()
}
this.installed.set(name, { plugin, scope })  // ← 还会记录！
```

问题：
1. scope 里的 Disposable **不会被 dispose**（只有 unmount 才 dispose）
2. 插件可能被记录为"已装"（状态不一致）
3. 已经 `provide` 的服务残留在 ctx 上——**泄漏**

### 1.2 为什么这很严重？

想象一个插件 install 时先 `provide` 了数据库连接服务，然后 mount 子插件时失败了：

```
plugin.install:
  ctx.provide(DbKey, dbConnection)   ← 服务已挂到 ctx
  ctx.mount(child)                   ← 失败！抛错
```

如果没有事务性回滚：
- `dbConnection` 残留在 ctx 上，别的插件可能 consume 到一个**半初始化**的连接
- 插件没被记录为已装，但它的副作用还在——**幽灵状态**
- 后续调试极难定位：明明没装成功，为什么 ctx 上有东西？

**事务性的承诺**：一次 install 要么**全部成功**，要么**全部回滚**，就像这次 install 从没发生过。这是 dsh "unwind" 的完整含义——不仅是卸载时回滚，也包括**安装失败时回滚**。

### 1.3 心智模型：数据库事务

你熟悉数据库事务：

```python
try:
    db.begin()
    db.execute("INSERT ...")
    db.execute("UPDATE ...")
    db.commit()
except:
    db.rollback()   # 一切撤销，就像从没发生过
    raise
```

dsh 的 plugin install 就是这样的"事务"：
- `begin` = push 新 scope
- `execute` = provide / mount / effect（往 scope 里积累 effect）
- `commit` = pop scope，记录插件为已装
- `rollback` = pop scope + **scope.dispose()**（撤销所有 effect）

---

## 2. dsh 原文怎么说

> *"registrations are effects that unwind when their plugin unloads"*

"unwind"不仅指卸载时回滚，也包括**安装失败时回滚**。dsh 的 Cordis 框架里，plugin install 是一个事务：中途任何一步失败，已产生的 effect 全部撤销，就像这次 install 从没发生过。

---

## 3. 修复：事务性 mount

### 3.1 代码

```ts
async mount(plugin: Plugin): Promise<Disposable> {
  // ...重复检查、依赖检查...

  const scope = new DisposableScope()
  this.rootCtx._pushScope(scope)
  try {
    await plugin.install(this.rootCtx)
  } catch (error) {
    // ★ 事务性回滚
    this.rootCtx._popScope()
    scope.dispose()      // 逆序 dispose 所有已 provide/mount 的
    throw error          // 错误继续抛出
  }
  this.rootCtx._popScope()

  this.installed.set(plugin.name, { plugin, scope })
  this.order.push(plugin.name)
  return { dispose: () => this.unmount(plugin.name) }
}
```

逐行讲解 catch 块：
- `this.rootCtx._popScope()`：先 pop scope（恢复栈状态）
- `scope.dispose()`：**核心**——逆序 dispose install 期间积累的所有 Disposable
- `throw error`：错误继续向上抛，让调用方知道安装失败了
- **注意**：`this.installed.set(...)` 在 catch 之后——抛错时不会执行，插件不会被记录为已装

### 3.2 子插件失败的事务性

如果 parent.install 里 `ctx.mount(child)` 失败，事务性会**层层冒泡**：

```
parent.install:
  ctx.mount(childA)  → 成功，childA 的 Disposable 纯入 parent.scope
  ctx.mount(childB)  → childB.install 抛错
    ↓
    childB 的 mount catch → dispose childB.scope（回滚 childB 已注册的）→ throw
    ↓
  错误冒泡到 parent.install
    ↓
  parent 的 mount catch → dispose parent.scope
    → 逆序 dispose：childB 的（已回滚，幂等）→ childA 的 Disposable
      → unmount childA → dispose childA.scope → childA 的服务消失
    → parent 自己 provide 的服务消失
  → throw
```

**整个 parent install 是一个事务**：childB 失败 → childA 也回滚 → parent 回滚。从外部看，parent 就像从没被 mount 过。

### 3.3 图示：事务回滚过程

```
parent.install 开始
  │
  ├─ ctx.provide(ServiceA, ...)     scope: [d_serviceA]
  │
  ├─ ctx.mount(childA)
  │    ├─ childA.install:
  │    │    ctx.provide(ChildService, ...)  childScope: [d_child]
  │    └─ 成功 → parentScope: [d_serviceA, d_childA]
  │
  ├─ ctx.mount(childB)
  │    ├─ childB.install:
  │    │    ctx.provide(BadService, ...)   childBScope: [d_bad]
  │    └─ 抛错！
  │         ↓ childB mount catch:
  │           dispose childBScope → d_bad 回滚
  │           throw 错误
  │
  └─ 错误冒泡到 parent.install
       ↓ parent mount catch:
         dispose parentScope（逆序）:
           1. d_childA.dispose() → unmount childA → dispose childAScope → d_child 回滚
           2. d_serviceA.dispose() → ServiceA 从 ctx 消失
         throw 错误

结果：ctx 干干净净，没有任何残留，parent 未记录为已装
```

---

## 4. 新 API：把任意副作用变可逆

第 1 章只有 `provide`（注册服务）是可逆的。但插件经常有**非服务**的副作用：打开文件、设定时器、建连接……这些也要可逆。本章加三个 API。

### 4.1 `ctx.onDispose(fn)` —— 最简单

```ts
const timer = setInterval(() => heartbeat(), 1000)
ctx.onDispose(() => clearInterval(timer))   // 卸载/回滚时自动清除
```

**用法**：你已经做了某件事（`setInterval`），只想告诉框架"回滚时调这个函数"。

**Python 类比**：

```python
timer = setInterval(heartbeat, 1000)
stack.callback(lambda: clearInterval(timer))  # contextlib.ExitStack
```

**陷阱**：onDispose 要求你自己保证"做事"和"注册撤销"配对。如果做了事但忘了 onDispose，就泄漏了。`effect` 解决这个问题。

### 4.2 `ctx.effect(run)` —— run + undo 绑定

```ts
ctx.effect(() => {
  const handle = openFile(path)    // 做事
  return () => closeFile(handle)   // 返回撤销
})
```

**用法**：把"做事"和"返回撤销"绑在一个函数里。`effect` 先执行 `run`，把返回的 undo 跟踪到 scope。

**为什么比 onDispose 安全**：

```ts
// onDispose 模式：做事和注册撤销分离，容易漏
const handle = openFile(path)
ctx.onDispose(() => closeFile(handle))  // 忘了这行就泄漏

// effect 模式：run 和 undo 绑在一起，不可能漏
ctx.effect(() => {
  const handle = openFile(path)
  return () => closeFile(handle)  // 必须返回 undo，否则类型不对
})
```

`effect` 的类型签名 `run: () => () => void` 强制你返回一个 undo 函数——**类型系统帮你检查配对**。

### 4.3 `ctx.effectAsync(run)` —— 异步版

```ts
await ctx.effectAsync(async () => {
  const conn = await connectDB()     // 异步做事
  return () => conn.close()          // 同步撤销（也可以异步，但 scope.dispose 是同步的）
})
```

**用法**：当"做事"是异步的（连数据库、网络请求）。`await effectAsync` 确保副作用完成后再继续。

---

## 5. 三个 API 的实现（逐行讲解）

```ts
// onDispose：包成 Disposable，跟踪到 scope
onDispose(fn: () => void): void {
  this.track({ dispose: fn })
}

// effect：先执行 run，再跟踪 undo
effect(run: () => () => void): void {
  const undo = run()            // 先执行副作用
  this.track({ dispose: undo }) // 再跟踪 undo
}

// effectAsync：异步版
async effectAsync(run: () => Promise<() => void>): Promise<void> {
  const undo = await run()
  this.track({ dispose: undo })
}
```

**核心都是 `this.track()`**——把 Disposable 纯入当前 scope 栈顶。**统一抽象**：所有可逆 effect 最终都是一个 Disposable，scope 统一管理回滚。

`track` 的实现（第 1 章已讲）：

```ts
private track(d: Disposable): void {
  const top = this.scopeStack[this.scopeStack.length - 1]
  if (top !== undefined) {
    top.add(d)   // add 到当前正在 install 的插件的 scope
  }
}
```

**如果不在 install 期间调**（栈为空）：`track` 不跟踪，Disposable 由调用方自己管。这在测试里常见。

---

## 6. effect 的逆序回滚

scope dispose 时是**逆序**的（后注册的先撤）。为什么？

```ts
// 插件 install：
ctx.effect(() => {
  const db = openDB()                    // ① 先开数据库
  return () => db.close()
})
ctx.effect(() => {
  const cache = new Cache(db)            // ② 再建缓存（依赖 db）
  return () => cache.destroy()
})

// 回滚时（逆序）：
//   先 cache.destroy()  ← ② 先撤（释放对 db 的引用）
//   再 db.close()       ← ① 后撤
```

如果正序回滚：先 `db.close()`，再 `cache.destroy()`——cache 持有已关闭的 db，可能崩溃。**逆序保证依赖方先撤**。

---

## 7. Python 类比

| 本章 API | Python 类比 |
|---|---|
| `ctx.onDispose(fn)` | `stack.callback(fn)` |
| `ctx.effect(run)` | `undo = run(); stack.callback(undo)` |
| `ctx.effectAsync(run)` | `undo = await run(); stack.callback(undo)` |
| 事务性回滚 | `try: ... except: stack.close(); raise` |
| `DisposableScope` | `contextlib.ExitStack` |
| 逆序回滚 | ExitStack 的 LIFO 顺序 |

Python 里要实现事务性 install：

```python
from contextlib import ExitStack

stack = ExitStack()
try:
    plugin.install(ctx, stack)   # 往 stack 里塞 callback
except Exception:
    stack.close()                # 回滚（LIFO）
    raise
```

dsh 用 TS 把这个模式固化到框架里，插件作者不用手动管 stack——`provide`/`mount`/`effect` 自动跟踪。

---

## 8. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `install 抛错 → 已 provide 的服务回滚` —— 事务性核心
- `install 抛错 → 已 onDispose 的被调用` —— effect 也回滚
- `子插件 mount 失败 → 父插件也回滚` —— 嵌套事务
- `先成功的子插件在后续失败时也回滚` —— childA 因 childB 失败而回滚
- `effect 的 undo 逆序执行` —— 验证回滚顺序

### 调试技巧

**观察回滚顺序**：在 effect 的 undo 里加 `console.log`，然后触发回滚，看打印顺序是否逆序。

**故意制造 install 失败**：写一个插件，install 里先 provide 服务再抛错，然后尝试 consume 该服务，验证会抛 "not provided"。

---

## 9. 常见陷阱与 FAQ

### Q1: `effect` 的 `run` 本身抛错会怎样？

```ts
ctx.effect(() => {
  const x = doSomething()       // ← 如果这里抛错？
  return () => undo(x)
})
```

`run` 抛错 → `effect` 不会 track 任何东西（`const undo = run()` 这行就炸了）→ 错误冒泡到 mount 的 catch → `scope.dispose()` 回滚之前已 track 的 effect。

**但**：如果 `run` 在抛错前已经产生了副作用（比如 `doSomething` 做了一半），且没返回 undo，这个副作用就**泄漏**了。这是 `effect` 的契约要求：**run 要么成功返回 undo，要么抛错前自己清理**。

### Q2: `effectAsync` 的 undo 可以是异步吗？

当前实现里 `track({ dispose: undo })` 的 dispose 是同步的（`Disposable.dispose(): void`）。如果 undo 需要异步清理（如 `await conn.close()`），当前 API 不直接支持。

dsh 的真实实现有 `DisposableAsync`。mini-dsh 简化了——大多数清理（取消监听、删服务引用）是同步的。如果需要异步清理，可以在 undo 里启动一个 fire-and-forget 的 Promise（不理想但能工作）。

### Q3: 事务性回滚时，如果某个 dispose 也抛错会怎样？

当前实现里 `disposeAll` 依次调 dispose，如果某个抛错，后续的 dispose **不会执行**——部分回滚。

dsh 的真实实现会 catch 每个 dispose 的错误，确保全部尝试。mini-dsh 简化了——dispose 通常不抛错（都是删引用、清监听）。如果担心，可以在 dispose 里 try-catch。

### Q4: `onDispose` 和 `effect` 该用哪个？

规则：
- 如果你已经做了事，只想注册撤销 → `onDispose`
- 如果你想把"做事 + 返回撤销"绑在一起 → `effect`（更安全）
- 异步做事 → `effectAsync`

实践中 `effect` 更推荐——类型系统强制你返回 undo，不容易漏。

### Q5: scope dispose 后还能 add 吗？

能，但会**立即 dispose** 新加的：

```ts
// DisposableScope.add:
if (this._disposed) {
  d.dispose()    // 已 dispose，立即清理避免泄漏
  return
}
this.items.push(d)
```

这是防泄漏设计——scope 已回滚，新加的 effect 没地方存，立即清理。

---

## 10. 练习（可选）

1. **effect 链**：在一个插件里用 `effect` 打开 3 个"文件"（模拟），验证 unmount 时 3 个都关闭，且**逆序**关闭。

2. **事务性边界**：写一个插件，先 `provide` 服务 A，再 `provide` 服务 B，再抛错。验证 A 和 B 都回滚（不只 B）。

3. **嵌套事务**：parent mount childA（成功）+ childB（失败），验证 childA 也回滚。

4. **effect run 抛错**：写一个 `ctx.effect(() => { throw new Error('oops') })`，验证之前已 track 的 effect 仍能回滚。

5. **思考**：如果 `effect` 的 `run` 本身就抛错（还没返回 undo），会发生什么？
   > 答：effect 不会 track 任何东西，错误冒泡到 mount 的 catch，scope.dispose 回滚之前已 track 的。run 的副作用如果已经产生了但没返回 undo，就会泄漏——这是 effect 的契约要求：run 要么成功返回 undo，要么抛错前自己清理。

---

## 11. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| effect 可逆 | `onDispose` / `effect` / `effectAsync` | Cordis 的 effect 语义 |
| 事务性 install | mount catch → scope.dispose | "unwind when plugin unloads" 含失败场景 |
| 统一抽象 | 所有 effect 都是 Disposable，scope 统一管 | Cordis 的 reversible effect |
| 逆序回滚 | disposeAll 从末尾遍历 | ExitStack LIFO |

---

## 10.5 补充：可逆 effect 深入

### effect vs onDispose 的区别

```ts
// onDispose：手动注册清理函数
ctx.onDispose(() => server.close())

// effect：同步 effect，自动注册清理
ctx.effect(() => {
  const interval = setInterval(tick, 1000)
  return () => clearInterval(interval)  // 返回清理函数
})

// effectAsync：异步 effect
await ctx.effectAsync(async () => {
  const conn = await db.connect()
  return () => conn.close()  // 返回同步清理
})
```

`effect` 是 `onDispose` 的语法糖——把%8更声明式。`onDispose` 需要手动拆"setup"和"cleanup"，`effect` 把它们放在一起：

```ts
// onDispose 方式（分离）
const interval = setInterval(tick, 1000)
ctx.onDispose(() => clearInterval(interval))

// effect 方式（合并）
ctx.effect(() => {
  const interval = setInterval(tick, 1000)
  return () => clearInterval(interval)
})
```

`effect` 的好处：setup 和 cleanup 在同一个闭包里，不容易忘记 cleanup。

### 事务性 install 详解

```
mount(plugin) 的执行：

1. 创建新 scope
2. 执行 plugin.install(ctx)
   ├─ 成功 → scope 交给插件，mount 完成
   └─ 抛错 → scope.dispose()（回滚所有已注册的 effect）
            → mount 失败，抛出原始错误
```

为什么要在出错时回滚？因为 install 可能注册了一半的 effect：

```ts
definePlugin('my-plugin', (ctx) => {
  ctx.provide(ServiceKey, service)       // ① 注册服务
  const server = startServer()           // ② 起服务
  ctx.onDispose(() => server.close())    // ③ 注册清理

  // ④ 如果这里抛错：
  throw new Error('something went wrong')
  
  // ①②③ 已经执行了！不回滚的话：
  // - 服务注册了但插件没 mount
  // - server 起了但没人管
  // - 清理函数注册了但不会被调用
})
```

事务性 install 保证：install 抛错时，①②③ 全部回滚——服务撤销、server 关闭、清理函数执行。

### LIFO 回滚顺序

```
注册顺序：A → B → C
回滚顺序：C → B → A（LIFO，后进先出）

为什么 LIFO？
  A 注册了服务
  B 用 A 的服务起了 server
  C 用 B 的 server 注册了路由

  回滚要先撤 C（路由）F再撤 B（server）再撤 A（服务）
  如果先撤 A，B 和 C 还引用 A 的服务 → 崩
```

LIFO 保证依赖关系正确——后注册的（依赖多的）先回滚。

### effectAsync 的注意事项

```ts
await ctx.effectAsync(async () => {
  const conn = await db.connect()  // 异步 setup
  return () => conn.close()        // 同步 cleanup
})
```

- setup 是异步的（`await db.connect()`）
- cleanup 是同步的（`conn.close()`）
- 为什么 cleanup 不同步？因为 dispose 是同步的（`scope.dispose()` 不 await）——如果 cleanup 是异步的，dispose 要改成 async，影响整个卸载链。mini-dsh 简化为同步 cleanup。

### 和 Python ExitStack 的对比

```python
from contextlib import ExitStack

with ExitStack() as stack:
    conn = stack.enter_context(db.connect())
    server = stack.enter_context(start_server())
    # ... 用 conn 和 server
# 退出 with 时，自动逆序调用 conn.close() 和 server.close()
```

mini-dsh 的 `DisposableScope` 就是 TypeScript 版的 `ExitStack`：
- `ctx.onDispose(fn)` ≈ `stack.callback(fn)`
- `scope.dispose()` ≈ `stack.close()`
- LIFO 回滚顺序一致

### Q5: effect 的清理函数能是 async 吗？

mini-dsh 不支持——`dispose()` 是同步的。如果清理需要 async（如 `await conn.close()`），用 `effectAsync` 的返回值不行——因为 dispose 不 await。

解决方案：在清理函数里启动一个"fire-and-forget"的 async：
```ts
ctx.onDispose(() => { void conn.close() })  // 不 await，fire-and-forget
```

但这不保证清理完成——真实 dsh 有 `disposeAsync`，mini-dsh 简化了。

### Q6: 多次调 dispose 会怎样？

第二次调 `scope.dispose()` 是 no-op——`disposed` 标志为 true，直接返回。这防止重复清理。

### Q7: onDispose 注册的函数能抛错吗？

能，但会中断后续清理。mini-dsh 不 catch dispose 里的错误——如果一个 dispose 抛错，后面的不会执行。真实 dsh 用 try/catch 包每个 dispose，保证全部执行。

### Q8: effect 和 onDispose 能在 dispose 后再调吗？

不能——`disposed` 后调 `onDispose` 会被忽略（或抛错，取决于实现）。scope 已关闭，不能再注册。这类似 Python `ExitStack.close()` 后不能再 `enter_context`。

### Q9: effect 和 RAII 的关系？

RAII（Resource Acquisition Is Initialization）是 C++ 的资源管理模式——构造即获取，析构即释放。mini-dsh 的 effect 是 RAII 的 TypeScript 版：

```
C++ RAII:
  { ifstream file("path"); ... }  // 构造=打开，析构=关闭

TS effect:
  ctx.effect(() => { const f = open(); return () => close(f) })  // setup=打开，cleanup=关闭
```

### Q10: 为什么不用 try/finally？

try/finally 只在同步代码块内有效——插件 mount 后长期运行，不能包在 try 里。且不支持组合多个 effect、不支持逆序回滚。DisposableScope 解决了这些。

### Q11: effectAsync 的 setup 失败会怎样？

`db.connect()` 抛错 → effectAsync 抛错 → mount catch → scope.dispose() 回滚已注册的 effect → mount 失败。setup 失败等同于 install 失败——事务性保证。

### Q12: 多个 scope 能嵌套吗？

能——`ctx.mount(child)` 创建子 scope，子 scope 的 dispose 先于父 scope。这是插件树（第 1 章）的体现——子插件先卸载，父插件后卸载。

### Q13: effect 注册的清理函数会被调用几次？

恰好一次——`scope.dispose()` 时调一次。`disposed` 标志保证不重复调用。

---

## 11.5 可逆 effect 的设计哲学

### 为什么不用 GC 管理资源？

JavaScript 有 GC（垃圾回收），为什么还要手动 dispose？

```
GC 管内存：    let obj = { ... }  → 不用后 GC 自动回收内存
GC 不管资源：  openFile() → 文件描述符不会自动关闭
              setInterval() → 定时器不会自动停止
              connectDB() → 连接不会自动断开
```

GC 只管"内存回收"，不管"资源释放"。文件描述符、网络连接、定时器、事件监听——这些是**外部资源**，GC 不知道怎么释放。必须手动调 close/stop/disconnect。

Disposable 模式就是"手动释放的自动化框架"——你告诉框架怎么释放（undo），框架在合适的时机（unmount/回滚）自动调。

### 为什么逆序释放？

逆序（LIFO）保证**依赖方先释放**：

```
注册顺序：A → B(A) → C(B)    // C 依赖 B，B 依赖 A
释放顺序：C → B → A           // 先释放 C，它还持有有效的 B 和 A
                                // 再释放 B，它还持有有效的 A
                                // 最后释放 A
```

如果正序释放 A → B → C：释放 A 时 B 和 C 还引用 A → use-after-free。这和 C++ 的析构顺序一致——成员变量按声明逆序析构。

### effect vs React useEffect

React 的 `useEffect` 也是"setup + cleanup"模式：

```tsx
// React
useEffect(() => {
  const timer = setInterval(tick, 1000)
  return () => clearInterval(timer)  // cleanup
}, [])
```

```ts
// mini-dsh
ctx.effect(() => {
  const timer = setInterval(tick, 1000)
  return () => clearInterval(timer)  // undo
})
```

| 方面 | React useEffect | mini-dsh effect |
|---|---|---|
| 触发时机 | 依赖数组变化时 | 插件 unmount 时 |
| 多次执行 | 依赖变了重新 setup | 只 setup 一次 |
| 事务性 | 无 | 有（install 失败全部回滚） |
| 逆序 | 是 | 是 |

同一个模式，不同生命周期——React effect 是"渲染生命周期"的可逆 effect，mini-dsh effect 是"插件生命周期"的可逆 effect。

### 事务性 vs try/finally

```ts
// try/finally：手动管理，每个资源都要包
const timer = setInterval(tick, 1000)
try { doSomething() } finally { clearInterval(timer) }

// effect：框架管理，自动逆序、自动回滚
ctx.effect(() => {
  const timer = setInterval(tick, 1000)
  return () => clearInterval(timer)
})
doSomething()  // 抛错时 mount catch 自动 dispose scope
```

try/finally 的问题：每个资源都要手动包、多个资源的顺序要自己管、嵌套缩进深。effect 的优势：框架自动逆序 dispose、多个 effect 自动组合、事务性自动回滚。

### 从 Disposable 到 AsyncDisposable

mini-dsh 的 `Disposable.dispose(): void` 是同步的。真实场景中有些清理需要异步（如 `await conn.close()`）。ES2025 提案有 `Symbol.asyncDispose`，类似 Python 的 `__aexit__`。mini-dsh 简化为同步 dispose——大多数清理（删引用、清监听、clearInterval）是同步的，够用。

### effect 在 mini-dsh 各章的实际使用

| 章 | 用法 | effect 做了什么 |
|---|---|---|
| 03 类型化事件 | `bus.on(...)` → `ctx.onDispose(off)` | 事件监听器随插件卸载自动移除 |
| 05 Seam | `provideSeam` → `ctx.onDispose(撤销)` | provider 切换时自动清理旧 provider |
| 08 LLM 适配器 | `setInterval(heartbeat)` → `ctx.effect(...)` | 心跳定时器随插件卸载自动清除 |
| 11 HTTP server | `server.listen()` → `ctx.effect(...)` | HTTP server 随插件卸载自动关闭 |

每一章都在用 effect——它是 mini-dsh 的"通用资源管理工具"。掌握了 effect，你就掌握了 dsh 管理副作用的统一方式。

### 事务性的边界

事务性保证的是 **install 期间的 effect 回滚**。但 install 成功后的运行期间，effect 产生的副作用不受事务保护——它们在 unmount 时才 dispose。这是设计如此：install 是"原子操作"（要么全成功要么全回滚），运行是"长期操作"（副作用持续到 unmount）。

### DisposableScope 的内存模型

```
DisposableScope:
  items: Disposable[]     ← 数组，跟踪所有已注册的 Disposable
  _disposed: boolean      ← 是否已 dispose

add(d):
  if _disposed → d.dispose() 立即清理（防泄漏）
  else → items.push(d)

dispose():
  if _disposed → return（幂等）
  _disposed = true
  for i from items.length-1 to 0:  ← 逆序
    items[i].dispose()
```

items 数组是"回滚栈"——push 是注册，逆序 pop+dispose 是回滚。`_disposed` 标志保证幂等——多次调 dispose 不会重复清理。

---

## 12. 下一章预告

**第 3 章：类型化事件**——把 Part 0 的 `EventBus` 整合进 mini-dsh 的 Context。实现 dsh 的三种事件域：**Session 事件（持久）**、**Agent 事件（实时）**、**waterfall 事件（须调 next 委托）**。事件注册也是可逆 effect，自动跟踪到 scope。
