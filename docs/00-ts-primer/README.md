# Part 0：TypeScript 速通

> **目标**：你没系统学过 TypeScript。本章用一个可运行的"事件总线 + 插件注册"demo，把 TS 够用的核心概念一次串讲清楚。**这个 demo 同时就是 mini-harness 的雏形**——它实现了 dsh 三个理念的极简版：万物皆插件、类型化事件、可逆 effect。
>
> 预计时间：1~2 小时（抄一遍代码 + 读本文 + 跑通）。

---

## 1. 为什么是 TypeScript

dsh 用 TypeScript 写，不是偶然：

- **类型系统**让"插件契约"在编译期可检查（Python 要靠 runtime 或 mypy，体验差很多）
- **泛型 + keyof**能优雅地实现"类型化事件"（事件名 → payload 类型一一对应）
- **async/await**和 Python 几乎一样，上手无障碍
- Node.js 生态有大量 LLM/agent 工具链

本章你只需要掌握下表里的概念，就够读后续所有章节。

---

## 2. TS vs Python 核心概念对照

> 你已熟悉 Python。下面用对照表快速建立 TS 直觉。

### 2.1 类型声明

| 概念 | TypeScript | Python | 说明 |
|---|---|---|---|
| 变量类型 | `let x: number = 1` | `x: int = 1` | TS 类型在运行时**被擦除**，只用于编译期检查 |
| 常量 | `const x = 1` | `x = 1`（约定大写不可变） | `const` 不可重新赋值 |
| 联合类型 | `x: string \| number` | `x: str \| int`（3.10+） | TS 的 `\|` 是真联合类型，编译期穷尽检查 |
| 字面量类型 | `x: 'a' \| 'b'` | `Literal['a', 'b']` | TS 里字符串也能当类型 |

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

**经验法则**：描述对象/类形状用 `interface`，描述联合/函数/别名用 `type`。两者多数场景可互换。

### 2.3 泛型

```ts
// 泛型函数：<T> 是类型参数，类比 Python 的 TypeVar
function getService<T>(name: string): T | undefined { ... }

// 调用时显式指定类型
const logger = ctx.getService<(msg: string) => void>('logger')
```

```python
# Python 类比
T = TypeVar('T')
def get_service(name: str, type_: type[T]) -> T | None: ...
```

### 2.4 keyof 与索引访问类型（TS 的杀手锏）

```ts
interface Events {
  'greeting': { message: string }
  'count': { value: number }
}

type EventName = keyof Events        // 'greeting' | 'count'
type GreetingPayload = Events['greeting']  // { message: string }
```

这让"事件名 → payload 类型"的映射在编译期完全类型安全。Python 要做到同样效果非常啰嗦（TypedDict + 重载）。**这是后续 typed events 的核心技巧**。

### 2.5 async/await（几乎和 Python 一样）

```ts
async function main(): Promise<void> {
  const result = await someAsyncOp()
}
```

```python
async def main() -> None:
    result = await some_async_op()
```

唯一区别：TS 异步函数返回 `Promise<T>`，Python 返回 `Coroutine`。`await` 用法完全相同。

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

### 2.7 class 修饰符

| TS | Python | 说明 |
|---|---|---|
| `private` | `_name`（约定） | TS **强制**外部不可访问，Python 只是约定 |
| `readonly` | `Final` | 不可重新赋值 |
| `public`（默认） | 默认 | |

### 2.8 可选属性

```ts
interface Config {
  host?: string        // 可选，存在时是 string
  port: number         // 必选
}
```

```python
# Python 类比：TypedDict 的 total=False，或 dataclass 默认值
```

---

## 3. 代码导读

> 按阅读顺序逐文件讲解。建议边读边对照 `packages/ts-primer/src/` 里的代码。

### 3.1 `types.ts` —— 契约定义

这个文件定义了三个核心契约，它们是整个 mini-harness 的骨架：

```ts
export interface Disposable {
  dispose(): void
}
```

**Disposable 是 dsh "可逆 effect" 的根基**。每次"注册"（注册服务、注册事件监听、注册工具……）都返回一个 Disposable，调用 `dispose()` 就撤销这次注册。dsh 里插件卸载时，就是把它 install 时拿到的所有 Disposable 全部 dispose 掉，于是它贡献的一切都自动消失。

```ts
export type EventHandler<T> = (payload: T) => void | Promise<void>
```

事件处理器：接收 payload，可同步可异步。`void | Promise<void>` 这个联合类型让两种写法都合法。

```ts
export interface Plugin {
  readonly name: string
  install(ctx: Context): Disposable | Promise<Disposable>
}
```

**Plugin 是 dsh "万物皆插件" 的契约**。插件只做一件事：install 时往 ctx 贡献东西，并返回 Disposable 用于回滚。dsh 的模型适配器、工具表、会话日志、agent loop 都符合这个契约。

### 3.2 `event-bus.ts` —— 类型化事件

这是本章最值得细看的文件。核心是泛型签名：

