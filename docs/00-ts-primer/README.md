# Part 0：TypeScript 速通

> **目标**：你没系统学过 TypeScript。本章用一个可运行的"事件总线 + 插件注册"demo，把 TS 够用的核心概念一次串讲清楚。**这个 demo 同时就是 mini-harness 的雏形**——它实现了 dsh 三个理念的极简版：万物皆插件、类型化事件、可逆 effect。
>
> 预计时间：2~3 小时（抄一遍代码 + 逐行读本文 + 跑通 + 做练习）。

---

## 1. 为什么是 TypeScript（设计动机）

你可能会问：我是 Python 开发者，为什么要学 TypeScript？dsh 为什么不用 Python？

这不是"哪个语言更好"的问题，而是**某个设计在某种语言里能不能优雅地表达**的问题。dsh 有三个核心设计，它们在 TS 里自然，在 Python 里别扭：

### 1.1 类型安全的"事件名 → payload 类型"映射

dsh 有大量事件：`session/start`、`tool/call`、`agent/step`……每个事件的 payload 结构不同。我们希望：

```ts
bus.emit('tool/call', { tool: 'read', args: { path: '/a' } })  // ✅ 类型对
bus.emit('tool/call', { wrong: 'stuff' })                       // ❌ 编译报错
```

TS 用 `keyof` + 索引类型一行搞定（第 3 章详讲）。Python 要达到同样效果，得用 `TypedDict` + `@overload` 给每个事件写一个重载，几十行重复代码。**这是 dsh 选 TS 的首要原因**。

### 1.2 编译期检查的插件契约

dsh 的每个插件都实现 `Plugin` 接口。TS 在编译时就能发现"插件忘了写 `install` 方法"。Python 的 `Protocol` 虽然也能静态检查，但需要单独配 mypy，且体验远不如 TS 的语言服务（IDE 红线、自动补全、跳转定义）。

### 1.3 async/await 几乎和 Python 一样

这点对你很友好：TS 的 `async/await` 语法和 Python 几乎一模一样，唯一区别是异步函数返回 `Promise<T>` 而不是 `Coroutine`。

> **心智模型**：把 TS 想象成"带编译期类型检查的 Python"。大部分语法你都能猜到，类型系统是额外加的"编译期护栏"——它不改变运行时行为，只在你写错时提前报错。

### 1.4 本章你只需要掌握的概念

| 概念 | 一句话 | 后面哪里会用到 |
|---|---|---|
| `interface` / `type` | 描述形状的契约 | 每一章节 |
| 泛型 `<T>` | 类型参数，类比 `TypeVar` | 事件总线、Seam、工具 |
| `keyof` + 索引类型 | 从映射类型里取键/值 | typed events（核心技巧） |
| `async/await` | 异步，和 Python 一样 | LLM 调用、插件安装 |
| `class` + 修饰符 | 类，`private`/`readonly` 是编译期约束 | 所有模块 |
| 模块 `export/import` | 导出导入 | 所有文件 |

---

## 2. TS vs Python 核心概念对照

> 你已熟悉 Python。下面用对照表 + 代码建立 TS 直觉。

### 2.1 变量与类型声明

| 概念 | TypeScript | Python | 说明 |
|---|---|---|---|
| 变量类型 | `let x: number = 1` | `x: int = 1` | TS 类型在运行时**被擦除**，只用于编译期检查 |
| 常量 | `const x = 1` | `x = 1`（约定大写不可变） | `const` 不可重新赋值，`let` 可以 |
| 联合类型 | `x: string \| number` | `x: str \| int`（3.10+） | TS 的 `\|` 是真联合类型，编译期穷尽检查 |
| 字面量类型 | `x: 'a' \| 'b'` | `Literal['a', 'b']` | TS 里字符串也能当类型 |

**关键区别**：TS 的类型在运行时**不存在**。`number`、`string` 这些只在你写代码和编译时检查，编译产物（JS）里完全没有类型信息。这叫"类型擦除"。

