# 第 3 章：类型化事件

> **目标**：把 Part 0 的 EventBus 整合进 mini-dsh 的 Context，实现 dsh 两种事件执行模式——**serial**（广播观察）和 **waterfall**（洋葱模型拦截链）。事件注册成为**可逆 effect**，卸载/回滚时自动撤销。
>
> 产出：`event-bus.ts`（SerialBus + WaterfallBus），Context 新增 4 个事件 API，新增 13 个测试。

---

## 1. 设计动机：为什么需要两种事件模式

### 1.1 一个场景引出问题

假设你想给 agent 的每次 LLM 请求加**日志**和**审批**：

- **日志**：记录请求和响应，不影响请求本身（旁观者）
- **审批**：检查请求是否被允许，可能**拒绝**（拦截者）

这两种需求性质不同：

| 需求 | 性质 | 能拦截? | 能改写请求? | 需要等下游完成? |
|---|---|---|---|---|
| 日志 | 旁观 | 不能 | 不能 | 是（要记录响应） |
| 审批 | 拦截 | 能 | 能 | 不一定 |

如果只有一种事件模式（像 Part 0 的 EventBus），日志和审批混在一起，很难表达"审批可以终止链条，日志只能旁观"。

### 1.2 dsh 的解决方案：两种模式

| 模式 | 语义 | 监听器要调 next? | 适合 |
|---|---|---|---|
| **serial** | 依次 await，独立观察 | 不需要 | 日志、遥测、广播 |
| **waterfall** | 洋葱链条，可拦截/改写/拒绝 | **必须** | 审批、重试、改写、中间件 |

serial 就是普通的观察者模式——多个监听器各自处理，互不干涉。waterfall 是 Koa/Express 中间件那种洋葱模型——每个 handler 可以在 `next` 前后做事，甚至不调 `next` 来拦截。

### 1.3 心智模型

**serial = 广播电台**：电台发信号，所有收音机各自接收，互不影响。

```
emit('greeting', payload)
  → 监听器A(payload)   独立处理
  → 监听器B(payload)   独立处理
  → 监听器C(payload)   独立处理
```

**waterfall = 洋葱**：一层包一层，请求从外穿到里，响应从里穿到外。每一层都可以在穿入前/穿出后做事，甚至不让请求穿过（拦截）。

```
handlerA before → handlerB before → terminal → handlerB after → handlerA after
     外层                                    里层
```

---

## 2. dsh 的事件体系

dsh 说："Events are the extension points, and picking the right domain is the first decision in most changes."

三种事件域 + 两种执行模式：

| 事件域 | 用途 | 执行模式 | 本章 |
|---|---|---|---|
| **Session 事件** | 持久事实，append 到日志 + 广播 | serial | 第 4 章深入 |
| **Agent 事件** (`agent/*`) | 实时观察/拦截进行中的工作 | waterfall + serial | 本章 |
| **Capability 事件** (`fs/*` `tools/*`) | 给 seam 挂策略/适配器 | waterfall | 第 5、7 章 |

> dsh 原文："`agent/pre-step`, `agent/request`, `llm/stream`, and the three `tools/*` events are waterfalls, whose listeners must call `next()` to delegate; `agent/turn-stopping` is serial and has no `next()`."

---

## 3. Serial 事件（逐行讲解）

### 3.1 SerialBus

```ts
export class SerialBus {
  private readonly handlers = new Map<string, Set<(p: unknown) => void | Promise<void>>>()

  on<T>(event: string, handler: (payload: T) => void | Promise<void>): Disposable {
    let set = this.handlers.get(event)
    if (set === undefined) {
      set = new Set()
      this.handlers.set(event, set)
    }
    const stored = handler as (p: unknown) => void | Promise<void>
    set.add(stored)
    return {
      dispose: () => { set!.delete(stored) },
    }
  }

  async emit<T>(event: string, payload: T): Promise<void> {
    const set = this.handlers.get(event)
    if (set === undefined) return
    for (const handler of [...set]) {
      await handler(payload)
    }
  }
}
```

