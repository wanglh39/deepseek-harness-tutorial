# 第 3 章：类型化事件

> **目标**：把 Part 0 的 EventBus 整合进 mini-dsh 的 Context，实现 dsh 两种事件执行模式——**serial**（广播观察）和 **waterfall**（洋葱模型拦截链）。事件注册成为**可逆 effect**，卸载/回滚时自动撤销。
>
> 产出：`event-bus.ts`（SerialBus + WaterfallBus），Context 新增 4 个事件 API，新增 13 个测试。

---

## 1. dsh 的事件体系

dsh 说："Events are the extension points, and picking the right domain is the first decision in most changes."

三种事件域 + 两种执行模式：

| 事件域 | 用途 | 执行模式 | 本章 |
|---|---|---|--- |
| **Session 事件** | 持久事实，append 到日志 + 广播 | serial | 第 4 章深入 |
| **Agent 事件** (`agent/*`) | 实时观察/拦截进行中的工作 | waterfall + serial | 本章 |
| **Capability 事件** (`fs/*` `tools/*`) | 给 seam 挂策略/适配器 | waterfall | 第 5、7 章 |

两种执行模式：

| 模式 | 语义 | 监听器要调 next? | 类比 |
|---|---|---|---|
| **serial** | 依次 await，独立观察 | 不需要 | Python 信号/观察者 |
| **waterfall** | 洋葱链条，可拦截/改写/拒绝 | **必须** | Koa 中间件 |

> dsh 原文："`agent/pre-step`, `agent/request`, `llm/stream`, and the three `tools/*` events are waterfalls, whose listeners must call `next()` to delegate; `agent/turn-stopping` is serial and has no `next()`."

---

## 2. Serial 事件

和 Part 0 的 EventBus 类似，但现在**整合进 Context**，注册自动跟踪到 scope：

```ts
// 注册（自动可逆）
ctx.on<{ msg: string }>('greeting', (p) => console.log(p.msg))

// 触发
await ctx.emit('greeting', { msg: 'hi' })
```

多个监听器按注册顺序依次 `await`，互不干涉（除了顺序）。用于"广播观察"——多个插件各自记录/响应同一事件。

---

## 3. Waterfall 事件（核心新概念）

### 3.1 洋葱模型

waterfall 的监听器形成一个**链条**，每个像 Koa 中间件：

```ts
ctx.onWaterfall<Request, Response>('agent/request', async (req, next) => {
  // ① 前置处理（next 之前）
  console.log('before LLM')

  const res = await next(req)   // ② 委托给下一层（最终调 LLM）

  // ③ 后置处理（next 之后）
  console.log('after LLM')
  return res
})
```

执行顺序（两个 handler A、B + terminal）：

```
A-before → B-before → terminal → B-after → A-after
```

像洋葱：A 包 B 包 terminal，从外往里进，再从里往外出。

### 3.3 三种拦截方式

```ts
// 1. 拦截：不调 next，直接返回（terminal 不执行）
ctx.onWaterfall('req', async (p, next) => {
  return { error: 'rejected' }   // 链条在此终止
})

// 2. 改写 payload
ctx.onWaterfall('req', async (p, next) => {
  return next({ ...p, extra: 'injected' })   // 给下游注入数据
})

// 3. 改写返回值（后置加工）
ctx.onWaterfall('req', async (p, next) => {
  const r = await next(p)
  return { ...r, wrapped: true }   // 加工下游结果
})
```

### 3.4 terminal —— 链条尽头

```ts
const result = await ctx.emitWaterfall('req', payload, async (p) => {
  // terminal：真正的工作（如调 LLM）
  return await callLLM(p)
})
```

`terminal` 是链条的尽头。如果所有 handler 都调 next，最终执行 terminal。如果某个 handler 不调 next，terminal 不执行（被拦截）。