```ts
let x: number = 1    // 运行时就是 let x = 1，number 不见了
```

这意味着：**TS 类型不能用来做运行时判断**。你不能写 `if (typeof x === 'number')` 来检查泛型类型——`typeof` 只能区分 JS 的原始类型（`number`/`string`/`object`...），不能区分自定义类型。

### 2.2 interface vs type

```ts
// interface：描述对象形状（可被 class implements）
interface Disposable {
  dispose(): void
}

// type alias：能描述任何类型（联合、交叉、函数、原始...）
type EventHandler<T> = (payload: T) => void | Promise<void>
```

```python
# Python 类比
from typing import Protocol, Callable, Awaitable, TypeVar

class Disposable(Protocol):
    def dispose(self) -> None: ...

T = TypeVar('T')
EventHandler = Callable[[T], Awaitable[None]]
```

**经验法则**：描述对象/类形状用 `interface`，描述联合/函数/别名用 `type`。两者多数场景可互换，初学时不用纠结，看到别人用哪个就用哪个。

### 2.3 泛型

```ts
// 泛型函数：<T> 是类型参数，类比 Python 的 TypeVar
function getService<T>(name: string): T | undefined { ... }

// 调用时显式指定类型
const logger = ctx.getService<(msg: string) => void>('logger')
//      ^^^^^^ TS 知道 logger 的类型是 (msg: string) => void | undefined
```

```python
# Python 类比
T = TypeVar('T')
def get_service(name: str, type_: type[T]) -> T | None: ...
logger = get_service('logger', Callable[[str], None])
```

**为什么需要泛型**：`getService` 返回的服务类型取决于你请求什么服务。没有泛型，它只能返回 `unknown`（Python 的 `Any`），调用方每次都要手动 cast。有了泛型，调用方指定 `<T>`，返回值自动是 `T`，类型安全。

### 2.4 keyof 与索引访问类型（TS 的杀手锏）

这是本章**最重要**的概念，后续 typed events 全靠它：

```ts
interface Events {
  'greeting': { message: string }
  'count': { value: number }
}

type EventName = keyof Events              // 'greeting' | 'count'
type GreetingPayload = Events['greeting']  // { message: string }
```

- `keyof Events`：取出 Events 的所有键，组成联合类型 `'greeting' | 'count'`
- `Events['greeting']`：索引访问，取出 `greeting` 对应的值类型 `{ message: string }`

**这为什么重要**：当我们写 `bus.emit('count', payload)` 时，TS 能自动推导出 `payload` 必须是 `{ value: number }`。写错事件名或 payload 类型，**编译就报错**，不用等运行时。

```ts
bus.emit('count', { value: 1 })           // ✅
bus.emit('count', { value: 'oops' })      // ❌ string 不能赋给 number
bus.emit('countt', { value: 1 })          // ❌ 'countt' 不在 keyof Events 里
```

Python 要做到同样效果非常啰嗦（`TypedDict` + 每个事件一个 `@overload`）。**这是 dsh 选 TS 的核心技术原因**。

### 2.5 async/await（几乎和 Python 一样）

```ts
async function main(): Promise<void> {
  const result = await someAsyncOp()
  console.log(result)
}
```

```python
async def main() -> None:
    result = await some_async_op()
    print(result)
```

唯一区别：TS 异步函数返回 `Promise<T>`，Python 返回 `Coroutine`。`await` 用法完全相同。

**心智模型**：`Promise<T>` 就是 Python 的 `Coroutine[Any, Any, T]`——一个"将来会产出 T"的值。`await` 就是"等它产出"。

### 2.6 模块

```ts
// 导出
export interface Plugin { ... }
export class EventBus { ... }

// 导入（命名导入）
import { EventBus } from './event-bus'
import type { Plugin } from './types'   // type-only 导入，运行时被擦除
```

```python
# Python 类比
from event_bus import EventBus
from types import Plugin  # Python 没有 type-only 导入的区分
```