逐行：
- `handlers = new Map<string, Set<...>>()`：事件名 → 监听器集合。用 Set 去重
- `on<T>(event, handler)`：泛型 T 是 payload 类型，调用时指定
- `[...set]`：**复制一份再遍历**——避免遍历中有人 dispose 导致 Set 边遍历边改
- `await handler(payload)`：**依次 await**（串行），一个完了再下一个

### 3.2 整合进 Context

```ts
// context.ts
on<T>(event: string, handler: (payload: T) => void | Promise<void>): Disposable {
  const d = this.eventBus.serial.on(event, handler)
  this.track(d)          // ★ 自动跟踪到当前 scope
  return d
}

async emit<T>(event: string, payload: T): Promise<void> {
  return this.eventBus.serial.emit(event, payload)
}
```

`track` 把监听器的 Disposable 纯入当前插件的 scope。于是：
- **unmount 插件** → scope.dispose → 监听器自动移除
- **install 失败** → 事务性回滚 → 已注册的监听器自动撤销

**事件注册和 `provide`/`mount`/`effect` 一样，统一是可逆 effect**，插件作者不需要手动取消监听。

### 3.3 用法

```ts
// 注册（自动可逆）
ctx.on<{ msg: string }>('greeting', (p) => console.log(p.msg))

// 触发
await ctx.emit('greeting', { msg: 'hi' })
```

多个监听器按注册顺序依次 `await`，互不干涉。

---

## 4. Waterfall 事件（核心新概念）

### 4.1 WaterfallHandler 类型

```ts
export type WaterfallHandler<P, R> = (
  payload: P,
  next: (payload: P) => Promise<R>,
) => Promise<R>
```

- `P`：请求类型（payload）
- `R`：响应类型（返回值）
- `next: (payload: P) => Promise<R>`：委托函数，调它把请求传给下一层

**关键**：handler **必须**调 `next` 才能继续链条。不调 = 拦截。

### 4.2 洋葱模型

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

```
         ┌── handler A ──┐
         │   ┌── handler B ──┐
         │   │   ┌── terminal ──┐
         │   │   │   callLLM()  │
         │   │   └──────────────┘
         │   └──────────────────┘
         └──────────────────────┘
  A-before  B-before  terminal  B-after  A-after
  ──────────────────────→ 时间 ──────────────────────→
```

### 4.3 三种拦截方式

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

### 4.4 terminal —— 链条尽头

```ts
const result = await ctx.emitWaterfall('req', payload, async (p) => {
  // terminal：真正的工作（如调 LLM）
  return await callLLM(p)
})
```

`terminal` 是链条的尽头。如果所有 handler 都调 next，最终执行 terminal。如果某个 handler 不调 next，terminal 不执行（被拦截）。

**dsh 里 terminal 是什么？** 对 `agent/request`，terminal 是"真正发 LLM 请求"；对 `tools/execute`，terminal 是"真正执行工具"。waterfall handler 在 terminal 周围织拦截层（日志、审批、重试……）。

---

## 5. 实现：洋葱模型的逆序包装（逐行讲解）

这是本章最精妙的代码：

```ts
async emitWaterfall<P, R>(
  event: string,
  payload: P,
  terminal: (payload: P) => Promise<R>,
): Promise<R> {
  const list = this.handlers.get(event)
  if (list === undefined || list.length === 0) {
    return terminal(payload)     // 没有 handler，直接调 terminal
  }

  // 从 terminal 开始，逆序包装每个 handler（洋葱模型）
  let chain: (p: P) => Promise<R> = terminal
  for (let i = list.length - 1; i >= 0; i--) {
    const handler = list[i]! as WaterfallHandler<P, R>
    const prev = chain
    chain = (p: P) => handler(p, prev)   // handler 的 next = prev（下一层）
  }
  return chain(payload)
}
```

逐行讲解：

- `let chain = terminal`：从 terminal 开始，它是"最里层"
- `for (let i = list.length - 1; i >= 0; i--)`：**逆序**遍历 handler（从最后注册的往前）
- `const prev = chain`：保存"当前的下一层"
- `chain = (p) => handler(p, prev)`：把 handler 包在 prev 外面，handler 的 `next` 就是 prev

