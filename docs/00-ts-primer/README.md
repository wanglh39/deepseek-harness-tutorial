# Part 0：TypeScript 从零入门

> **目标**：你没系统学过 TypeScript。本章从**最基础的语法**开始，一步步引入类型系统，最后用一个"事件总线 + 插件注册"demo 把所有概念串起来。**这个 demo 同时就是 mini-harness 的雏形**——它实现了 dsh 三个理念的极简版：万物皆插件、类型化事件、可逆 effect。
>
> 预计时间：3~4 小时（读本文 + 抄一遍代码 + 跑通 + 做练习）。

---

## 1. 为什么是 TypeScript

你是 Python 开发者，为什么要学 TypeScript？这不是"哪个语言更好"的问题，而是**dsh 用 TS 写的，你要读懂它的代码**。

好消息：TS 的 `async/await` 语法和 Python 几乎一模一样，变量/函数/类的基本概念也相通。**你可以把 TS 想象成"带编译期类型检查的 Python"**——大部分语法你都能猜到，类型系统是额外加的"编译期护栏"，它不改变运行时行为，只在你写错时提前报错。

> **心智模型**：Python 是"运行时报错"，TS 是"编译期报错"。TS 的类型在运行时**完全不存在**（被擦除），只在你写代码和编译时检查。这让很多错误在写代码时就暴露，而不是等运行时才崩。

本章的学习路径：

```
第 2 节：JS/TS 基础语法（变量、函数、控制流、数组、对象）
    ↓
第 3 节：类型系统入门（基础类型 → 联合类型 → interface → 泛型 → keyof）
    ↓
第 4 节：async/await + class（和 Python 对比）
    ↓
第 5 节：综合 demo（事件总线 + 插件注册——把前面学的全用上）
```

---

## 2. JS/TS 基础语法

> 如果你已经会 JavaScript，可以跳到第 3 节。本节面向**完全没写过 JS**的读者。

### 2.1 变量声明：let 与 const

```ts
let count = 0          // let：可以重新赋值
count = 1

const name = 'alice'   // const：不可重新赋值（但对象内容可改，见下文）
// name = 'bob'        // ❌ 编译报错
```

```python
# Python 类比
count = 0
count = 1              # 等价于 let

# Python 没有真正的 const，约定大写不可变：
NAME = 'alice'
```

**规则**：默认用 `const`，需要重新赋值时才用 `let`。永远不用 `var`（它是老语法，有作用域陷阱）。

### 2.2 基本数据类型

```ts
let n: number = 42           // 数字（整数和浮点数都是 number）
let s: string = 'hello'      // 字符串
let b: boolean = true        // 布尔
let u: undefined = undefined // 未定义
let nu: null = null          // 空
```

```python
# Python 类比
n: int | float = 42      # Python 区分 int 和 float，TS 统一用 number
s: str = 'hello'
b: bool = True
# Python 没有 undefined，只有 None
```

**关键区别**：JS/TS 的 `typeof null` 是 `"object"`（历史 bug），但 `typeof undefined` 是 `"undefined"`。

### 2.3 函数

```ts
// 普通函数
function add(a: number, b: number): number {
  return a + b
}

// 箭头函数（更常用，类似 Python lambda 但更强大）
const multiply = (a: number, b: number): number => a * b

// 调用
add(1, 2)        // 3
multiply(3, 4)   // 12
```

```python
# Python 类比
def add(a: int, b: int) -> int:
    return a + b

multiply = lambda a, b: a * b   # Python lambda 只能写一行
# TS 箭头函数可以写多行：
```

```ts
// 箭头函数多行（用花括号 + return）
const greet = (name: string): string => {
  const msg = `Hello, ${name}!`   // 模板字符串，类似 Python f-string
  return msg
}
```

**模板字符串**：反引号包裹，`${expr}` 插值，类比 Python f-string：
```ts
const name = 'world'
const msg = `Hello, ${name}!`    // "Hello, world!"
// Python: f"Hello, {name}!"
```

### 2.4 控制流