`import type` 的意义：告诉编译器"我只用它的类型，不用它的值"。编译后这行会**完全消失**，不会产生运行时导入。这在"只用类型不需要实现"的场景下能避免循环依赖。

### 2.7 class 修饰符

| TS | Python | 说明 |
|---|---|---|
| `private` | `_name`（约定） | TS **编译期强制**外部不可访问，Python 只是约定 |
| `readonly` | `Final` | 不可重新赋值（但对象内容仍可改） |
| `public`（默认） | 默认 | |

**注意 `readonly` 的陷阱**：

```ts
class C {
  readonly items: number[] = [1, 2, 3]
}
const c = new C()
c.items = [4]       // ❌ 编译报错：readonly
c.items.push(4)     // ✅ 可以！readonly 只防重新赋值，不防 mutate 内容
```

这和 Python 的 `Final[list]` 一样——`Final` 防重新绑定，不防 `append`。

### 2.8 可选属性与 `?`

```ts
interface Config {
  host?: string        // 可选，存在时是 string，不存在时是 undefined
  port: number         // 必选
}

const c: Config = { port: 8080 }           // ✅ host 可以不写
const c2: Config = { port: 8080, host: 'localhost' }  // ✅
```

```python
# Python 类比：dataclass 默认值
@dataclass
class Config:
    port: int
    host: str | None = None
```

`?` 是"可能不存在"的语法糖。`host?: string` 等价于 `host: string | undefined`。

---

## 3. 心智模型：这个 demo 在干什么

在深入代码前，先用一个生活类比建立全局直觉。

### 3.1 类比：一个临时集市

想象你在办一个**临时集市**：

```
┌─────────────────────────────────────────┐
│              集市（AppContext）            │
│                                         │
│  摊位表：                                │
│    'logger' → 日记本服务（logger 插件摆的）│
│    'counter' → 计数器服务（counter 摆的） │
│                                         │
│  广播站（EventBus）：                     │
│    'greeting' 频道 → [logger 在听]        │
│    'count' 频道    → [counter 在听]       │
└─────────────────────────────────────────┘
```

- **插件 = 摊主**：每个摊主来的时候摆摊（注册服务）、报名听某个广播频道（注册事件监听）
- **Disposable = 摊主走的承诺**：每个摊主来时签一个"走的时候会收摊"的承诺
- **卸载 = 收摊**：调 `dispose()`，摊主把自己摆的东西全收走——服务撤掉、监听取消
- **可逆 effect**：摆摊是副作用，收摊是回滚。没摆过就没有副作用

### 3.2 demo 执行流程图

```
main()
 │
 ├─ 创建 bus（广播站）、ctx（集市）、registry（摊主管理）
 │
 ├─ 安装 logger 插件
 │   └─ logger.install(ctx):
 │       ├─ bus.on('greeting', ...) → sub（报名听 greeting 频道）
 │       ├─ ctx.registerService('logger', ...) → svc（摆 logger 摊位）
 │       └─ return { dispose: () => { sub.dispose(); svc.dispose() } }
 │          （承诺：走的时候既取消监听又撤摊位）
 │
 ├─ 安装 counter 插件（同理）
 │
 ├─ bus.emit('greeting', { message: 'hello' })
 │   └─ 找到 greeting 频道的监听器 [logger] → 调用 → 打印 "hello"
 │
 ├─ registry.uninstall('logger')
 │   └─ 找到 logger 的 Disposable → dispose()
 │       ├─ sub.dispose() → 取消 greeting 监听
 │       └─ svc.dispose() → 撤掉 logger 摊位
 │
 └─ bus.emit('greeting', { message: '没人听了' })
     └─ greeting 频道监听器为空 → 无人响应
```

**核心观察**：logger 卸载后，它贡献的一切（服务 + 监听）都自动消失了。logger 的代码里没有写"卸载时要做什么"——它只是在 install 时返回了 Disposable，框架调 dispose 就自动回滚。**这就是"可逆 effect"**。