**图示：逆序包装过程**

假设有 3 个 handler [A, B, C]（A 先注册）：

```
初始：chain = terminal

i=2 (C):
  prev = terminal
  chain = (p) => C(p, terminal)           // C 包 terminal

i=1 (B):
  prev = (p) => C(p, terminal)
  chain = (p) => B(p, C_chain)            // B 包 (C 包 terminal)

i=0 (A):
  prev = (p) => B(p, C_chain)
  chain = (p) => A(p, B_chain)            // A 包 (B 包 (C 包 terminal))

最终调用 chain(payload):
  A(payload, B_chain)
    → A 的 next(payload) = B(payload, C_chain)
      → B 的 next(payload) = C(payload, terminal)
        → C 的 next(payload) = terminal(payload)
```

**为什么逆序**：我们要先注册的 handler 在**最外层**（最先预处理、最后后置）。逆序包装使得 A（先注册）包在最外面。

### 5.1 实际执行顺序验证

```ts
bus.onWaterfall('req', async (p, next) => {
  console.log('A before')       // 1
  const r = await next(p)
  console.log('A after')        // 6
  return r
})
bus.onWaterfall('req', async (p, next) => {
  console.log('B before')       // 2
  const r = await next(p)
  console.log('B after')        // 5
  return r
})
await bus.emitWaterfall('req', payload, async (p) => {
  console.log('terminal')       // 3
  return result                 // 4（返回后 B after, A after）
})
```

输出：`A before → B before → terminal → B after → A after` ✅

---

## 6. 事件是可逆 effect

```ts
// context.ts
onWaterfall<P, R>(event: string, handler: WaterfallHandler<P, R>): Disposable {
  const d = this.eventBus.waterfall.onWaterfall(event, handler)
  this.track(d)          // ★ 自动跟踪到当前 scope
  return d
}
```

和 serial 一样，waterfall handler 的注册也自动跟踪到 scope。卸载/回滚时自动撤销。

**WaterfallBus 的 dispose 实现**：

```ts
return {
  dispose: () => {
    const list = this.handlers.get(event)
    if (list === undefined) return
    const idx = list.indexOf(stored)
    if (idx !== -1) list.splice(idx, 1)   // 从数组里删
  },
}
```

用 `splice` 从数组里删——注意删后 `emitWaterfall` 重建链条时就不会包含它了。

---

## 7. Python 类比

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

## 8. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例：
- `洋葱模型：before/after 顺序正确` —— A-before→B-before→terminal→B-after→A-after
- `handler 不调 next → 拦截` —— terminal 不执行
- `handler 可修改 payload` / `可修改返回值`
- `unmount 后监听器不再触发` —— 事件可逆
- `install 失败 → 已注册的事件监听回滚` —— 事务性

### 调试技巧

**观察洋葱顺序**：在 handler 的 before/after 里加 `console.log`，emit 后看打印顺序。

**验证拦截**：写一个不调 next 的 handler，在 terminal 里加 `console.log`，验证 terminal 不打印。

---

## 9. 常见陷阱与 FAQ

### Q1: waterfall handler 忘了调 next 会怎样？

链条在此终止，terminal 和后续 handler 都不执行。这**不报错**——拦截是合法行为。但如果你不是故意拦截，就是 bug：下游静默不执行，很难排查。

**建议**：如果你写的是"旁观型" handler（日志、遥测），确保总是 `return await next(p)`。如果可能拦截，加注释说明。

### Q2: serial 和 waterfall 能混用同一事件名吗？

在 mini-dsh 里，`SerialBus` 和 `WaterfallBus` 是独立的——同一个事件名在两个 bus 里各自有 handler。`ctx.on` 注册到 serial，`ctx.onWaterfall` 注册到 waterfall，互不影响。

dsh 的真实实现里，每个事件名**固定**是 serial 或 waterfall（由 `SessionEventMap` 声明），不能混用。mini-dsh 简化了。

### Q3: waterfall handler 的注册顺序由什么决定？

注册顺序 = install 顺序 = `boot` 数组顺序 / `ctx.mount` 调用顺序。先注册的在最外层。

