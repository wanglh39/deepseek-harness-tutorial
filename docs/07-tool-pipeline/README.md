# 第 7 章：工具管道（Schema 验证 + 权限 + 格式化）

> **目标**：把第 6 章的极简 ToolRegistry 升级为完整工具管道。工具声明 JSON Schema 参数结构 + 权限标签，registry 在调用前验证参数、检查权限、格式化结果。agent loop 把 `tool.handler()` 改成 `toolRegistry.executeCall()`——增强对 agent loop 透明。
>
> 产出：`json-schema.ts`（极简验证器），扩展 `tool-registry.ts`（Tool 加 parameters/permissions，ToolRegistry 加 grant/revoke/executeCall），扩展 `llm-seam.ts`（ToolSpec 加 parameters），改 `agent-loop.ts`（用 executeCall），新增 26 个测试。

---

## 1. 为什么需要工具管道

第 6 章的 agent loop 直接调 `tool.handler(call.args)`——模型传什么参数就执行什么。这有三个问题：

1. **参数不合法**：模型可能传 `{ path: 123 }`（number 而非 string），工具 handler 内部崩在奇怪的地方，错误信息难懂
2. **没有权限控制**：所有注册的工具对模型都可见可调。无法实现"只读模式"（隐藏写工具）
3. **结果类型混乱**：工具返回 `number`/`object`/`null`，直接塞进 log 的 tool/result，模型看到的不一致

第 7 章的工具管道解决这三个问题，**且 agent loop 只改一行**（`tool.handler()` → `toolRegistry.executeCall()`）。

---

## 2. 三个增强

### 2.1 JSON Schema 参数验证

```ts
const readFile: Tool = {
  name: 'readFile',
  description: '读文件',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径' },
    },
    required: ['path'],
  },
  handler: async (args) => fs.readFile((args as { path: string }).path),
}
```

`parameters` 是 JSON Schema。`executeCall` 调 handler 前先验证：
- `path` 存在（required）且是 string（type）→ 通过
- `path` 缺失 → 抛 `"missing required property"`
- `path` 是 number → 抛 `"expected string, got number"`

验证器是手写的极简版（`json-schema.ts`），支持 `type`/`properties`/`required`/`items`，零依赖。真实项目用 `ajv`，但教学项目保持零依赖。

### 2.2 权限控制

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

权限模型：
- **默认全授予**（`grantedPermissions = null`）——不破坏第 6 章的测试
- `grant(p)` 后切到**白名单模式**：只有列出的权限可用
- 工具没声明 `permissions` → 总是可用
- 工具声明了 `permissions` → 每个 permission 都要被授予才可用
- `specs()` 只列出有权限的工具——**模型根本看不到没权限的工具**，不会尝试调用

dsh 的真实做法更细：权限和 Profile/Bundle（第 9 章）关联，不同 profile 授不同权限集。

### 2.3 结果格式化

```ts
async executeCall(call): Promise<{ raw: unknown; formatted: string }>
```

`executeCall` 返回 `raw`（handler 原始返回值）和 `formatted`（格式化字符串）。格式化规则：

| 原始类型 | formatted |
|---|---|
| `string` | 原样 |
| `number` / `boolean` | `String(value)` |
| `object` / `array` | `JSON.stringify(value, null, 2)` |
| `null` / `undefined` | `""` |

agent loop 把 `formatted` 写入 log 的 `tool/result`——模型看到的一致、可读。

---

## 3. executeCall —— 统一入口

```ts
async executeCall(call: ToolCall): Promise<ToolExecResult> {
  // 1. 查工具
  const tool = this.tools.get(call.name)
  if (tool === undefined) throw new Error(`Tool "${call.name}" not found...`)

  // 2. 检查权限
  if (!this.isAvailable(tool)) throw new Error(`not all are granted...`)

  // 3. 验证参数 schema
  if (tool.parameters !== undefined) {
    const errors = validateAgainstSchema(call.args, tool.parameters)
    if (errors.length > 0) throw new Error(`validation failed...`)
  }

  // 4. 调 handler
  const raw = await tool.handler(call.args)

  // 5. 格式化结果
  return { raw, formatted: formatResult(raw) }
}
```

agent loop 第 6 章的代码：

```ts
const tool = toolRegistry.get(call.name)
if (tool === undefined) throw ...
const result = await tool.handler(call.args)
```

第 7 章改成：

```ts
const { formatted } = await toolRegistry.executeCall(call)
```

**3 行变 1 行**，且 schema 验证/权限检查/格式化全内置。这就是"对 agent loop 透明"——agent loop 不用知道工具管道内部做了什么。

