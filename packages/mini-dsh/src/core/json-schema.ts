// ============================================================================
// json-schema.ts —— 极简 JSON Schema 验证器（零依赖，教学用）
// ============================================================================
// dsh 用 JSON Schema 描述工具参数，调用前验证。真实项目用 ajv 等库，
// 这里手写一个极简版（支持 type/properties/required/items），够教学用。
//
// 支持的 schema 关键字：
//   type: 'object' | 'string' | 'number' | 'boolean' | 'array'
//   properties: { key: JsonSchema }   —— 对象属性递归验证
//   required: string[]                —— 必须存在的属性
//   items: JsonSchema                 —— 数组元素 schema
//   description: string               —— 描述（不验证，仅文档）
// ============================================================================

/**
 * 极简 JSON Schema。覆盖工具参数验证的常见需求。
 *
 * @example
 * const schema: JsonSchema = {
 *   type: 'object',
 *   properties: {
 *     path: { type: 'string', description: '文件路径' },
 *     content: { type: 'string' },
 *   },
 *   required: ['path'],
 * }
 */
export interface JsonSchema {
  readonly type?: 'object' | 'string' | 'number' | 'boolean' | 'array'
  readonly properties?: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly items?: JsonSchema
  readonly description?: string
}

/**
 * 验证 value 是否符合 schema。
 *
 * @returns 错误信息数组。空数组 = 合法。
 *
 * @example
 * const errors = validateAgainstSchema({ path: '/x' }, schema)
 * if (errors.length > 0) throw new Error(errors.join('; '))
 *
 * 【Python 类比】
 *   def validate(value, schema) -> list[str]:
 *       errors = []
 *       if schema.type == 'object' and not isinstance(value, dict): ...
 *       return errors
 */
export function validateAgainstSchema(value: unknown, schema: JsonSchema, path = '$'): string[] {
  const errors: string[] = []

  // type 检查
  if (schema.type !== undefined) {
    switch (schema.type) {
      case 'string':
        if (typeof value !== 'string') errors.push(`${path}: expected string, got ${typeof value}`)
        break
      case 'number':
        if (typeof value !== 'number') errors.push(`${path}: expected number, got ${typeof value}`)
        break
      case 'boolean':
        if (typeof value !== 'boolean') errors.push(`${path}: expected boolean, got ${typeof value}`)
        break
      case 'object':
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          errors.push(`${path}: expected object, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`)
        }
        break
      case 'array':
        if (!Array.isArray(value)) errors.push(`${path}: expected array, got ${typeof value}`)
        break
    }
  }

  // object: properties + required
  if (schema.type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>

    // required 检查
    if (schema.required !== undefined) {
      for (const key of schema.required) {
        if (!(key in obj)) errors.push(`${path}.${key}: missing required property`)
      }
    }

    // properties 递归验证
    if (schema.properties !== undefined) {
      for (const [key, subSchema] of Object.entries(schema.properties)) {
        if (key in obj) {
          errors.push(...validateAgainstSchema(obj[key], subSchema, `${path}.${key}`))
        }
      }
    }
  }

  // array: items 递归验证
  if (schema.type === 'array' && Array.isArray(value)) {
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateAgainstSchema(value[i], schema.items, `${path}[${i}]`))
      }
    }
  }

  return errors
}

/**
 * 验证并抛错（便捷方法）。
 *
 * @throws Error（含所有验证错误的合并信息）
 */
export function assertValid(value: unknown, schema: JsonSchema): void {
  const errors = validateAgainstSchema(value, schema)
  if (errors.length > 0) {
    throw new Error(`Schema validation failed:\n  ${errors.join('\n  ')}`)
  }
}