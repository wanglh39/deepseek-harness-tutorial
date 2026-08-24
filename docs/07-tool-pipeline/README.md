# 第 7 章：工具管道（Schema 验证 + 权限 + 格式化）

> **目标**：把第 6 章的极简 ToolRegistry 升级为完整工具管道。工具声明 JSON Schema 参数结构 + 权限标签，registry 在调用前验证参数、检查权限、格式化结果。agent loop 把 `tool.handler()` 改成 `toolRegistry.executeCall()`——增强对 agent loop 透明。
>
> 产出：`json-schema.ts`（极简验证器），扩展 `tool-registry.ts`，新增 26 个测试。

---

## 1. 设计动机：为什么需要工具管道

### 1.1 心智模型：工具管道是"银行柜台"

把 agent loop 想象成一个银行客户（模型），要办业务（调工具）。
第 6 章的做法是"客户直接进金库自己操作"——快，但危险。

```
第 6 章（无管道）：
  模型 ──直接──▶ handler(args)  ← 无人检查，模型传什么就执行什么

第 7 章（有管道）：
  模型 ──▶ ┌─────────────────────────────────┐ ──▶ handler(args)
           │  executeCall() 柜台              │
           │  ① 查工具是否存在（柜台有这业务？）│
           │  ② 检查权限（你有资格办吗？）     │
           │  ③ 验证参数（填的表合格吗？）     │
           │  ④ 执行 handler（办业务）         │
           │  ⑤ 格式化结果（给回执单）         │
           └─────────────────────────────────┘
```

柜台（executeCall）在客户（模型）和金库（handler）之间，
做四道检查再放行。客户不需要知道有检查——他只管"递表，等回执"。

### 1.2 第 6 章的三个问题

第 6 章的 agent loop 直接调 `tool.handler(call.args)`——模型传什么参数就执行什么。三个问题：

**问题 1：参数不合法**

模型可能传 `{ path: 123 }`（number 而非 string）。工具 handler 内部崩在奇怪的地方：

```ts
handler: async (args) => fs.readFile(args.path)
// args.path = 123（number），readFile 期望 string
// 错误：TypeError: The "path" argument must be of type string...
// 模型看到这个错误，完全不懂发生了什么
```

为什么这很糟糕？
- 错误信息是 Node.js 内部抛的，不是给模型看的——模型看到 `TypeError` 不知道怎么修正
- handler 可能有副作用（如写了一半文件才崩），留下脏状态
- 每个工具都要自己写参数检查，重复代码

**问题 2：没有权限控制**

所有注册的工具对模型都可见可调。无法实现：
- "只读模式"（隐藏写工具）——给模型一个安全沙箱
- "沙箱模式"（隐藏危险工具）——如 `exec`、`rm` 等高危操作
- "分级权限"——普通用户只能读，管理员能写

**问题 3：结果类型混乱**

工具返回 `number`/`object`/`null`，直接塞进 log 的 tool/result，模型看到的不一致：
- 有时是 `[object Object]`（对象被 toString）
- 有时是 `undefined`（空返回）
- 有时是 JSON 字符串（handler 自己 JSON.stringify 了）
- 模型难以理解这些不一致的格式

### 1.3 为什么不用现成的库？

| 方案 | 为什么不用 |
|---|---|
| `ajv`（JSON Schema 验证） | 引入运行时依赖，违反"零依赖"原则。教学项目手写验证器更能理解原理 |
| `zod` | 同上，且 zod 是 TS-first 的 schema 库，不是标准 JSON Schema |
| `pydantic`（Python） | 这是 TS 项目。但设计思想一致——声明式验证 |

手写的 `json-schema.ts` 只支持 5 个关键字（type/properties/required/items/description），但覆盖了 90% 的工具参数验证需求。真实 dsh 用 `ajv`，但接口一致——学完 mini-dsh 切换到 ajv 只需改一行 import。

### 1.4 解决方案一览