---

## 4. 代码导读

### `json-schema.ts`

```ts
interface JsonSchema {
  type?: 'object' | 'string' | 'number' | 'boolean' | 'array'
  properties?: Readonly<Record<string, JsonSchema>>
  required?: readonly string[]
  items?: JsonSchema
  description?: string
}

function validateAgainstSchema(value: unknown, schema: JsonSchema, path?: string): string[]
function assertValid(value: unknown, schema: JsonSchema): void
```

`validateAgainstSchema` 递归验证，返回错误字符串数组（空 = 合法）。`path` 是当前路径（如 `$.path`），用于错误定位。

### `tool-registry.ts` 的扩展

Tool 接口加两个可选字段：

```ts
interface Tool {
  name: string
  description: string
  parameters?: JsonSchema        // 新增
  permissions?: readonly string[] // 新增
  handler: (args: unknown) => Promise<unknown>
}
```

ToolRegistry 新增方法：

```ts
grant(permissions: readonly string[]): void
revoke(permissions: readonly string[]): void
hasPermission(permission: string): boolean
isAvailable(tool: Tool): boolean
executeCall(call: ToolCall): Promise<ToolExecResult>
```

`specs()` 改为只返回有权限的工具，且带上 `parameters`（让 LLM 知道参数结构）。

### `llm-seam.ts` 的扩展

```ts
interface ToolSpec {
  name: string
  description: string
  parameters?: JsonSchema  // 新增
}
```

传给 LLM 的工具规格现在含 schema——真实 DeepSeek API 会把它转成 `function.parameters`（OpenAI 格式）。

---

## 5. Python 类比

| 本章概念 | Python 类比 |
|---|---|
| JSON Schema | `pydantic` / `jsonschema` 库的 schema 验证 |
| `validateAgainstSchema` | `jsonschema.validate(value, schema)` |
| 权限标签 | `@requires_permission('fs:write')` 装饰器 |
| `grant` / `revoke` | Flask-Principal 的 `identity.provides` / `identity.revoke` |
| `executeCall` 统一入口 | 中间件链：验证 → 鉴权 → 执行 → 格式化 |
| `formatResult` | `json.dumps(raw, indent=2)` |

Python pydantic 类似模式：

```python
from pydantic import BaseModel

class ReadFileArgs(BaseModel):
    path: str

async def execute_call(call: ToolCall) -> ToolExecResult:
    tool = tools[call.name]
    if not has_permission(tool.permissions):
        raise PermissionError(...)
    args = ReadFileArgs(**call.args)      # 验证
    raw = await tool.handler(args)
    return ToolExecResult(raw=raw, formatted=json.dumps(raw, indent=2))
```

---

## 6. 运行

```sh
pnpm --filter @tutorial/mini-dsh test
```

关键测试用例（`test/tool-pipeline.test.ts`，26 个）：
- **JsonSchema 验证器**：type 检查、required、properties 递归、array items、嵌套 object、assertValid
- **formatResult**：string/number/boolean/object/array/null/undefined
- **权限**：默认全授予、grant 切白名单、revoke、无权限声明总是可用、有权限声明需授权、多权限需全部授权
- **executeCall**：正常调用、工具不存在、schema 验证失败、schema 验证通过、权限不足、结果格式化、specs 含 parameters

---

## 7. 练习（可选）

1. **加 enum 验证**：扩展 JsonSchema 支持 `enum: ['asc', 'desc']`，验证值必须在列表中。写测试。
2. **权限组合**：写一个工具需要 `['fs:read', 'fs:write']`，先只授 `fs:read` 验证不可用，再授 `fs:write` 验证可用。
3. **端到端**：boot 完整 agent，注册带 schema 的工具，让 mock LLM 传非法参数，验证 agent loop 抛 schema 验证错误（而非 handler 内部崩溃）。
4. **思考**：为什么 `specs()` 隐藏无权限工具，而不是列出但调用时抛错？（答：隐藏更安全——模型看不到就不会尝试调用，避免浪费一轮 step。且模型有时会"明知没权限也要试"，隐藏是确定性防御。）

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

---

## 9. 下一章预告

**第 8 章：LLM 适配器**——把 mock LLM 换成真实 DeepSeek API。实现流式响应（SSE 解析）、工具调用格式转换（内部 ToolCall ↔ OpenAI function_call 格式）、错误重试。agent loop 代码不用改——换 `LlmSeam` 的 provider 即可（第 5 章埋下的伏笔兑现）。