dsh 里由 bundle 层叠顺序决定——后层覆盖先层，所以后层的 handler 包在外层。这让你能在配置层面控制中间件顺序。

### Q4: `emitWaterfall` 每次都重建链条，性能如何？

每次 emit 都从 handler 列表逆序包装一遍链条。如果 handler 很多且 emit 频繁，有开销。dsh 的真实实现会缓存链条（handler 不变时复用）。mini-dsh 简化了——教学清晰优先。

### Q5: serial 的 `await` 顺序重要吗？

重要。serial 依次 await，如果 handlerA 很慢，handlerB 要等。如果需要并行，不要用 serial——自己 `Promise.all`。但 dsh 的事件设计倾向串行（可预测、可调试）。

---

## 10. 练习（可选）

1. **三层 waterfall**：写 3 个 handler，验证洋葱顺序是 A-before→B-before→C-before→terminal→C-after→B-after→A-after。

2. **审批拦截**：写一个 waterfall handler，检查 payload 里的 `approved` 字段，未审批则不调 next 直接返回 `{ error: 'denied' }`。

3. **日志中间件**：用 waterfall 给 `agent/request` 织一层日志：记录请求时间、调 next、记录耗时。

4. **改写 payload**：写一个 handler 给 payload 注入额外字段，验证 terminal 收到的是改写后的 payload。

5. **思考**：如果两个插件都注册了同一 waterfall 事件的 handler，顺序由什么决定？
   > 答：注册顺序 = install 顺序 = boot 数组顺序 / mount 调用顺序。dsh 里由 bundle 层叠顺序决定。

---

## 11. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| serial 事件 | `ctx.on` / `ctx.emit` | `agent/turn-stopping` 等 |
| waterfall 事件 | `ctx.onWaterfall` / `ctx.emitWaterfall` | `agent/pre-step` / `agent/request` / `llm/stream` / `tools/*` |
| 事件是扩展点 | 插件通过事件接入，不改核心 | "Events are the extension points" |
| 事件可逆 | 注册自动跟踪 scope | Cordis 的 reversible effect |
| 洋葱模型 | 逆序包装 handler | Koa 中间件 / Cordis waterfall |

---

## 11.5 补充：事件总线深入

### Serial vs Waterfall 对比

```
SerialBus（广播）：
  多个监听器各自独立执行，互不影响
  用于：日志、通知、telemetry
  
  ctx.on('turn/end', (p) => log.write(p))
  ctx.on('turn/end', (p) => metrics.record(p))
  // 两个监听器都执行，互不影响

WaterfallBus（洋葱）：
  多个监听器链式执行，前一个的 next 调用才到后一个
  用于：拦截、修改、短路
  
  ctx.onWaterfall('agent/request', (p, next) => {
    if (isBlocked(p)) return { content: '被拦截' }  // 短路
    return next(p)  // 放行到下一层
  })
```

### 为什么有两种总线？

不同场景需要不同语义：

| 场景 | 用哪种 | 原因 |
|---|---|---|
| 记日志 | Serial | 日志不影响业务，独立执行 |
| 计指标 | Serial | 指标不影响业务 |
| 拦截请求 | Waterfall | 拦截器要能短路（不调 next） |
| 修改参数 | Waterfall | 修改后传给下一层 |
| 缓存 | Waterfall | 命中缓存直接返回，不调 next |
| 限流 | Waterfall | 超限直接返回错误 |

### 洋葱模型的执行顺序详解

```
注册顺序：A → B → C（A 先注册）

dispatch 时执行顺序：C → B → A → handler → A → B → C
（最外层是最后注册的）

  C.before → B.before → A.before → handler → A.after → B.after → C.after

为什么逆序？后注册的"包裹"先注册的——像洋葱皮，后包的在外层。
```

```ts
// 注册顺序
ctx.onWaterfall('test', (p, next) => { console.log('A before'); const r = next(p); console.log('A after'); return r })
ctx.onWaterfall('test', (p, next) => { console.log('B before'); const r = next(p); console.log('B after'); return r })
ctx.onWaterfall('test', (p, next) => { console.log('C before'); const r = next(p); console.log('C after'); return r })

// dispatch
ctx.emitWaterfall('test', {}, () => { console.log('handler'); return null })

// 输出：
// C before
// B before
// A before
// handler
// A after
// B after
// C after
```