| 问题 | 解决 | 在哪做 | 代码变化 |
|---|---|---|---|
| 参数不合法 | JSON Schema 验证 | executeCall 第 3 步 | 新增 `json-schema.ts` |
| 没有权限控制 | permissions + grant/revoke | executeCall 第 2 步 + specs() 过滤 | Tool 加 `permissions` 字段 |
| 结果类型混乱 | formatResult 统一格式化 | executeCall 第 5 步 | 新增 `formatResult()` |

**关键约束**：agent loop 只改一行（`tool.handler()` → `toolRegistry.executeCall()`）。
这是第 5 章 Seam 设计的回报——接口稳定，内部增强对消费者透明。

---

## 2. 三个增强

### 2.1 JSON Schema 参数验证

#### 什么是 JSON Schema？

JSON Schema 是描述 JSON 数据结构的标准。一个 schema 就是一份"数据规格说明书"：

```ts
const readFile: Tool = {
  name: 'readFile',
  description: '读文件',
  parameters: {
    type: 'object',                    // 参数是一个对象
    properties: {
      path: { type: 'string', description: '文件路径' },  // path 属性必须是 string
      encoding: { type: 'string', description: '编码' },   // encoding 属性可选，也是 string
    },
    required: ['path'],                // path 必须存在
  },
  handler: async (args) => fs.readFile((args as { path: string }).path),
}
```

`executeCall` 调 handler 前先验证：
- `path` 存在（required）且是 string（type）→ 通过 ✅
- `path` 缺失 → 抛 `"$path: missing required property"`
- `path` 是 number → 抛 `"$path: expected string, got number"`
- `path` 是 string 但多了个 `foo: 123` → 通过（额外属性默认允许）

#### 验证器支持的 5 个关键字

```
type:        'object' | 'string' | 'number' | 'boolean' | 'array'
properties:  { key: JsonSchema }   —— 对象属性递归验证
required:    string[]              —— 必须存在的属性名
items:       JsonSchema            —— 数组每个元素都要符合此 schema
description: string                —— 描述（不验证，仅文档）
```

**图示：嵌套 schema 的递归验证**

```
schema: {
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          mode: { type: 'string' },
        },
        required: ['path']
      }
    }
  },
  required: ['files']
}

输入: { files: [{ path: '/a' }, { mode: 'r' }] }

验证过程（递归下降）:
  $                         type=object ✓
    $.files                 type=array  ✓
      $.files[0]            type=object ✓
        $.files[0].path     type=string ✓
        $.files[0].mode     不在输入中，跳过
      $.files[1]            type=object ✓
        $.files[1].path     required 但缺失 ✗ ← "missing required property"
        $.files[1].mode     type=string ✓
```

验证器返回错误数组：`["$.files[1].path: missing required property"]`。
收集所有错误（而非遇到第一个就停）——让模型一次看到全部问题，减少往返。

### 2.2 权限控制

#### 权限模型设计

```ts
const writeFile: Tool = {
  name: 'writeFile',
  description: '写文件',
  permissions: ['fs:write'],   // 声明需要 fs:write 权限
  handler: async (args) => fs.writeFile(...),
}

// registry 管理授权
registry.grant(['fs:read'])        // 只授 fs:read
registry.specs()                   // → 只含 readFile，不含 writeFile（模型看不到）
await registry.executeCall(...)    // 调 writeFile 会抛 "not all are granted"
```

权限模型有**两种模式**：

```
┌─────────────────────────────────────────────────┐
│  默认模式（grantedPermissions = null）            │
│                                                   │
│  所有工具可用，specs() 列出全部                    │
│  设计原因：不破坏第 6 章的测试（向后兼容）         │
│                                                   │
│  readFile  permissions=['fs:read']  → 可用 ✅    │
│  writeFile permissions=['fs:write'] → 可用 ✅    │
│  calc     permissions=undefined     → 可用 ✅    │
└─────────────────────────────────────────────────┘
          │
          │  registry.grant(['fs:read'])
          ▼
┌─────────────────────────────────────────────────┐
│  白名单模式（grantedPermissions = Set(['fs:read']))│
│                                                   │
│  只有列出的权限可用，specs() 过滤掉无权限工具      │
│                                                   │
│  readFile  permissions=['fs:read']  → 可用 ✅    │
│  writeFile permissions=['fs:write'] → 不可用 ❌  │
│  calc     permissions=undefined     → 可用 ✅    │
│                                                   │
│  specs() → [readFile, calc]  ← writeFile 被隐藏   │
└─────────────────────────────────────────────────┘
```