```ts
// if/else：和 Python 几乎一样，只是用花括号
if (x > 0) {
  console.log('正')
} else if (x < 0) {
  console.log('负')
} else {
  console.log('零')
}

// for 循环：TS 没有 Python 的 for-in 遍历列表
// 遍历数组用 for...of
const fruits = ['apple', 'banana', 'cherry']
for (const fruit of fruits) {
  console.log(fruit)
}
// Python: for fruit in fruits:

// while：完全一样
let i = 0
while (i < 10) {
  console.log(i)
  i++
}
```

**注意**：`i++` 是 `i = i + 1` 的简写。TS 没有 Python 的 `i += 1`……其实也有：`i += 1` 也可以用。

### 2.5 数组

```ts
// 创建
const nums: number[] = [1, 2, 3]
const strs: string[] = ['a', 'b', 'c']

// 访问
nums[0]            // 1（从 0 开始，和 Python 一样）
nums.length        // 3（Python 用 len(nums)）

// 常用方法
nums.push(4)       // 尾部添加（Python: nums.append(4)）
nums.pop()         // 尾部弹出
nums.map(x => x * 2)         // [2, 4, 6, 8]（Python: [x*2 for x in nums]）
nums.filter(x => x > 2)      // [3, 4]（Python: [x for x in nums if x > 2]）
nums.forEach(x => console.log(x))  // 遍历（无返回值）
nums.includes(3)            // true（Python: 3 in nums）
```

```python
# Python 类比
nums = [1, 2, 3]
nums.append(4)           # push
nums.pop()               # pop
[x * 2 for x in nums]    # map
[x for x in nums if x > 2]  # filter
3 in nums                # includes
```

**`map` 和 `filter` 是函数式编程的核心**——它们不修改原数组，返回新数组。这在 dsh 里大量使用。

### 2.6 对象

```ts
// 对象字面量（类似 Python dict，但有固定键）
const person = {
  name: 'alice',
  age: 30,
}

// 访问属性
person.name       // 'alice'（用点）
person['name']    // 'alice'（用方括号，和 Python dict 一样）

// 修改属性
person.age = 31   // ✅ 即使 person 是 const，属性仍可改

// 解构赋值（从对象里取属性）
const { name, age } = person    // name='alice', age=31
// Python: name, age = person['name'], person['age']

// 展开运算符（合并对象）
const person2 = { ...person, city: 'Beijing' }
// person2 = { name: 'alice', age: 31, city: 'Beijing' }
// Python 3.9+: {**person, 'city': 'Beijing'}
```

**`const` 的陷阱**：`const` 只防"重新赋值"，不防"修改内容"：
```ts
const arr = [1, 2, 3]
arr = [4]      // ❌ 重新赋值，报错
arr.push(4)    // ✅ 修改内容，可以！arr 变成 [1, 2, 3, 4]
```

### 2.7 模块：export 与 import

```ts
// math.ts —— 导出
export function add(a: number, b: number): number { return a + b }
export const PI = 3.14

// main.ts —— 导入
import { add, PI } from './math'     // 命名导入
add(1, 2)                             // 3
```

```python
# Python 类比
# math.py
def add(a, b): return a + b
PI = 3.14

# main.py
from math import add, PI
```

**路径**：`./math` 表示同目录下的 `math.ts`。`./` 不能省略（否则 TS 会去 node_modules 找）。

---

## 3. 类型系统入门

> 第 2 节的代码里已经出现了类型标注（`let n: number`），本节系统讲解。

### 3.1 类型标注

```ts
let x: number = 1           // 显式标注
let y = 1                   // 省略标注，TS 自动推导 y 是 number
```

**什么时候写标注**：
- 函数参数：**必须写**（TS 不会推导参数类型）
- 变量声明：能推导就省略，推导不出（如 `let x: string | number`）才写
- 函数返回值：公开 API 建议写，内部函数可省略

### 3.2 基础类型