---

## 4. 逐文件逐行代码导读

> 建议边读边对照 `packages/ts-primer/src/` 里的代码。每个文件我都会完整贴出并逐行讲解。

### 4.1 `types.ts` —— 契约定义（全文 73 行，核心约 30 行）

这个文件定义三个核心契约。**契约 = 别人必须遵守的形状**。整个 mini-harness 的骨架就在这里。

#### Disposable

```ts
export interface Disposable {
  dispose(): void
}
```

逐行：
- `export`：导出，别的文件能 `import { Disposable }`
- `interface`：描述对象形状（这里是一个"有 dispose 方法的对象"）
- `dispose(): void`：一个方法，无参数，返回 `void`（无返回值，类比 Python `-> None`）

**这是什么**：一个"可清理资源"的契约。任何"注册"操作都返回一个 Disposable，调 `dispose()` 就撤销注册。

**Python 类比**：

```python
from typing import Protocol

class Disposable(Protocol):
    def dispose(self) -> None: ...
```

或者更贴切：`contextlib.AbstractContextManager` 的 `__exit__`。

**为什么不用 class 而用 interface**：因为 Disposable 的实现通常是一个**对象字面量** `{ dispose: () => { ... } }`，不是一个类。interface 只要求"形状对"，不要求"是某个类的实例"。这比 Python 的 Protocol 更灵活——Python 里对象字面量（dict）天然不满足 Protocol，得用类。

#### EventHandler

```ts
export type EventHandler<T> = (payload: T) => void | Promise<void>
```

逐行：
- `type`（不是 interface）：因为这是函数类型别名，interface 不能描述函数
- `<T>`：泛型参数，payload 的类型
- `(payload: T) => ...`：一个接收 `payload: T` 的函数
- `void | Promise<void>`：返回值可以是 `void`（同步）或 `Promise<void>`（异步）

**为什么 `void | Promise<void>`**：让事件处理器既能写同步也能写异步，不用强制 `async`：

```ts
bus.on('greeting', (p) => console.log(p.message))           // 同步，返回 void ✅
bus.on('greeting', async (p) => { await save(p.message) })  // 异步，返回 Promise ✅
```

#### Context

```ts
export interface Context {
  readonly services: Record<string, unknown>
}
```

- `readonly`：`services` 字段不可重新赋值（但内容可改，见 2.7 陷阱）
- `Record<string, unknown>`：一个"键是 string、值是 unknown"的映射类型，类比 `dict[str, Any]`
- `unknown`：比 `any` 安全的类型——你可以存任何东西，但取出来用时必须先断言类型

**为什么用 `unknown` 而不是 `any`**：`any` 会关闭类型检查（后续操作全不检查），`unknown` 会强制你用之前先断言。这是 TS 的安全实践。

#### Plugin

```ts
export interface Plugin {
  readonly name: string
  install(ctx: Context): Disposable | Promise<Disposable>
}
```

- `readonly name: string`：插件名，不可改
- `install(ctx)`：安装方法，接收 Context，返回 Disposable（可同步可异步）

**这是 dsh "万物皆插件"的契约**。插件只做一件事：install 时往 ctx 贡献东西，返回 Disposable 用于回滚。

### 4.2 `event-bus.ts` —— 类型化事件总线（全文 88 行）

这是本章**最值得细看**的文件。核心是泛型签名。

#### 类声明

```ts
export class EventBus<E extends Record<string, unknown>> {
  private readonly handlers = new Map<keyof E, Set<EventHandler<unknown>>>()
```

逐行：
- `class EventBus<E extends ...>`：泛型类。`E` 是类型参数，代表"事件名 → payload 类型"的映射
- `E extends Record<string, unknown>`：约束 E 必须是"键为 string 的映射"。这样 `keyof E` 才有意义
- `private readonly handlers`：私有、只读字段
- `new Map<keyof E, Set<...>>()`：Map 是 JS 的有序键值表（类比 Python `dict`，但保持插入顺序且键可以是任意类型）
- `Map<keyof E, Set<EventHandler<unknown>>>`：键是事件名（`keyof E`），值是一组监听器（`Set`）