#### 权限规则

| 规则 | 说明 |
|---|---|
| **默认全授予** | `grantedPermissions = null` 时不检查，所有工具可用 |
| **grant 切白名单** | 第一次调 `grant()` 后进入白名单模式 |
| **无声明总是可用** | 工具没声明 `permissions` → 不受权限控制 |
| **全满足才可用** | 工具声明了 `permissions: ['a', 'b']` → a 和 b 都要被授予 |
| **specs 过滤** | `specs()` 只列出有权限的工具——模型根本看不到没权限的 |

#### 为什么 `specs()` 隐藏而非"列出但调用时抛错"？

```
方案 A（隐藏）：specs() 不列出无权限工具
  → 模型看不到 writeFile → 不会尝试调用 → 不浪费 step
  → 确定性防御

方案 B（列出但抛错）：specs() 列出所有工具，executeCall 抛权限错
  → 模型看到 writeFile → 可能尝试调用 → 浪费一个 step
  → 模型有时"明知没权限也要试" → 不确定性
```

mini-dsh 选方案 A——**最小暴露原则**。模型看不到的东西就不会去碰。

### 2.3 结果格式化

```ts
async executeCall(call): Promise<{ raw: unknown; formatted: string }>
```

`formatResult` 把任意类型转成模型可读字符串：

| 原始类型 | formatted | 为什么 |
|---|---|---|
| `string` | 原样 | 字符串已经是模型可读的 |
| `number` / `boolean` | `String(value)` | 转成字符串，如 `42` → `"42"` |
| `object` / `array` | `JSON.stringify(value, null, 2)` | 2 空格缩进，结构清晰 |
| `null` / `undefined` | `""` | 空结果，空字符串比 "null" 更不容易混淆 |

agent loop 把 `formatted` 写入 log 的 `tool/result`——模型看到的一致、可读。

**图示：格式化前后的对比**

```
第 6 章（无格式化）：
  handler 返回 { name: 'foo', size: 1024 }
  → log 记录 "[object Object]"
  → 模型看到 "[object Object]" ← 完全没用

第 7 章（有格式化）：
  handler 返回 { name: 'foo', size: 1024 }
  → formatResult → '{\n  "name": "foo",\n  "size": 1024\n}'
  → log 记录格式化后的 JSON
  → 模型看到结构化 JSON ← 可以理解和使用
```

---

## 3. 代码逐行讲解

### 3.1 `json-schema.ts` —— 验证器

```ts
export interface JsonSchema {
  readonly type?: 'object' | 'string' | 'number' | 'boolean' | 'array'
  readonly properties?: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly items?: JsonSchema
  readonly description?: string
}
```

- 所有字段 `readonly`——schema 是不可变的规格声明
- 所有字段可选（`?`）——可以只写 `{ type: 'string' }` 不写 properties
- `properties` 是 `Record<string, JsonSchema>`——每个属性自己也是一个 schema（递归）

```ts
export function validateAgainstSchema(value: unknown, schema: JsonSchema, path = '$'): string[] {
  const errors: string[] = []
```

- `value: unknown`——接受任何类型，TS 不信任输入
- `path = '$'`——路径前缀，用于错误信息定位。`$` 是根，递归时变成 `$.path`、`$.files[0]`
- 返回 `string[]`——错误信息数组，空数组 = 合法

```ts
  // type 检查
  if (schema.type !== undefined) {
    switch (schema.type) {
      case 'string':
        if (typeof value !== 'string') errors.push(`${path}: expected string, got ${typeof value}`)
        break
```