| TS 类型 | Python 类比 | 说明 |
|---|---|---|
| `number` | `int` / `float` | 整数和浮点数统一 |
| `string` | `str` | 字符串 |
| `boolean` | `bool` | `true` / `false`（小写！） |
| `void` | `None`（返回值） | 函数无返回值 |
| `null` | `None` | 显式空值 |
| `undefined` | （无对应） | 未赋值，Python 没有 |
| `unknown` | `Any`（安全版） | 未知类型，用之前必须断言 |
| `never` | （无对应） | 永不返回（抛错或死循环） |

**`unknown` vs `any`**：
```ts
let a: any = 1
a.toUpperCase()    // ✅ 编译不报错（any 关闭了检查），但运行时崩

let u: unknown = 1
u.toUpperCase()    // ❌ 编译报错：unknown 不能直接用
;(u as string).toUpperCase()  // ✅ 先断言再用
```

**规则**：用 `unknown` 代替 `any`——`unknown` 强制你用之前先断言类型，更安全。

### 3.3 联合类型

```ts
let id: string | number     // 可以是 string 或 number
id = 'abc'                  // ✅
id = 123                    // ✅
id = true                   // ❌

// 联合类型 + 类型守卫
function formatId(id: string | number): string {
  if (typeof id === 'string') {
    return id.toUpperCase()     // TS 知道这里 id 是 string
  } else {
    return id.toFixed(0)        // TS 知道这里 id 是 number
  }
}
```

```python
# Python 类比（3.10+）
id: str | int = 'abc'

def format_id(id: str | int) -> str:
    if isinstance(id, str):
        return id.upper()
    else:
        return str(id)
```

### 3.4 字面量类型

```ts
let direction: 'left' | 'right'    // 只能是这两个字符串
direction = 'left'                 // ✅
direction = 'up'                   // ❌

let dice: 1 | 2 | 3 | 4 | 5 | 6   // 只能是这六个数字
```

```python
# Python 类比
from typing import Literal
direction: Literal['left', 'right'] = 'left'
```

字面量类型在 dsh 里大量使用——事件名（`'session/start'`）、工具名（`'calc'`）都是字面量类型。

### 3.5 数组类型

```ts
let nums: number[] = [1, 2, 3]           // 推荐写法
let strs: Array<string> = ['a', 'b']     // 等价写法
let matrix: number[][] = [[1, 2], [3, 4]] // 二维数组
```

### 3.6 对象类型与 interface

```ts
// 内联对象类型
let person: { name: string; age: number } = { name: 'alice', age: 30 }

// interface：给对象类型起名字（推荐，可复用）
interface Person {
  name: string
  age: number
}

let p: Person = { name: 'bob', age: 25 }
```

```python
# Python 类比
from typing import TypedDict

class Person(TypedDict):
    name: str
    age: int

p: Person = {'name': 'bob', 'age': 25}
```

**`interface` vs `type`**：
```ts
// interface：描述对象形状（可被 class implements）
interface Disposable {
  dispose(): void
}

// type：能描述任何类型（联合、函数、别名...）
type EventHandler<T> = (payload: T) => void | Promise<void>
type Status = 'idle' | 'running' | 'done'   // 联合类型
```

**经验法则**：描述对象/类形状用 `interface`，描述联合/函数/别名用 `type`。初学不用纠结，两者在对象场景下完全等价。

### 3.7 可选属性与 `?`

```ts
interface Config {
  host?: string        // 可选，存在时是 string，不存在时是 undefined
  port: number         // 必选
}

const c: Config = { port: 8080 }                    // ✅ host 可以不写
const c2: Config = { port: 8080, host: 'localhost' } // ✅
```

```python
# Python 类比：dataclass 默认值
from dataclasses import dataclass

@dataclass
class Config:
    port: int
    host: str | None = None    # 可选
```

`?` 是"可能不存在"的语法糖。`host?: string` 等价于 `host: string | undefined`。

### 3.8 readonly

```ts
interface Point {
  readonly x: number
  readonly y: number
}

const p: Point = { x: 1, y: 2 }
p.x = 3    // ❌ 编译报错：readonly
```

**`readonly` 的陷阱**：只防"重新赋值"，不防"修改内容"：
```ts
class C {
  readonly items: number[] = [1, 2, 3]
}
const c = new C()
c.items = [4]       // ❌ 报错：readonly
c.items.push(4)     // ✅ 可以！readonly 不防 mutate 内容
```