**为什么用 Set 不用数组**：同一个监听器不会被注册两次（Set 自动去重），且 `delete` 是 O(1)。

#### on 方法

```ts
on<K extends keyof E>(event: K, handler: EventHandler<E[K]>): Disposable {
  let set = this.handlers.get(event)
  if (set === undefined) {
    set = new Set()
    this.handlers.set(event, set)
  }
  const stored = handler as EventHandler<unknown>
  set.add(stored)
  return {
    dispose: () => {
      set!.delete(stored)
    },
  }
}
```

逐行讲解：

- `on<K extends keyof E>(event: K, handler: EventHandler<E[K]>)`：**这是类型化事件的精髓**
  - `<K extends keyof E>`：K 是一个类型参数，约束为"E 的某个键"
  - 调用 `bus.on('greeting', h)` 时，TS 推导 `K = 'greeting'`
  - 于是 `handler` 必须是 `EventHandler<E['greeting']>`，即 `EventHandler<{ message: string }>`
  - **handler 的参数类型自动正确**，不用你写

- `let set = this.handlers.get(event)`：取出这个事件当前的监听器集合
  - `let`（不是 `const`）：因为下面可能要重新赋值

- `if (set === undefined) { set = new Set(); this.handlers.set(event, set) }`：如果没有，创建一个空 Set 存进去

- `const stored = handler as EventHandler<unknown>`：类型断言
  - 我们知道类型是安全的，但 Set 里存的是 `EventHandler<unknown>`（通用类型）
  - `as` 是"相信我，它是这个类型"的断言，类比 Python 的 `cast(EventHandler, handler)`
  - **为什么需要**：Set 的类型是 `Set<EventHandler<unknown>>`，而 handler 是 `EventHandler<E[K]>`，TS 不自动认为它们兼容

- `set.add(stored)`：存进去

- `return { dispose: () => { set!.delete(stored) } }`：返回 Disposable
  - `set!`：非空断言，告诉 TS "set 不是 undefined"（我们在上面确保了它存在）
  - dispose 时从 Set 里删掉这个 handler

**为什么 on 返回 Disposable**：监听也是"可逆 effect"——你可以单独卸载这一个监听，不影响其他。

#### emit 方法

```ts
async emit<K extends keyof E>(event: K, payload: E[K]): Promise<void> {
  const set = this.handlers.get(event)
  if (set === undefined) return
  for (const handler of [...set]) {
    await handler(payload)
  }
}
```

- `emit<K extends keyof E>(event: K, payload: E[K])`：同样的泛型技巧，payload 类型自动正确
- `if (set === undefined) return`：没人监听就直接返回
- `for (const handler of [...set])`：**先复制再遍历**
  - `[...set]`：把 Set 展开成数组（复制一份）
  - **为什么要复制**：遍历过程中，某个 handler 可能调 `dispose()` 删掉自己，导致 Set 边遍历边改。JS 的 Set 迭代器对增删敏感，可能跳过或重复元素。复制一份就安全了
- `await handler(payload)`：依次 await 每个监听器（串行执行）

**串行 vs 并行**：这里用 `await` 串行执行（一个完了再下一个）。dsh 的 serial 事件就是这样。第 3 章会加一种 waterfall 事件（洋葱模型）。

### 4.3 `context.ts` —— 共享上下文（全文 70 行）

#### 类与字段

```ts
export class AppContext {
  private readonly services = new Map<string, unknown>()
  private readonly owners = new Map<string, string>()
```

- `services`：服务表，name → 服务实例
- `owners`：归属表，name → 注册它的插件名

**为什么需要 owners**：这是"安全回滚"的关键。看下面。

#### registerService