逐类型检查。`typeof` 是 TS/JS 的运行时类型检查操作符：
- `typeof "hello"` → `"string"`
- `typeof 42` → `"number"`
- `typeof true` → `"boolean"`
- `typeof {}` → `"object"`（注意：数组和 null 也是 `"object"`！）

```ts
      case 'object':
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          errors.push(`${path}: expected object, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`)
        }
        break
```

`object` 类型检查最复杂——因为 JS 的 `typeof null === 'object'`（历史 bug）和 `typeof [] === 'object'`。
所以要三重判断：是 object 且不是 null 且不是 array。

```ts
  // object: properties + required
  if (schema.type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>

    // required 检查
    if (schema.required !== undefined) {
      for (const key of schema.required) {
        if (!(key in obj)) errors.push(`${path}.${key}: missing required property`)
      }
    }
```

- `key in obj`——检查对象是否有某属性（包括继承的，但工具参数都是普通对象所以没问题）
- `as Record<string, unknown>`——类型断言，告诉 TS "我已经确认这是对象了，让我当字典用"

```ts
    // properties 递归验证
    if (schema.properties !== undefined) {
      for (const [key, subSchema] of Object.entries(schema.properties)) {
        if (key in obj) {
          errors.push(...validateAgainstSchema(obj[key], subSchema, `${path}.${key}`))
        }
      }
    }
  }
```

- `Object.entries(schema.properties)`——把 `{ path: {...}, mode: {...} }` 变成 `[['path', {...}], ['mode', {...}]]`
- `if (key in obj)`——只验证输入中存在的属性（可选属性缺失不报错）
- 递归调用 `validateAgainstSchema`，路径从 `$` 变成 `$.path`——错误信息能精确定位

```ts
  // array: items 递归验证
  if (schema.type === 'array' && Array.isArray(value)) {
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateAgainstSchema(value[i], schema.items, `${path}[${i}]`))
      }
    }
  }

  return errors
```

数组验证：每个元素都用 `items` schema 验证，路径用 `$.files[0]`、`$.files[1]` 标记索引。

### 3.2 `tool-registry.ts` —— ToolRegistry

```ts
export interface Tool {
  readonly name: string
  readonly description: string
  readonly parameters?: JsonSchema
  readonly permissions?: readonly string[]
  handler: (args: unknown) => Promise<unknown>
}
```

- `name`/`description`/`parameters`/`permissions` 都是 `readonly`——工具声明后不改
- `handler` 不是 readonly——理论上可以替换（如测试时 mock），但一般不改
- `handler` 接受 `unknown` 返回 `Promise<unknown>`——最宽松的类型，具体类型由 schema 约束

```ts
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()
  /** null = 全授予（默认）；Set = 白名单模式 */
  private grantedPermissions: Set<string> | null = null
```

- `Map<string, Tool>`——ES6 的有序映射，比普通对象更适合做注册表
- `grantedPermissions` 的两种状态：`null`（全授予）vs `Set`（白名单）
  - 为什么不用空数组 `[]` 表示全授予？因为 `[]` 是"什么都不授"，`null` 是"不检查"
  - 这是"三态"设计：未初始化（null）/ 空白名单（Set()）/ 有内容白名单（Set(['a','b'])）

```ts
  grant(permissions: readonly string[]): void {
    if (this.grantedPermissions === null) {
      this.grantedPermissions = new Set()  // 第一次调用：从 null 切到空 Set
    }
    for (const p of permissions) {
      this.grantedPermissions.add(p)
    }
  }
```

- 第一次 `grant()` 时从"全授予"切到"白名单"——这是一个**不可逆的状态转换**
- 一旦进入白名单模式，就回不去了（`revoke` 只移除权限，不切回 null）
- 为什么不可逆？因为切回 null 意味着"全授予"，这是安全风险——应该显式重新初始化