```python
# Python 类比：Final
from typing import Final
items: Final[list] = [1, 2, 3]
items.append(4)     # Final 也不防 append
```

### 3.9 类型断言 `as`

```ts
const value: unknown = 'hello'
const str = value as string    // "相信我，它是 string"
str.toUpperCase()              // ✅

// 另一种写法（等价）
const str2 = <string>value     // 不推荐，和 JSX 冲突
```

```python
# Python 类比
from typing import cast
str_value = cast(str, value)
```

**`as` 不安全**——TS 不检查，如果断言错了运行时会崩。尽量少用，只在"类型信息丢失了但逻辑上确实安全"时用。

### 3.10 泛型

泛型是"类型的参数"——类比 Python 的 `TypeVar`。

```ts
// 没有泛型：返回值类型丢失
function getFirst(arr: number[]): number { return arr[0] }
// 只能处理 number 数组？那 string 数组要再写一个？

// 有泛型：一个函数处理所有类型
function getFirst<T>(arr: T[]): T { return arr[0] }
//       ^^^ 类型参数 T

getFirst<number>([1, 2, 3])        // 返回 number
getFirst<string>(['a', 'b', 'c'])  // 返回 string
getFirst([1, 2, 3])                // TS 自动推导 T = number
```

```python
# Python 类比
from typing import TypeVar, TypeVarTuple
T = TypeVar('T')

def get_first(arr: list[T]) -> T:
    return arr[0]

get_first([1, 2, 3])       # T = int
get_first(['a', 'b', 'c']) # T = str
```

**为什么需要泛型**：让函数的输入输出类型有关联。没有泛型，`getFirst` 只能返回 `unknown`，调用方每次都要断言。有了泛型，返回值类型自动正确。

**泛型约束 `extends`**：
```ts
// 约束 T 必须有 length 属性
function logLength<T extends { length: number }>(x: T): void {
  console.log(x.length)
}
logLength('hello')     // ✅ string 有 length
logLength([1, 2, 3])   // ✅ array 有 length
logLength(123)         // ❌ number 没有 length
```

### 3.11 keyof 与索引类型（TS 的杀手锏）

这是本章**最重要的高级概念**，后续 typed events 全靠它：

```ts
interface Events {
  greeting: { message: string }
  count: { value: number }
}

type EventName = keyof Events              // 'greeting' | 'count'
type GreetingPayload = Events['greeting']  // { message: string }
```

- `keyof Events`：取出 Events 的所有键，组成联合类型 `'greeting' | 'count'`
- `Events['greeting']`：索引访问，取出 `greeting` 对应的值类型 `{ message: string }`

**这为什么重要**：当我们写 `bus.emit('count', payload)` 时，TS 能自动推导出 `payload` 必须是 `{ value: number }`。写错事件名或 payload 类型，**编译就报错**：

```ts
bus.emit('count', { value: 1 })           // ✅
bus.emit('count', { value: 'oops' })      // ❌ string 不能赋给 number
bus.emit('countt', { value: 1 })          // ❌ 'countt' 不在 keyof Events 里
```

Python 要做到同样效果非常啰嗦（`TypedDict` + 每个事件一个 `@overload`）。**这是 dsh 选 TS 的核心技术原因**。

---

## 4. async/await 与 class

### 4.1 async/await（几乎和 Python 一样）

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

```ts
// 创建 Promise
const p = new Promise<string>((resolve) => {
  setTimeout(() => resolve('done'), 1000)
})
const result = await p    // 等待 1 秒，result = 'done'
```

### 4.2 class 与修饰符

```ts
class Counter {
  private count: number = 0      // private：外部不可访问
  readonly id: string             // readonly：不可修改

  constructor(id: string) {
    this.id = id
  }

  increment(): void {
    this.count++
  }

  get value(): number {           // getter
    return this.count
  }
}

const c = new Counter('main')
c.increment()
c.increment()
console.log(c.value)    // 2
// c.count              // ❌ private，外部不可访问
// c.id = 'other'       // ❌ readonly
```

