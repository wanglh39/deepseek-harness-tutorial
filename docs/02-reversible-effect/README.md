# 第 2 章：可逆 effect

> **目标**：深入 Disposable 的语义，让"注册"真正**可逆**且**事务性**。你将理解 dsh 为什么说"registrations are effects that unwind"——不仅卸载时回滚，**install 失败时也自动回滚**。
>
> 产出：Context 新增 `onDispose` / `effect` / `effectAsync` 三个 API，PluginHost.mount 加事务性回滚。新增 10 个测试。

---

## 1. 从第 1 章的遗留问题说起

第 1 章的 `mount` 有个漏洞：

```ts
// 第 1 章的 mount（有 bug）
const scope = new DisposableScope()
ctx._pushScope(scope)
try {
  await plugin.install(ctx)   // ← 如果这里抛错？
} finally {
  ctx._popScope()
}
this.installed.set(name, { plugin, scope })  // ← 还会记录！
```

如果 `install` 抛错：
- scope 里的 Disposable **不会被 dispose**（只有 unmount 才 dispose）
- 插件可能被记录为"已装"（状态不一致）
- 已经 `provide` 的服务残留在 ctx 上——**泄漏**

这就是**事务性**问题：一次 install 要么**全部成功**，要么**全部回滚**，不能留半拉子状态。

---

## 2. dsh 原文怎么说

> *"registrations are effects that unwind when their plugin unloads"*

"unwind"不仅是卸载时回滚，也包括**安装失败时回滚**。dsh 的 Cordis 框架里，plugin install 是一个事务：中途任何一步失败，已产生的 effect 全部撤销，就像这次 install 从没发生过。

---

## 3. 修复：事务性 mount

```ts
// 第 2 章的 mount（事务性）
const scope = new DisposableScope()
ctx._pushScope(scope)
try {
  await plugin.install(ctx)
} catch (error) {
  // ★ 事务性回滚：install 失败，撤销已注册的所有 effect
  ctx._popScope()
  scope.dispose()      // ← 逆序 dispose 所有已 provide/mount 的
  throw error          // ← 错误继续抛出
}
ctx._popScope()
this.installed.set(name, { plugin, scope })
```

关键就是 `catch` 里 `scope.dispose()`——把 install 期间积累的所有 effect 一次性撤销，然后重新抛错。插件不会被记录为已装。

### 子插件失败的事务性

如果 parent.install 里 `ctx.mount(child)` 失败：

```
parent.install:
  ctx.mount(childA)  → 成功，childA 的 Disposable 纳入 parent.scope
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

---

## 4. 新 API：把任意副作用变可逆

第 1 章只有 `provide`（注册服务）是可逆的。但插件经常有**非服务**的副作用：打开文件、设定时器、建连接……这些也要可逆。本章加三个 API：

### 4.1 `ctx.onDispose(fn)` —— 最简单

```ts
const timer = setInterval(() => heartbeat(), 1000)
ctx.onDispose(() => clearInterval(timer))   // 卸载/回滚时自动清除
```

只提供一个"撤销函数"。类比 Python `stack.callback(fn)`。

### 4.2 `ctx.effect(run)` —— run + undo 绑定

```ts
ctx.effect(() => {
  const handle = openFile(path)    // 做事
  return () => closeFile(handle)   // 返回撤销
})
```

`effect` 先执行 `run`（产生副作用），把返回的 undo 函数跟踪到 scope。比 `onDispose` 安全——run 和 undo 绑在一起，**不会忘记注册 undo**。

### 4.3 `ctx.effectAsync(run)` —— 异步版

```ts
await ctx.effectAsync(async () => {
  const conn = await connectDB()
  return () => conn.close()
})
```

---

## 5. 三个 API 的实现（极简）

```ts
onDispose(fn: () => void): void {
  this.track({ dispose: fn })           // 包成 Disposable，跟踪到 scope
}

effect(run: () => () => void): void {
  const undo = run()                    // 先执行副作用
  this.track({ dispose: undo })         // 再跟踪 undo
}

async effectAsync(run: () => Promise<() => void>): Promise<void> {
  const undo = await run()
  this.track({ dispose: undo })
}
```

核心都是 `this.track()`——把 Disposable 纯入当前 scope 栈顶。**统一抽象**：所有可逆 effect 最终都是一个 Disposable，scope 统一管理回滚。

---

## 6. Python 类比

| 本章 API | Python 类比 |
|---|---|
| `ctx.onDispose(fn)` | `stack.callback(fn)` |
| `ctx.effect(run)` | `undo = run(); stack.callback(undo)` |
| 事务性回滚 | `try: ... except: stack.close(); raise` |
| `DisposableScope` | `contextlib.ExitStack` |

Python 里要实现事务性 install，通常这样写：

```python
stack = ExitStack()
try:
    plugin.install(ctx, stack)   # 往 stack 里塞 callback
except Exception:
    stack.close()                # 回滚
    raise
```

dsh 用 TS 把这个模式固化到框架里，插件作者不用手动管 stack——`provide`/`mount`/`effect` 自动跟踪。

---

## 7. 运行

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `install 抛错 → 已 provide 的服务回滚` —— 事务性核心
- `install 抛错 → 已 onDispose 的被调用` —— effect 也回滚
- `子插件 mount 失败 → 父插件也回滚` —— 嵌套事务
- `先成功的子插件在后续失败时也回滚` —— childA 因 childB 失败而回滚

---

## 8. 练习（可选）

1. **effect 链**：在一个插件里用 `effect` 打开 3 个"文件"（模拟），验证 unmount 时 3 个都关闭，且**逆序**关闭。
2. **事务性边界**：写一个插件，先 `provide` 服务 A，再 `provide` 服务 B，再抛错。验证 A 和 B 都回滚（不只 B）。
3. **思考**：如果 `effect` 的 `run` 本身就抛错（还没返回 undo），会发生什么？（答：effect 不会 track 任何东西，错误冒泡到 mount 的 catch，scope.dispose 回滚之前已 track 的。run 的副作用如果已经产生了但没返回 undo，就会泄漏——这是 effect 的契约要求：run 要么成功返回 undo，要么抛错前自己清理。）

---

## 9. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| effect 可逆 | `onDispose` / `effect` / `effectAsync` | Cordis 的 effect 语义 |
| 事务性 install | mount catch → scope.dispose | "unwind when plugin unloads" 含失败场景 |
| 统一抽象 | 所有 effect 都是 Disposable，scope 统一管 | Cordis 的 reversible effect |

---

## 10. 下一章预告

**第 3 章：类型化事件**——把 Part 0 的 `EventBus` 整合进 mini-dsh 的 Context。实现 dsh 的三种事件域：**Session 事件（持久）**、**Agent 事件（实时）**、**waterfall 事件（须调 next 委托）**。事件注册也是可逆 effect，自动跟踪到 scope。