```ts
  isAvailable(tool: Tool): boolean {
    if (tool.permissions === undefined || tool.permissions.length === 0) {
      return true  // 无权限声明，总是可用
    }
    return tool.permissions.every((p) => this.hasPermission(p))
  }
```

- `every()`——所有权限都要满足（AND 逻辑）
- 如果要 OR 逻辑（任一权限满足即可），用 `some()`——但工具权限一般是 AND

```ts
  specs(): ToolSpec[] {
    return [...this.tools.values()]
      .filter((t) => this.isAvailable(t))  // 过滤掉无权限的
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }))
  }
```

- `[...this.tools.values()]`——Map 的 values 转 数组
- `filter` → `map`：先过滤再映射，避免对无权限工具做无用的 map
- 返回 `ToolSpec`（不含 handler 和 permissions）——给 LLM 的工具列表不需要这些

### 3.3 `executeCall` 逐行讲解

```ts
async executeCall(call: ToolCall): Promise<ToolExecResult> {
  // 1. 查工具
  const tool = this.tools.get(call.name)
  if (tool === undefined) {
    throw new Error(
      `Tool "${call.name}" not found. Available: ${this.specs().map((t) => t.name).join(', ') || '(none)'}`,
    )
  }
```

第 1 步：按名查找。找不到时错误信息**列出可用工具名**——帮模型知道有哪些选择。
注意用 `this.specs()` 而非 `this.tools`——只列出有权限的，不泄露无权限工具的存在。

```ts
  // 2. 检查权限
  if (!this.isAvailable(tool)) {
    throw new Error(
      `Tool "${call.name}" requires permissions [${tool.permissions?.join(', ')}] ` +
        `but not all are granted. Granted: [${this.grantedPermissions === null ? '*' : [...this.grantedPermissions].join(', ')}]`,
    )
  }
```

第 2 步：权限检查。错误信息同时显示"需要什么"和"已授什么"——帮调试。
`'*'` 表示全授予模式（但这个分支不会触发，因为全授予时 `isAvailable` 总是 true）。

```ts
  // 3. 验证参数 schema
  if (tool.parameters !== undefined) {
    const errors = validateAgainstSchema(call.args, tool.parameters)
    if (errors.length > 0) {
      throw new Error(
        `Tool "${call.name}" parameter validation failed:\n  ${errors.join('\n  ')}`,
      )
    }
  }
```

第 3 步：schema 验证。`tool.parameters` 可选——没声明 schema 的工具跳过验证（简单工具不需要）。
错误信息用 `\n  ` 换行缩进——多个错误每个一行，可读性好。

```ts
  // 4. 调 handler
  const raw = await tool.handler(call.args)

  // 5. 格式化结果
  const formatted = formatResult(raw)

  return { raw, formatted }
}
```

第 4-5 步：执行 handler，格式化结果。返回 `{ raw, formatted }`——
`raw` 给测试用（断言原始返回值），`formatted` 给 agent loop 用（写入 log）。

### 3.4 `formatResult` 逐行讲解

```ts
export function formatResult(raw: unknown): string {
  if (typeof raw === 'string') return raw        // 字符串原样返回
  if (raw === undefined || raw === null) return ''  // 空值返回空字符串
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)  // 数字/布尔转字符串
  return JSON.stringify(raw, null, 2)            // 其他（对象/数组）转 JSON
}
```

- 检查顺序很重要：先 string，再 null/undefined，再 number/boolean，最后兜底 JSON
- 为什么不直接 `JSON.stringify(raw, null, 2)` 全包？因为 `JSON.stringify("hello")` → `'"hello"'`（带引号），模型看到带引号的字符串会困惑
- `null, 2`：null 表示不用替换函数，2 表示 2 空格缩进

---

## 4. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| JSON Schema | `pydantic` / `jsonschema` 库 |
| `validateAgainstSchema` | `jsonschema.validate(value, schema)` |
| 权限标签 | `@requires_permission('fs:write')` 装饰器 |
| `grant` / `revoke` | Flask-Principal 的 `identity.provides` |
| `executeCall` 统一入口 | 中间件链：验证 → 鉴权 → 执行 → 格式化 |
| `formatResult` | `json.dumps(raw, indent=2)` |
| `grantedPermissions: null` | Python 的 `None` 表示"不检查" |