```python
# Python 类比
class Counter:
    def __init__(self, id: str):
        self._count = 0       # _count：约定私有
        self.id = id          # 没有真正的 readonly

    def increment(self) -> None:
        self._count += 1

    @property
    def value(self) -> int:
        return self._count
```

| TS | Python | 说明 |
|---|---|---|
| `private` | `_name`（约定） | TS **编译期强制**，Python 只是约定 |
| `readonly` | `Final` | 不可重新赋值 |
| `public`（默认） | 默认 | |
| `protected` | （无直接对应） | 子类可访问 |

---

## 5. 综合 demo：事件总线 + 插件注册

> 现在你已经学了 TS 的基础语法和类型系统。这个 demo 把它们**全用上**——它就是 mini-dsh 的雏形。

### 5.1 心智模型：临时集市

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

- **插件 = 摊主**：来的时候摆摊（注册服务）、报名听广播（注册事件监听）
- **Disposable = 收摊承诺**：每个摊主来时签一个"走的时候会收摊"的承诺
- **卸载 = 收摊**：调 `dispose()`，摊主把自己摆的东西全收走
- **可逆 effect**：摆摊是副作用，收摊是回滚

### 5.2 demo 执行流程

```
main()
  ├─ 创建 bus（广播站）、ctx（集市）、registry（摊主管理）
  ├─ 安装 logger 插件 → logger.install(ctx):
  │    ├─ bus.on('greeting', ...) → 报名听 greeting 频道
  │    ├─ ctx.registerService('logger', ...) → 摆 logger 摊位
  │    └─ return { dispose: () => { 取消监听; 撤摊位 } }
  ├─ 安装 counter 插件（同理）
  ├─ bus.emit('greeting', { message: 'hello' }) → logger 打印 "hello"
  ├─ registry.uninstall('logger') → dispose() → 取消监听 + 撤摊位
  └─ bus.emit('greeting', { message: '没人听了' }) → 无人响应
```

**核心观察**：logger 卸载后，它贡献的一切都自动消失了——这就是"可逆 effect"。

### 5.3 逐文件代码导读

> 建议边读边对照 `packages/ts-primer/src/` 里的代码。

#### `types.ts` —— 契约定义

```ts
export interface Disposable {
  dispose(): void
}
```

- `export`：导出，别的文件能 `import { Disposable }`
- `interface`：描述对象形状（"有 dispose 方法的对象"）
- `dispose(): void`：无参数，无返回值（类比 Python `-> None`）

**Python 类比**：`contextlib.AbstractContextManager` 的 `__exit__`。

```ts
export type EventHandler<T> = (payload: T) => void | Promise<void>
```

- `type`（不是 interface）：因为这是函数类型别名
- `<T>`：泛型参数，payload 的类型
- `void | Promise<void>`：返回值可同步（void）可异步（Promise）

```ts
export interface Plugin {
  readonly name: string
  install(ctx: Context): Disposable | Promise<Disposable>
}
```

插件契约：install 时往 ctx 贡献东西，返回 Disposable 用于回滚。

#### `event-bus.ts` —— 类型化事件总线

这是本章**最值得细看**的文件。

```ts
export class EventBus<E extends Record<string, unknown>> {
  private readonly handlers = new Map<keyof E, Set<EventHandler<unknown>>>()
```

- `class EventBus<E extends ...>`：泛型类。`E` 是"事件名 → payload 类型"的映射
- `E extends Record<string, unknown>`：约束 E 必须是键为 string 的映射
- `Map<keyof E, Set<...>>`：键是事件名（`keyof E`），值是一组监听器（`Set`）

```ts
on<K extends keyof E>(event: K, handler: EventHandler<E[K]>): Disposable {
  // ...
  return { dispose: () => { set!.delete(stored) } }
}
```

**这是类型化事件的精髓**：
- `<K extends keyof E>`：K 是 E 的某个键
- 调 `bus.on('greeting', h)` 时，TS 推导 `K = 'greeting'`
- 于是 `handler` 必须是 `EventHandler<E['greeting']>`，即 `EventHandler<{ message: string }>`
- **handler 的参数类型自动正确**，不用你写