### 和 Express/Koa 中间件的对比

```
Express 中间件（线性链）：
  app.use(logger)      // 1
  app.use(auth)        // 2
  app.use(parser)      // 3
  app.get('/', handler) // 4
  // 执行：1 → 2 → 3 → 4（顺序）

Koa 中间件（洋葱模型）：
  app.use(logger)      // 外层
  app.use(auth)        // 中层
  app.use(parser)      // 内层
  // 执行：logger before → auth before → parser before → handler → parser after → auth after → logger after

mini-dsh WaterfallBus（洋葱模型，同 Koa）：
  ctx.onWaterfall('agent/request', logger)   // 先注册 = 内层
  ctx.onWaterfall('agent/request', auth)     // 后注册 = 外层
  // 执行：auth before → logger before → handler → logger after → auth after
```

mini-dsh 的洋葱模型和 Koa 一样——后注册的在外层。

### 事件类型设计原则

```ts
// ✅ 好的事件类型：名词/动词，清晰描述发生了什么
'turn/start'      // 一轮对话开始
'turn/end'        // 一轮对话结束
'step/start'      // 一个 step 开始
'tool/call'       // 工具被调用
'tool/result'     // 工具返回结果

// ❌ 坏的事件类型：模糊、太泛
'event'           // 什么事件？
'data'            // 什么数据？
'do-something'    // 命令式，不是描述式
```

事件类型用 `namespace/action` 格式——`turn/start` 而非 `turnStart`。这和 dsh 的命名一致，也方便用前缀过滤（`tool/*` 匹配所有工具事件）。

### Q5: SerialBus 的监听器执行顺序有保证吗？

有——按注册顺序执行。先 `ctx.on` 的先执行。这让日志监听器在业务监听器前执行（先记录再处理）。

### Q6: WaterfallBus 的 next 不调会怎样？

不调 `next` 就是"短路"——后续监听器和 handler 都不执行，直接返回当前监听器的返回值。这是拦截器的核心能力：

```ts
ctx.onWaterfall('agent/request', (p, next) => {
  if (isBlocked(p)) return { content: '请求被拦截' }  // 短路，不调 next
  return next(p)  // 正常放行
})
```

### Q7: 能移除已注册的监听器吗？

能。`ctx.on()` 和 `ctx.onWaterfall()` 都返回 dispose 函数——调用即移除。且随插件 unmount 自动移除（可逆 effect）。

```ts
const dispose = ctx.on('turn/end', handler)
// ... later
dispose()  // 移除监听器
```

### Q8: 事件 payload 的类型怎么保证？

TypeScript 泛型——`EventKey<T>` 关联事件名和 payload 类型：

```ts
ctx.on('turn/end', (p: TurnEndPayload) => { ... })
// p 的类型由 'turn/end' 自动推导
```

mini-dsh 简化了类型推导（用 `unknown`），真实 dsh 有完整的类型映射。

### Q9: SerialBus 和 Node.js EventEmitter 有什么区别？

| 方面 | EventEmitter | SerialBus |
|---|---|---|
| 类型安全 | 无（字符串事件名） | 有（EventKey<T>） |
| 生命周期 | 手动 off | 自动（onDispose） |
| 错误处理 | 'error' 事件特殊 | 无特殊事件 |

### Q10: WaterfallBus 的 next 能调多次吗？

不能——`next` 只能调一次。调多次会导致 handler 执行多次，结果不可预测。这是洋葱模型的约束——每层只调一次 next，形成线性链。

### Q11: 事件 payload 能修改吗？

Serial 事件：监听器不该修改 payload（其他监听器也收到同一个 payload）。
Waterfall 事件：监听器可以修改 payload 传给 next——`next(modifiedPayload)`。这是 waterfall 的核心能力——拦截修改。

### Q12: 事件系统能用来做 IPC 吗？