Python pydantic 类似模式：

```python
from pydantic import BaseModel

class ReadFileArgs(BaseModel):
    path: str

async def execute_call(call: ToolCall) -> ToolExecResult:
    tool = tools[call.name]
    if not has_permission(tool.permissions):
        raise PermissionError(...)
    args = ReadFileArgs(**call.args)      # 验证，不合法抛 ValidationError
    raw = await tool.handler(args)
    return ToolExecResult(raw=raw, formatted=json.dumps(raw, indent=2))
```

**关键差异**：pydantic 在 `ReadFileArgs(**call.args)` 时就验证并抛错，
mini-dsh 的 `validateAgainstSchema` 返回错误数组（收集所有错误再决定抛不抛）。
收集所有错误的好处：模型一次看到全部问题，减少修正往返。

---

## 5. 运行与调试

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例（26 个）：

```
JsonSchema 验证器（12 个）：
  ├─ type 检查：string/number/boolean/object/array 各类型
  ├─ required：缺失必需属性报错
  ├─ properties：递归验证嵌套对象
  ├─ items：递归验证数组元素
  └─ 嵌套 object + array 混合

formatResult（7 个）：
  ├─ string 原样返回
  ├─ number → String()
  ├─ boolean → String()
  ├─ object → JSON.stringify
  ├─ array → JSON.stringify
  ├─ null → ""
  └─ undefined → ""

权限（4 个）：
  ├─ 默认全授予
  ├─ grant 切白名单
  ├─ revoke 移除权限
  └─ 多权限需全部授权

executeCall（3 个）：
  ├─ 正常调用返回 { raw, formatted }
  ├─ 工具不存在抛错
  └─ schema 验证失败抛错
```

---

## 6. 常见陷阱与 FAQ

### Q1: 为什么 `specs()` 隐藏无权限工具，而不是列出但调用时抛错？

隐藏更安全——模型看不到就不会尝试调用，避免浪费一轮 step。且模型有时会"明知没权限也要试"，隐藏是确定性防御。

### Q2: schema 验证失败后，模型有机会纠正吗？

mini-dsh 里 `executeCall` 抛错，错误冒泡出 turn——turn 失败。
dsh 的真实实现会把错误作为 tool/result 写入 log，让模型看到"参数验证失败：path 必须是 string"，模型下一轮会修正参数重试。

```
mini-dsh（抛错，turn 失败）：
  executeCall 抛错 → turn 抛错 → 用户看到错误

dsh（错误写入 log，模型自修正）：
  executeCall 抛错 → 错误写入 tool/result → 模型看到错误
  → 模型下一轮传正确参数 → 成功
```

mini-dsh 简化了错误恢复，教学聚焦于管道结构本身。

### Q3: 权限和 Seam（第 5 章）有什么关系？

Seam 是"可替换能力"（换 provider），权限是"可见性控制"（隐藏工具）。两者正交：

```
Seam（第 5 章）：           权限（第 7 章）：
  fsSeam 的 provider          readFile 对模型可见
  可以换（mock → real）       writeFile 对模型不可见

  ↓                           ↓
  "谁来执行"                  "模型能不能看到"
  （运行时替换）              （声明时决定）
```

你可以换 fs provider（seam），同时控制哪些 fs 工具对模型可见（权限）。
dsh 里权限和 Profile/Bundle（第 9 章）关联——profile 可以声明授予哪些权限。

### Q4: `formatResult` 为什么用 `JSON.stringify(raw, null, 2)`？

2 空格缩进让模型更容易阅读结构化结果。对比：

```
无缩进：{"name":"foo","size":1024,"children":["a","b"]}
2空格：{
  "name": "foo",
  "size": 1024,
  "children": ["a", "b"]
}
```