**dsh 里 terminal 是什么？** 对 `agent/request`，terminal 是"真正发 LLM 请求"；对 `tools/execute`，terminal 是"真正执行工具"。waterfall handler 在 terminal 周围织拦截层（日志、审批、重试……）。

---

## 4. 实现：洋葱模型

```ts
async emitWaterfall<P, R>(event, payload, terminal): Promise<R> {
  const list = this.handlers.get(event) ?? []
  // 从 terminal 开始，逆序包装每个 handler
  let chain = terminal
  for (let i = list.length - 1; i >= 0; i--) {
    const handler = list[i]!
    const prev = chain
    chain = (p) => handler(p, prev)   // handler 的 next = prev（下一层）
  }
  return chain(payload)
}
```

逆序包装：先注册的 handler 在最外层（最先预处理、最后后置）。每个 handler 的 `next` 就是"下一层 chain"。

---

## 5. 事件是可逆 effect

```ts
// context.ts
on<T>(event: string, handler): Disposable {
  const d = this.eventBus.serial.on(event, handler)
  this.track(d)          // ★ 自动跟踪到当前 scope
  return d
}
```

`track` 把监听器的 Disposable 纯入当前插件的 scope。于是：

- **unmount 插件** → scope.dispose → 监听器自动移除
- **install 失败** → 事务性回滚 → 已注册的监听器自动撤销

事件注册和 `provide`/`mount`/`effect` 一样，**统一是可逆 effect**，插件作者不需要手动取消监听。

---

## 6. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| serial 事件 | `pydispatch` / 信号槽 / 观察者模式 |
| waterfall 事件 | ASGI 中间件 / Koa-style middleware |
| `next()` 委托 | `await handler(scope, next)` |
| 洋葱模型 | Starlette/FastAPI 中间件 `@app.middleware('http')` |
| 事件可逆 | `stack.callback(lambda: bus.unsubscribe(...))` |

Python 里 ASGI 中间件就是 waterfall：

```python
async def middleware(scope, receive, send):
    # before
    await app(scope, receive, send)   # = next()
    # after
```

---

## 7. 运行

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `洋葱模型：before/after 顺序正确` —— A-before→B-before→terminal→B-after→A-after
- `handler 不调 next → 拦截` —— terminal 不执行
- `handler 可修改 payload` / `可修改返回值`
- `unmount 后监听器不再触发` —— 事件可逆
- `install 失败 → 已注册的事件监听回滚` —— 事务性

---

## 8. 练习（可选）

1. **三层 waterfall**：写 3 个 handler，验证洋葱顺序是 A-before→B-before→C-before→terminal→C-after→B-after→A-after。
2. **审批拦截**：写一个 waterfall handler，检查 payload 里的 `approved` 字段，未审批则不调 next 直接返回 `{ error: 'denied' }`。
3. **日志中间件**：用 waterfall 给 `agent/request` 织一层日志：记录请求时间、调 next、记录耗时。
4. **思考**：如果两个插件都注册了同一 waterfall 事件的 handler，顺序由什么决定？（答：注册顺序 = install 顺序 = boot 数组顺序 / mount 调用顺序。dsh 里由 bundle 层叠顺序决定。）

---

## 9. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| serial 事件 | `ctx.on` / `ctx.emit` | `agent/turn-stopping` 等 |
| waterfall 事件 | `ctx.onWaterfall` / `ctx.emitWaterfall` | `agent/pre-step` / `agent/request` / `llm/stream` / `tools/*` |
| 事件是扩展点 | 插件通过事件接入，不改核心 | "Events are the extension points" |
| 事件可逆 | 注册自动跟踪 scope | Cordis 的 reversible effect |

---

## 10. 下一章预告

**第 4 章：Session Log**——dsh 的"真相源"。实现 append-only 事件日志：session 事件 append 到 log，`deriveMessages()` 从 log 投影出模型可见的消息历史。"Model-visible means logged"——任何到达模型的东西都必须从 log 可重建。fork/resume/回放都从这条流派生。