```ts
async emit<K extends keyof E>(event: K, payload: E[K]): Promise<void> {
  const set = this.handlers.get(event)
  if (set === undefined) return
  for (const handler of [...set]) {   // 先复制再遍历（防边遍历边删）
    await handler(payload)
  }
}
```

- `payload: E[K]`：payload 类型自动从事件名推导
- `[...set]`：复制 Set 再遍历，防止 handler 里调 dispose 改变 Set

#### `context.ts` —— 共享上下文

```ts
registerService(name: string, service: unknown, owner: string): Disposable {
  this.services.set(name, service)
  this.owners.set(name, owner)
  return {
    dispose: () => {
      if (this.owners.get(name) === owner) {   // 只有当前 owner 还是自己时才删
        this.services.delete(name)
        this.owners.delete(name)
      }
    },
  }
}
```

**为什么检查 owner**——场景：
```
1. 插件 A 注册 'logger' → owners['logger'] = 'A'
2. 插件 B 注册 'logger'（覆盖）→ owners['logger'] = 'B'
3. 插件 A 卸载 → 检查 owners['logger'] === 'A'？不，是 'B' → 不删 ✅
4. 插件 B 卸载 → 检查 owners['logger'] === 'B'？是 → 删 ✅
```

没有这个检查，步骤 3 会把 B 的服务误删——A 卸载却影响了 B。

#### `plugin-registry.ts` —— 插件生命周期

```ts
disposeAll(): void {
  while (this.installed.length > 0) {
    const item = this.installed.pop()!   // 后装的先卸（逆序）
    item.disposable.dispose()
  }
}
```

**为什么逆序**：如果 B 依赖 A 的服务，B 一定后于 A 安装。卸载时要先卸 B 再卸 A。

#### `demo.ts` —— 串起来跑

```ts
interface MyEvents {
  greeting: { message: string }
  count: { value: number }
}
```

这就是 dsh `SessionEventMap` 的雏形：每个事件名绑定一个 payload 类型。

```ts
const loggerPlugin: Plugin = {
  name: 'logger',
  install(ctx) {
    const sub = bus.on('greeting', (p) => log(p.message))
    const svc = ctx.registerService('logger', log, 'logger')
    return { dispose() { sub.dispose(); svc.dispose() } }
  },
}
```

- `const loggerPlugin: Plugin = { ... }`：对象字面量标注类型为 Plugin
- `install(ctx)`：没写 `ctx: Context`——TS 从 Plugin 接口自动推断
- `bus.on('greeting', (p) => ...)`：p 自动推断为 `{ message: string }`
- **Disposable 组合**：两个 Disposable 组合成一个，dispose 时全部回滚

### 5.4 运行与调试

```sh
# 跑 demo
pnpm --filter @tutorial/ts-primer exec tsx src/demo.ts

# 跑测试
pnpm --filter @tutorial/ts-primer test
```

预期输出：
```
=== Part 0 Demo: 事件总线 + 插件注册 ===
[plugin] + installed: logger
[plugin] + installed: counter
--- emit 事件 ---
  [logger] hello, dsh!
  [counter] total = 10
--- 卸载 logger（观察回滚）---
[plugin] - uninstalled: logger
ctx 有 logger? false
greeting 监听器数量: 0
```

**调试技巧**：
- 在 VS Code 里悬停在变量上，看 TS 推导的类型
- 故意写错（如 `bus.emit('count', { value: 'oops' })`）看编译报什么错
- `tsx` 不做类型检查（只转译），类型检查靠 `tsc` 或 IDE

---

## 6. 常见陷阱与 FAQ

### Q1: `undefined` 和 `null` 有什么区别？

JS/TS 有两个"空"值：`undefined`（未定义）和 `null`（显式空）。实践中：`Map.get()` 找不到时返回 `undefined`；你自己表示"没有"时统一用 `undefined`。dsh 代码里 `null` 很少出现。

### Q2: `interface` 和 `type` 到底用哪个？

