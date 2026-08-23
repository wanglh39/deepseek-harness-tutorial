// ============================================================================
// tool-pipeline.test.ts —— 工具管道测试（schema 验证 + 权限 + 格式化 + executeCall）
// ============================================================================

import { describe, it, expect } from 'vitest'
import {
  ToolRegistry,
  validateAgainstSchema,
  assertValid,
  formatResult,
  type JsonSchema,
} from '../src/index'

// ---- JSON Schema 验证器 ----

describe('JsonSchema 验证器', () => {
  it('type 检查：string/number/boolean/object/array', () => {
    expect(validateAgainstSchema('hi', { type: 'string' })).toEqual([])
    expect(validateAgainstSchema(42, { type: 'string' })).toEqual(['$: expected string, got number'])

    expect(validateAgainstSchema(42, { type: 'number' })).toEqual([])
    expect(validateAgainstSchema('42', { type: 'number' })).toHaveLength(1)

    expect(validateAgainstSchema(true, { type: 'boolean' })).toEqual([])
    expect(validateAgainstSchema({}, { type: 'object' })).toEqual([])
    expect(validateAgainstSchema([], { type: 'array' })).toEqual([])
    expect(validateAgainstSchema(null, { type: 'object' })).toEqual(['$: expected object, got null'])
  })

  it('required 属性检查', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
      required: ['a', 'b'],
    }
    expect(validateAgainstSchema({ a: 'x', b: 1 }, schema)).toEqual([])
    expect(validateAgainstSchema({ a: 'x' }, schema)).toEqual(['$.b: missing required property'])
    expect(validateAgainstSchema({}, schema)).toEqual([
      '$.a: missing required property',
      '$.b: missing required property',
    ])
  })

  it('properties 递归验证', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        path: { type: 'string' },
        count: { type: 'number' },
      },
    }
    expect(validateAgainstSchema({ path: '/x', count: 3 }, schema)).toEqual([])
    expect(validateAgainstSchema({ path: 123, count: 3 }, schema)).toEqual([
      '$.path: expected string, got number',
    ])
  })

  it('array items 递归验证', () => {
    const schema: JsonSchema = {
      type: 'array',
      items: { type: 'string' },
    }
    expect(validateAgainstSchema(['a', 'b'], schema)).toEqual([])
    expect(validateAgainstSchema(['a', 123], schema)).toEqual([
      '$[1]: expected string, got number',
    ])
  })

  it('嵌套 object', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: { x: { type: 'number' } },
          required: ['x'],
        },
      },
    }
    expect(validateAgainstSchema({ nested: { x: 1 } }, schema)).toEqual([])
    expect(validateAgainstSchema({ nested: {} }, schema)).toEqual([
      '$.nested.x: missing required property',
    ])
  })

  it('assertValid 合法时不抛错', () => {
    expect(() => assertValid({ a: 'x' }, { type: 'object', properties: { a: { type: 'string' } } })).not.toThrow()
  })

  it('assertValid 非法时抛错含错误信息', () => {
    expect(() => assertValid({ a: 1 }, { type: 'object', properties: { a: { type: 'string' } } })).toThrow(/expected string/)
  })
})

// ---- 结果格式化 ----

describe('formatResult', () => {
  it('string 原样返回', () => {
    expect(formatResult('hello')).toBe('hello')
  })
  it('number → String()', () => {
    expect(formatResult(42)).toBe('42')
  })
  it('boolean → String()', () => {
    expect(formatResult(true)).toBe('true')
  })
  it('object → JSON.stringify', () => {
    expect(formatResult({ a: 1 })).toBe('{\n  "a": 1\n}')
  })
  it('array → JSON.stringify', () => {
    expect(formatResult([1, 2])).toBe('[\n  1,\n  2\n]')
  })
  it('null/undefined → 空字符串', () => {
    expect(formatResult(null)).toBe('')
    expect(formatResult(undefined)).toBe('')
  })
})

// ---- ToolRegistry 权限 ----