```ts
registerService(name: string, service: unknown, owner: string): Disposable {
  this.services.set(name, service)
  this.owners.set(name, owner)
  return {
    dispose: () => {
      if (this.owners.get(name) === owner) {
        this.services.delete(name)
        this.owners.delete(name)
      }
    },
  }
}
```

逐行：
- `this.services.set(name, service)`：存服务（如果已存在，覆盖）
- `this.owners.set(name, owner)`：记录"这个服务是 owner 注册的"
- dispose 里：`if (this.owners.get(name) === owner)`——**只有当前 owner 还是自己时才删**

**为什么这个检查至关重要**——场景：

```
1. 插件 A 注册 'logger' → owners['logger'] = 'A'
2. 插件 B 注册 'logger'（覆盖）→ owners['logger'] = 'B'
3. 插件 A 卸载，调 A 的 dispose
   → 检查 owners['logger'] === 'A'？不，是 'B' → 不删 ✅
4. 插件 B 卸载，调 B 的 dispose
   → 检查 owners['logger'] === 'B'？是 → 删 ✅
```

如果没有这个检查，步骤 3 会把 B 的服务误删——A 卸载却影响了 B。**这就是"可逆 effect"安全回滚的关键细节**。

#### getService

```ts
getService<T>(name: string): T | undefined {
  return this.services.get(name) as T | undefined
}
```

- 泛型方法 `<T>`：调用方指定期望类型
- `T | undefined`：可能不存在
- `as T | undefined`：类型断言——我们信任调用方的类型声明，运行时无法验证泛型

**为什么运行时无法验证**：TS 类型在运行时被擦除了。`getService<number>('x')` 运行时就是 `services.get('x')`，没有 `number` 信息。如果实际存的是 string，运行时不会报错，只有当你用 `x.toFixed()` 时才会运行时崩溃。**这是 TS 的局限**：类型安全是编译期的，不是运行时的。

### 4.4 `plugin-registry.ts` —— 插件生命周期（全文 71 行）

```ts
interface InstalledPlugin {
  plugin: Plugin
  disposable: Disposable
}

export class PluginRegistry {
  private readonly installed: InstalledPlugin[] = []
```

- `InstalledPlugin`：内部记录，存插件 + 它的 Disposable
- `installed: InstalledPlugin[]`：按安装顺序排列的数组

#### install

```ts
async install(plugin: Plugin, ctx: AppContext): Promise<Disposable> {
  const disposable = await plugin.install(ctx)
  this.installed.push({ plugin, disposable })
  console.log(`[plugin] + installed: ${plugin.name}`)
  return {
    dispose: () => this.uninstall(plugin.name),
  }
}
```

- `await plugin.install(ctx)`：调插件的 install，拿到 Disposable
- `this.installed.push(...)`：记录
- 返回的 Disposable 调 dispose 时 → `this.uninstall(plugin.name)`

**嵌套的可逆 effect**：install 返回 Disposable，所以"安装"本身也是可逆的。你可以单独卸载某个插件，也可以 `disposeAll` 全部卸载。

#### disposeAll

```ts
disposeAll(): void {
  while (this.installed.length > 0) {
    const item = this.installed.pop()!
    item.disposable.dispose()
    console.log(`[plugin] - uninstalled: ${item.plugin.name}`)
  }
}
```

- `pop()`：从数组**尾部**取出——**后装的先卸**
- `!`：非空断言（我们 while 条件保证了非空）

**为什么逆序**：如果 B 依赖 A 的服务，B 一定后于 A 安装。卸载时要先卸 B 再卸 A，否则 B 卸载时想用 A 的服务却发现已经没了。

```
安装顺序：A → B → C
卸载顺序：C → B → A（逆序）
```

### 4.5 `demo.ts` —— 串起来跑（全文 99 行）

#### 事件类型定义

```ts
interface MyEvents {
  greeting: { message: string }
  count: { value: number }
}
```

这就是 dsh `SessionEventMap` 的雏形：每个事件名绑定一个 payload 类型。

#### logger 插件