不能——mini-dsh 的事件是进程内的（同一 context）。8。跨进程通信用 HTTP（第 11 章）或 MCP（第 12 章）。事件是"进程内扩展点"，不是"进程间通信"。

---

## 11.5 事件驱动架构深入

### Serial vs Waterfall 的本质区别

```
Serial（广播）：
  事件 → [监听器A, 监听器B, 监听器C] → 各自独立处理
  所有监听器收到同一个 payload，互不影响
  像"发通知"——通知群里所有人，各人各做各的

Waterfall（洋葱）：
  事件 → 监听器A → 监听器B → 监听器C → 最终结果
  每层可以修改 payload，传给下一层
  像"流水线"——每道工序处理半成品，传给下一道
```

| 方面 | Serial | Waterfall |
|---|---|---|
| 数据流 | 一对多广播 | 链式传递 |
| 可修改 payload | 不该修改 | 可以修改 |
| 执行顺序 | 不保证（同步时按注册序） | 严格按注册序 |
| next 委托 | 无 | 必须调 next 才继续 |
| 典型用途 | 日志、通知、副作用 | 中间件、拦截器、变换 |

### 洋葱模型的实际例子

mini-dsh 的 waterfall 事件可以用来做"请求中间件"：

```ts
// 假设有一个 'request' waterfall 事件
bus.onWaterfall('request', (payload, next) => {
  console.log('[log] 请求开始:', payload.url)
  return next(payload)  // 传给下一层
})

bus.onWaterfall('request', (payload, next) => {
  payload.headers = { ...payload.headers, 'Authorization': 'Bearer ...' }
  return next(payload)  // 加了 header 后传给下一层
})

bus.onWaterfall('request', (payload, next) => {
  // 最后一层：实际发请求
  return fetch(payload.url, payload.headers)
})
```

执行顺序：log → 加 header → 发请求。每层可以修改 payload、可以短路（不调 next）、可以包 try/catch。这就是 Koa/Express 中间件的原理。

### 事件溯源 vs 直接调用

```ts
// 直接调用：调用方知道被调方
toolRegistry.executeCall(call)
log.append(result)

// 事件驱动：发事件，不知道谁处理
bus.emit('tool/call', call)  // 谁监听？不关心
```

事件驱动的优势：**解耦**。发事件方不依赖处理方——可以加新监听器（如日志、监控）而不改发事件方。劣势：**隐式依赖**——看代码不知道谁处理事件，要全局搜索。

mini-dsh 的选择：核心流程用直接调用（agent loop → toolRegistry），扩展点用事件（onAssistantMessage、onToolResult）。**关键路径显式，扩展点隐式**——兼顾可读性和可扩展性。

### 和 Node.js EventEmitter 的对比

| 方面 | EventEmitter | mini-dsh EventBus |
|---|---|---|
| 类型安全 | 无（字符串事件名） | 有（EventKey\<T\>） |
| 生命周期 | 手 off | 自动 onDispose |
| 错误处理 | 'error' 事件特殊 | 无特殊事件 |
| waterfall | 不支持 | 支持 |
| 逆序卸载 | 不支持 | 支持 |

EventEmitter 是"裸"事件系统，mini-dsh 的 EventBus 是"插件生命周期感知"的事件系统——监听器自动跟踪到 scope，插件卸载时自动清理。

### 事件系统的三层抽象

```
层 1：SerialBus       → 一对多广播，监听器独立处理
层 2：WaterfallBus    → 链式传递，每层可修改 payload
层 3：EventBus        → 整合 serial + waterfall + 插件生命周期
```

EventBus 是统一入口——`bus.on(key, fn)` 自动跟踪到 scope，`bus.onWaterfall(key, fn)` 走洋葱模型。插件作者不需要关心底层是 serial 还是 waterfall——EventBus 根据 event key 的类型自动路由。

---

## 12. 下一章预告

**第 4 章：Session Log**——dsh 的"真相源"。实现 append-only 事件日志：session 事件 append 到 log，`deriveMessages()` 从 log 投影出模型可见的消息历史。"Model-visible means logged"——任何到达模型的东西都必须从 log 可重建。fork/resume/回放都从这条流派生。