初学不用纠结。规则：描述对象形状用 `interface`，描述函数/联合/别名用 `type`。两者在对象场景下完全等价。

### Q3: `as` 断言安全吗？

不安全。`as` 是"相信我"的断言，TS 不检查。尽量少用，只在"类型信息丢失了但逻辑上安全"时用（如泛型存取）。

### Q4: 为什么 `readonly` 的数组还能 `push`？

`readonly` 只防"重新赋值"（`c.items = []` 报错），不防"修改内容"。要防内容修改，需要 `readonly number[]`（只读数组类型）。

### Q5: `void` 和 `undefined` 一样吗？

几乎一样。函数返回 `void` 意思是"调用方不应该用返回值"。实践中函数返回类型写 `void`，变量类型写 `undefined`。

### Q6: `import type` 是什么？

```ts
import { EventBus } from './event-bus'        // 值导入，运行时存在
import type { Plugin } from './types'          // 类型导入，运行时擦除
```

`import type` 只导入类型，编译后整行消失。好处：减少运行时依赖、避免循环依赖。规则：只用类型时加 `type`，要用值（new 实例、调函数）时不加。

### Q7: 泛型方法调用时不写 `<T>` 会怎样？

```ts
const x = ctx.getService('logger')                          // x 类型是 unknown
const y = ctx.getService<(msg: string) => void>('logger')   // y 类型正确
```

不写 `<T>` 时退化成 `unknown`。调泛型方法时要显式写类型参数。

### Q8: `typeof` 能检查自定义类型吗？

不能。`typeof` 只能区分 JS 原始类型（`number`/`string`/`boolean`/`object`/`undefined`）。`typeof []` 是 `"object"`，`typeof null` 也是 `"object"`。要区分自定义类型，用 `instanceof` 或类型守卫函数。

### Q9: TS 类型在运行时存在吗？

不存在。TS 编译成 JS 后，所有类型信息都被擦除。`let x: number = 1` 编译后就是 `let x = 1`。这意味着类型不能用来做运行时判断——类型安全是编译期的，不是运行时的。

---

## 7. 练习（可选，巩固理解）

1. **加一个事件**：在 `MyEvents` 里加 `error: { code: number }`，写个插件监听它并往 ctx 注册一个 `errorHandler` 服务。观察类型安全：故意 emit 错误的 payload 类型，看编译报错。

2. **覆盖测试**：注册两个同名 `logger` 服务，卸载第一个，确认第二个仍在。

3. **Disposable 组合**：写一个插件，install 里注册 3 个服务 + 2 个事件监听，手动组合成 1 个 Disposable 返回。卸载时验证 5 个全部回滚。

4. **类型推导练习**：在 VS Code 里悬停以下变量的类型：
   - `bus.on('greeting', (p) => ...)` 的 `p`
   - `ctx.getService<number>('x')` 的返回值
   - `[1, 'a', true].map(x => x)` 的返回值

5. **思考**：如果 logger 的 install 里忘了在 dispose 中调 `sub.dispose()`，会发生什么？
   > 答：logger 卸载后 greeting 事件仍会触发它的监听——内存泄漏 + 逻辑错误。这就是为什么第 2 章要引入 `DisposableScope` 自动跟踪。

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章体现 | 后续章节会怎么扩展 |
|---|---|---|
| 万物皆插件 | `Plugin` 接口 + `PluginRegistry` | 第 1 章正式建 plugin tree |
| 可逆 effect | `Disposable` + `dispose` 回滚 | 第 2 章引入 `DisposableScope` 自动跟踪 |
| 类型化事件 | `EventBus<E>` + `keyof E` | 第 3 章加 waterfall/serial 两种事件 |
| 共享 context | `AppContext` 服务表 | 第 4 章起 ctx 上逐步长出 sessions/tools/llm |

---

## 9. 下一章预告

**第 1 章：万物皆插件**——把本章的 `Plugin` / `PluginRegistry` 正式化，引入 Cordis 风格的 plugin tree：插件可以依赖插件、按拓扑序安装、卸载时整棵子树回滚。我们会开始造 `packages/mini-dsh/`。