```ts
const loggerPlugin: Plugin = {
  name: 'logger',
  install(ctx) {
    const log = (msg: string): void => console.log(`  [logger] ${msg}`)
    const sub = bus.on('greeting', (p) => log(p.message))
    const svc = ctx.registerService('logger', log, 'logger')
    return {
      dispose() {
        sub.dispose()
        svc.dispose()
      },
    }
  },
}
```

逐行：
- `const loggerPlugin: Plugin = { ... }`：对象字面量，标注类型为 Plugin。TS 会检查形状是否满足 Plugin 接口
- `install(ctx)`：注意没写 `ctx: Context`——TS 能从 Plugin 接口自动推断参数类型
- `const log = (msg: string): void => ...`：定义一个函数，存到变量
- `const sub = bus.on('greeting', (p) => log(p.message))`：监听 greeting 事件，p 自动推断为 `{ message: string }`
- `const svc = ctx.registerService('logger', log, 'logger')`：注册服务
- `return { dispose() { sub.dispose(); svc.dispose() } }`：**组合两个 Disposable**

**Disposable 组合模式**：多个 Disposable 组合成一个，dispose 时全部回滚。这是后续章节会反复出现的模式。第 2 章会把它封装成 `DisposableScope`，不用手动组合。

#### 卸载演示

```ts
registry.uninstall('logger')
console.log(`ctx 有 logger? ${ctx.has('logger')}`)         // false
console.log(`greeting 监听器数量: ${bus.listenerCount('greeting')}`)  // 0
```

卸载后，logger 的服务没了、监听也没了——全部自动回滚。

---

## 5. 运行与调试

### 5.1 跑 demo

```sh
# 1. 安装依赖（首次）
pnpm install

# 2. 跑 demo
pnpm --filter @tutorial/ts-primer exec tsx src/demo.ts
```

预期输出：

```
=== Part 0 Demo: 事件总线 + 插件注册 ===

[plugin] + installed: logger
[plugin] + installed: counter

--- emit 事件 ---
  [logger] hello, dsh!
  [counter] total = 10
  [counter] total = 15

已安装插件: logger, counter
ctx 有 logger? true, 有 counter? true

--- 卸载 logger（观察回滚）---
[plugin] - uninstalled: logger
ctx 有 logger? false
greeting 监听器数量: 0

--- 再 emit greeting（应无 [logger] 输出）---

=== Demo 结束 ===
```

### 5.2 跑测试

```sh
pnpm --filter @tutorial/ts-primer test
```

### 5.3 调试技巧

**看类型推导**：在 VS Code 里把鼠标悬停在变量上，能看到 TS 推导的类型。试试悬停在 `bus.on('greeting', (p) => ...)` 的 `p` 上——你会看到 `{ message: string }`，这就是 `keyof` + 索引类型在工作。

**故意写错看报错**：把 `bus.emit('count', { value: 'oops' })` 改成传 string，看 TS 报什么错。这是理解类型系统最快的方式。

**用 `tsx` 而不是 `ts-node`**：`tsx` 更快、配置更少。它是 esbuild 驱动的，不做类型检查（只转译），所以运行时不会因为类型错误而失败——类型检查靠 `tsc` 或 IDE。

---

## 6. 常见陷阱与 FAQ

### Q1: `interface` 和 `type` 到底用哪个？

**初学不用纠结**。规则：描述对象形状用 `interface`，描述函数/联合/别名用 `type`。两者在对象场景下完全等价。dsh 代码里两种都有，看上下文选顺手的。

### Q2: `undefined` 和 `null` 有什么区别？

JS/TS 有两个"空"值：`undefined`（未定义，变量声明了但没赋值）和 `null`（显式空）。实践中：
- `Map.get()` 找不到时返回 `undefined`
- 你自己表示"没有"时可以用 `null` 或 `undefined`，但要统一
- dsh 代码里主要用 `undefined`（`T | undefined`），`null` 很少出现

### Q3: `as` 断言安全吗？