模型读缩进版更容易理解结构。`JSON.stringify` 默认不转义 Unicode（`ensure_ascii=False`），中文正常显示。

### Q5: 工具没声明 parameters 会怎样？

跳过 schema 验证（`if (tool.parameters !== undefined)`）。模型传什么参数都直接到 handler。这是故意的——简单工具不需要 schema，避免繁琐。

```ts
// 需要验证（有 schema）
const readFile: Tool = {
  name: 'readFile',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  handler: async (args) => ...,
}

// 不验证（无 schema）
const ping: Tool = {
  name: 'ping',
  // 没有 parameters
  handler: async () => 'pong',
}
```

### Q6: `grantedPermissions` 为什么用 `null` 而非空数组表示"全授予"？

`null` = "不检查权限"（全授予），`Set()` = "检查，但白名单为空"（什么都不授）。

```ts
// null 模式
registry.hasPermission('fs:read')  // → true（不检查）

// grant([]) 后（空 Set 模式）
registry.grant([])
registry.hasPermission('fs:read')  // → false（白名单里没有）
```

这是三态设计：未初始化 / 空白名单 / 有内容白名单。用 `null` 区分"不检查"和"检查但为空"。

### Q7: 为什么验证器收集所有错误而非遇到第一个就停？

让模型一次看到全部问题，减少修正往返：

```
输入: { path: 123, content: true }
schema 要求: path 是 string, content 是 string

收集所有错误:
  ["$.path: expected string, got number",
   "$.content: expected string, got boolean"]

模型看到两个错误 → 一次修正两个参数 → 1 轮搞定

遇到第一个就停:
  ["$.path: expected string, got number"]
  模型修正 path → 再调 → 又报 content 错 → 2 轮才搞定
```

---

## 7. 练习（可选）

1. **加 enum 验证**：扩展 JsonSchema 支持 `enum: ['asc', 'desc']`，验证值必须在列表中。

   ```ts
   // 提示：在 validateAgainstSchema 里加
   if (schema.enum !== undefined) {
     if (!schema.enum.includes(value)) errors.push(`${path}: expected one of ${schema.enum.join(', ')}`)
   }
   ```

2. **权限组合**：写一个工具需要 `['fs:read', 'fs:write']`，先只授 `fs:read` 验证不可用，再授 `fs:write` 验证可用。

3. **端到端**：boot 完整 agent，注册带 schema 的工具，让 mock LLM 传非法参数，验证 agent loop 抛 schema 验证错误（而非 handler 内部崩溃）。

4. **思考**：为什么 `specs()` 隐藏无权限工具，而不是列出但调用时抛错？
   > 答：隐藏更安全——模型看不到就不会尝试调用，避免浪费一轮 step。且模型有时会"明知没权限也要试"，隐藏是确定性防御。

5. **加 minLength/maxLength**：扩展 JsonSchema 支持 `minLength: 1`（字符串最小长度），验证空字符串报错。

---

## 8. 本章学到的 dsh 理念

| 理念 | 本章实现 | dsh 对应 |
|---|---|---|
| 工具参数验证 | JSON Schema + executeCall | dsh 的工具 schema 验证 |
| 权限控制 | permissions + grant/revoke | dsh 的工具权限 + profile 授权 |
| 防御性设计 | 模型看不到无权限工具 | "最小暴露"原则 |
| 统一入口 | executeCall | dsh 的工具调用管道 |
| 对消费者透明 | agent loop 只改一行 | seam/registry 接口稳定的回报 |
| 渐进增强 | 第 6 章极简 → 第 7 章管道 | 不破坏已有能力向前演进 |
| 收集而非早停 | 验证器收集所有错误 | 让模型一次修正全部问题 |

---

## 9. 下一章预告

**第 8 章：LLM 适配器**——把 mock LLM 换成真实 DeepSeek API。实现流式响应（SSE 解析）、工具调用格式转换、错误重试。agent loop 代码不用改——换 `LlmSeam` 的 provider 即可（第 5 章埋下的伏笔兑现）。