describe('ToolRegistry 权限', () => {
  it('默认全授予', () => {
    const reg = new ToolRegistry()
    expect(reg.isWhitelistMode).toBe(false)
    expect(reg.hasPermission('anything')).toBe(true)
  })

  it('grant 后切到白名单模式', () => {
    const reg = new ToolRegistry()
    reg.grant(['fs:read'])
    expect(reg.isWhitelistMode).toBe(true)
    expect(reg.hasPermission('fs:read')).toBe(true)
    expect(reg.hasPermission('fs:write')).toBe(false)
  })

  it('revoke 撤权', () => {
    const reg = new ToolRegistry()
    reg.grant(['fs:read', 'fs:write'])
    reg.revoke(['fs:write'])
    expect(reg.hasPermission('fs:read')).toBe(true)
    expect(reg.hasPermission('fs:write')).toBe(false)
  })

  it('无权限声明的工具总是可用', () => {
    const reg = new ToolRegistry()
    reg.grant([]) // 白名单模式，但没授任何权限
    reg.register({ name: 't', description: '无权限工具', handler: async () => 1 })
    expect(reg.isAvailable(reg.get('t')!)).toBe(true)
    expect(reg.specs()).toHaveLength(1)
  })

  it('有权限声明的工具需授权才可用', () => {
    const reg = new ToolRegistry()
    reg.grant(['fs:read']) // 只授 fs:read
    reg.register({
      name: 'readFile',
      description: '读文件',
      permissions: ['fs:read'],
      handler: async () => 'content',
    })
    reg.register({
      name: 'writeFile',
      description: '写文件',
      permissions: ['fs:write'],
      handler: async () => undefined,
    })
    expect(reg.isAvailable(reg.get('readFile')!)).toBe(true)
    expect(reg.isAvailable(reg.get('writeFile')!)).toBe(false)
    const names = reg.specs().map((s) => s.name)
    expect(names).toEqual(['readFile']) // writeFile 不可见
  })

  it('多权限工具需全部授权', () => {
    const reg = new ToolRegistry()
    reg.grant(['fs:read'])
    reg.register({
      name: 'moveFile',
      description: '移动文件',
      permissions: ['fs:read', 'fs:write'],
      handler: async () => undefined,
    })
    expect(reg.isAvailable(reg.get('moveFile')!)).toBe(false)
    reg.grant(['fs:write'])
    expect(reg.isAvailable(reg.get('moveFile')!)).toBe(true)
  })
})

// ---- executeCall 统一入口 ----

describe('executeCall 统一入口', () => {
  it('正常调用：返回 raw + formatted', async () => {
    const reg = new ToolRegistry()
    reg.register({
      name: 'calc',
      description: '计算器',
      handler: async (args) => (args as { x: number }).x + 1,
    })
    const result = await reg.executeCall({ id: 'c1', name: 'calc', args: { x: 41 } })
    expect(result.raw).toBe(42)
    expect(result.formatted).toBe('42')
  })

  it('工具不存在 → 抛错', async () => {
    const reg = new ToolRegistry()
    await expect(reg.executeCall({ id: 'c1', name: 'nope', args: {} })).rejects.toThrow(/not found/)
  })

  it('schema 验证失败 → 抛错', async () => {
    const reg = new ToolRegistry()
    reg.register({
      name: 'readFile',
      description: '读文件',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      handler: async () => 'content',
    })
    // 缺 path
    await expect(reg.executeCall({ id: 'c1', name: 'readFile', args: {} })).rejects.toThrow(/missing required property/)
    // path 类型错
    await expect(reg.executeCall({ id: 'c1', name: 'readFile', args: { path: 123 } })).rejects.toThrow(/expected string/)
  })

  it('schema 验证通过 → 正常执行', async () => {
    const reg = new ToolRegistry()
    reg.register({
      name: 'readFile',
      description: '读文件',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args) => `content of ${(args as { path: string }).path}`,
    })
    const result = await reg.executeCall({ id: 'c1', name: 'readFile', args: { path: '/etc/host' } })
    expect(result.formatted).toBe('content of /etc/host')
  })

  it('权限不足 → 抛错', async () => {
    const reg = new ToolRegistry()
    reg.grant([]) // 白名单模式，没授任何权限
    reg.register({
      name: 'dangerous',
      description: '危险工具',
      permissions: ['admin'],
      handler: async () => 'ok',
    })
    await expect(reg.executeCall({ id: 'c1', name: 'dangerous', args: {} })).rejects.toThrow(/not all are granted/)
  })

  it('结果格式化：object → JSON', async () => {
    const reg = new ToolRegistry()
    reg.register({
      name: 'list',
      description: '列表',
      handler: async () => ({ items: [1, 2, 3], total: 3 }),
    })
    const result = await reg.executeCall({ id: 'c1', name: 'list', args: {} })
    expect(result.formatted).toBe('{\n  "items": [\n    1,\n    2,\n    3\n  ],\n  "total": 3\n}')
  })

  it('specs() 含 parameters', () => {
    const reg = new ToolRegistry()
    reg.register({
      name: 'readFile',
      description: '读文件',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      handler: async () => '',
    })
    const specs = reg.specs()
    expect(specs[0].parameters).toBeDefined()
    expect(specs[0].parameters!.type).toBe('object')
  })
})