```ts
export class EventBus<E extends Record<string, unknown>> {
  on<K extends keyof E>(event: K, handler: EventHandler<E[K]>): Disposable
  async emit<K extends keyof E>(event: K, payload: E[K]): Promise<void>
}
```

- `E` 是"事件名 → payload 类型"的映射（如 `{ greeting: { message: string } }`）
- `K extends keyof E`：K 只能是 E 里的事件名，写错事件名编译就报错
- `E[K]`：自动取出对应事件的 payload 类型，handler 参数和 emit 参数都自动正确

**这就是 dsh typed events 的精髓**。dsh 的 `SessionEventMap` 就是这个 E，所有 session 事件都类型安全。

`on` 返回 Disposable——监听也能单独卸载，和注册服务一样是可逆 effect。

`emit` 里用 `[...set]` 复制一份再遍历，是为了避免遍历过程中有人 dispose 导致 Set 边遍历边改（JS 的 Set 迭代器对增删敏感）。

### 3.3 `context.ts` —— 共享上下文

```ts
export class AppContext {
  registerService(name: string, service: unknown, owner: string): Disposable
  getService<T>(name: string): T | undefined
}
```

这是 dsh 的 `ctx` 的极简版。真实 dsh 的 ctx 上有 `ctx.sessions`、`ctx.tools`、`ctx.llm`、`ctx.fs`……全是插件挂上去的。

注意 `owners` 表的设计：记录每个服务是谁注册的。当 A 的服务被 B 覆盖后，A 卸载时不会误删 B 的服务——`dispose` 里先检查 `owners.get(name) === owner`。**这是"可逆 effect"安全回滚的关键细节**。

### 3.4 `plugin-registry.ts` —— 插件生命周期

```ts
async install(plugin: Plugin, ctx: AppContext): Promise<Disposable>
uninstall(name: string): void
disposeAll(): void   // 后装先卸（栈式）
```

`install` 调用 `plugin.install(ctx)` 拿到 Disposable 并记录。`disposeAll` 用 `pop()` 从尾部开始卸载——**后装的先卸**，保证依赖顺序正确（如果 B 依赖 A 的服务，B 一定后装，卸载时先卸 B 再卸 A）。

### 3.5 `demo.ts` —— 串起来跑

demo 注册两个插件：
- **logger**：往 ctx 挂 `logger` 服务 + 监听 `greeting` 事件
- **counter**：往 ctx 挂 `counter` 服务 + 监听 `count` 事件累加

然后 emit 事件、卸载 logger、再 emit——你会看到 logger 的服务和监听都自动回滚了。**这就是"可逆 effect"的直观演示**。

---

## 4. 运行

```sh
# 1. 安装依赖（首次）
pnpm install

# 2. 跑 demo
pnpm --filter @tutorial/ts-primer exec tsx src/demo.ts

# 3. 跑测试
pnpm --filter @tutorial/ts-primer test
```

预期 demo 输出（关键部分）：

```
[plugin] + installed: logger
[plugin] + installed: counter

--- emit 事件 ---
  [logger] hello, dsh!
  [counter] total = 10
  [counter] total = 15

--- 卸载 logger（观察回滚）---
[plugin] - uninstalled: logger
ctx 有 logger? false
greeting 监听器数量: 0

--- 再 emit greeting（应无 [logger] 输出）---
```

卸载 logger 后，`greeting` 事件再 emit 时没有任何输出——监听器已被自动移除。这就是 reversible effect。

---

## 5. 练习（可选，巩固理解）

1. **加一个事件**：在 `MyEvents` 里加 `error: { code: number }`，写个插件监听它并往 ctx 注册一个 `errorHandler` 服务。观察类型安全：故意 emit 错误的 payload 类型，看编译报错。
2. **覆盖测试**：注册两个同名 `logger` 服务，卸载第一个，确认第二个仍在（对应 `plugin-registry.test.ts` 里的"后注册覆盖先注册"用例）。
3. **思考**：如果 logger 的 install 里忘了在 dispose 中调 `sub.dispose()`，会发生什么？（答：logger 卸载后 greeting 事件仍会触发它的监听——内存泄漏 + 逻辑错误。这就是为什么 Disposable 组合要严谨。）

---

## 6. 本章学到的 dsh 理念

| 理念 | 本章体现 | 后续章节会怎么扩展 |
|---|---|---|
| 万物皆插件 | `Plugin` 接口 + `PluginRegistry` | 第 1 章正式建 plugin tree |
| 可逆 effect | `Disposable` + `dispose` 回滚 | 第 2 章深入 effect 语义 |
| 类型化事件 | `EventBus<E>` + `keyof E` | 第 3 章加 waterfall/serial 两种事件 |
| 共享 context | `AppContext` 服务表 | 第 4 章起 ctx 上逐步长出 sessions/tools/llm |

---

## 7. 下一章预告

**第 1 章：万物皆插件**——把本章的 `Plugin` / `PluginRegistry` 正式化，引入 Cordis 风格的 plugin tree：插件可以依赖插件、按拓扑序安装、卸载时整棵子树回滚。我们会开始造 `packages/mini-dsh/`。