**不安全**。`as` 是"相信我"的断言，TS 不检查。如果断言错了，运行时会崩。尽量少用 `as`，只在"类型信息丢失了但逻辑上确实安全"时用（比如泛型存取）。dsh 代码里 `as` 主要出现在"从通用存储取出转回具体类型"的地方。

### Q4: 为什么 `readonly` 的数组还能 `push`？

```ts
class C { readonly items: number[] = [] }
new C().items.push(1)  // ✅ 可以
```

`readonly` 只防"重新赋值"（`c.items = []` 报错），不防"修改内容"。要防内容修改，需要 `readonly number[]`（只读数组类型）。这是 TS 的一个容易混淆的点。

### Q5: `void` 和 `undefined` 一样吗？

几乎一样。函数返回 `void` 意思是"调用方不应该用返回值"。`undefined` 是一个具体的值。实践中函数返回类型写 `void`，变量类型写 `undefined`。

### Q6: 为什么有些 import 前面有 `type`？

```ts
import { EventBus } from './event-bus'        // 值导入，运行时存在
import type { Plugin } from './types'          // 类型导入，运行时擦除
```

`import type` 只导入类型，编译后整行消失。好处：减少运行时模块依赖、避免循环依赖。规则：只用类型（interface/type 当类型注解）时加 `type`，要用值（new 实例、调函数）时不加。

### Q7: 泛型方法 `getService<T>` 调用时不写 `<T>` 会怎样？

```ts
const x = ctx.getService('logger')  // x 类型是 unknown | undefined
const y = ctx.getService<(msg: string) => void>('logger')  // y 类型正确
```

不写 `<T>` 时，TS 推导不出 T，退化成 `unknown`。所以调泛型方法时要显式写类型参数。

---

## 7. 练习（可选，巩固理解）

1. **加一个事件**：在 `MyEvents` 里加 `error: { code: number }`，写个插件监听它并往 ctx 注册一个 `errorHandler` 服务。观察类型安全：故意 emit 错误的 payload 类型，看编译报错。

2. **覆盖测试**：注册两个同名 `logger` 服务，卸载第一个，确认第二个仍在（对应 `plugin-registry.test.ts` 里的"后注册覆盖先注册"用例）。

3. **Disposable 组合**：写一个插件，install 里注册 3 个服务 + 2 个事件监听，手动组合成 1 个 Disposable 返回。卸载时验证 5 个全部回滚。

4. **思考**：如果 logger 的 install 里忘了在 dispose 中调 `sub.dispose()`，会发生什么？
   > 答：logger 卸载后 greeting 事件仍会触发它的监听——内存泄漏 + 逻辑错误。这就是为什么 Disposable 组合要严谨，也是第 2 章要引入 `DisposableScope` 自动跟踪的原因。

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章体现 | 后续章节会怎么扩展 |
|---|---|---|
| 万物皆插件 | `Plugin` 接口 + `PluginRegistry` | 第 1 章正式建 plugin tree（树形 + 拓扑序） |
| 可逆 effect | `Disposable` + `dispose` 回滚 | 第 2 章引入 `DisposableScope` 自动跟踪 |
| 类型化事件 | `EventBus<E>` + `keyof E` | 第 3 章加 waterfall/serial 两种事件 |
| 共享 context | `AppContext` 服务表 | 第 4 章起 ctx 上逐步长出 sessions/tools/llm |

---

## 9. 下一章预告

**第 1 章：万物皆插件**——把本章的 `Plugin` / `PluginRegistry` 正式化，引入 Cordis 风格的 plugin tree：插件可以依赖插件、按拓扑序安装、卸载时整棵子树回滚。我们会开始造 `packages/mini-dsh/`。

本章的 `PluginRegistry` 是**扁平列表**，第 1 章会把它变成**树**——插件 A 可以在 install 里 mount 子插件 B，卸载 A 时 B 自动跟着消失。这就是 dsh "plugin tree composed at boot" 的含义。
