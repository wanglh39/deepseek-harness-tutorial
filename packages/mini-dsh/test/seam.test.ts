// ============================================================================
// seam.test.ts —— Capability Seam 测试（三角色 + 可替换 + 切换通知 + 可逆）
// ============================================================================

import { describe, it, expect, vi } from 'vitest'
import { PluginHost, definePlugin, defineSeam } from '../src/index'
import {
  FsSeam,
  createMemoryFs,
  createReadOnlyFs,
  createFsPlugin,
  createReadFileToolPlugin,
  ReadFileTool,
} from '../src/index'

// ---- Seam 基本三角色 ----

describe('Seam 三角色', () => {
  it('defineSeam → provideSeam → useSeam', async () => {
    const DbSeam = defineSeam<{ query: (sql: string) => string }>('db')
    const host = new PluginHost()

    await host.mount(
      definePlugin('db-provider', (ctx) => {
        ctx.provideSeam(DbSeam, { query: (sql) => `result of: ${sql}` })
      }),
    )

    const db = host.ctx.useSeam(DbSeam)
    expect(db.query('SELECT 1')).toBe('result of: SELECT 1')
  })

  it('useSeam 无 provider 时抛错', async () => {
    const FooSeam = defineSeam<unknown>('foo')
    const host = new PluginHost()
    await host.mount(
      definePlugin('consumer', (ctx) => {
        expect(() => ctx.useSeam(FooSeam)).toThrow(/no provider/)
      }),
    )
  })

  it('tryUseSeam 返回 undefined 而非抛错', async () => {
    const FooSeam = defineSeam<unknown>('foo')
    const host = new PluginHost()
    expect(host.ctx.tryUseSeam(FooSeam)).toBeUndefined()
  })
})

// ---- 可替换 ----

describe('Seam 可替换', () => {
  it('后 provideSeam 覆盖先 provideSeam', async () => {
    const NumSeam = defineSeam<number>('num')
    const host = new PluginHost()

    await host.mount(definePlugin('a', (ctx) => ctx.provideSeam(NumSeam, 1)))
    expect(host.ctx.useSeam(NumSeam)).toBe(1)

    await host.mount(definePlugin('b', (ctx) => ctx.provideSeam(NumSeam, 2)))
    expect(host.ctx.useSeam(NumSeam)).toBe(2)
  })

  it('unmount provider 后 seam 消失', async () => {
    const NumSeam = defineSeam<number>('num')
    const host = new PluginHost()

    await host.mount(definePlugin('a', (ctx) => ctx.provideSeam(NumSeam, 1)))
    host.unmount('a')
    expect(host.ctx.tryUseSeam(NumSeam)).toBeUndefined()
  })
})

// ---- 切换通知 ----

describe('Seam 切换通知', () => {
  it('onSeamChange 在 provider 变化时回调', async () => {
    const NumSeam = defineSeam<number>('num')
    const host = new PluginHost()
    const changes: { impl: number; prev: number | undefined }[] = []

    await host.mount(
      definePlugin('watcher', (ctx) => {
        ctx.onSeamChange(NumSeam, (impl, prev) => changes.push({ impl, prev }))
      }),
    )

    await host.mount(definePlugin('a', (ctx) => ctx.provideSeam(NumSeam, 1)))
    await host.mount(definePlugin('b', (ctx) => ctx.provideSeam(NumSeam, 2)))

    expect(changes).toEqual([
      { impl: 1, prev: undefined },
      { impl: 2, prev: 1 },
    ])
  })

  it('provider dispose 时通知变为 undefined', async () => {
    const NumSeam = defineSeam<number>('num')
    const host = new PluginHost()
    const changes: { impl: number | undefined; prev: number | undefined }[] = []

    await host.mount(
      definePlugin('watcher', (ctx) => {
        ctx.onSeamChange(NumSeam, (impl, prev) => changes.push({ impl, prev }))
      }),
    )
    await host.mount(definePlugin('a', (ctx) => ctx.provideSeam(NumSeam, 42)))

    host.unmount('a')
    expect(changes).toEqual([
      { impl: 42, prev: undefined },
      { impl: undefined, prev: 42 },
    ])
  })

  it('onSeamChange 可逆（unmount 后不再通知）', async () => {
    const NumSeam = defineSeam<number>('num')
    const host = new PluginHost()
    const fn = vi.fn()

    await host.mount(definePlugin('watcher', (ctx) => ctx.onSeamChange(NumSeam, fn)))
    await host.mount(definePlugin('a', (ctx) => ctx.provideSeam(NumSeam, 1)))
    expect(fn).toHaveBeenCalledTimes(1)

    host.unmount('watcher')
    await host.mount(definePlugin('b', (ctx) => ctx.provideSeam(NumSeam, 2)))
    expect(fn).toHaveBeenCalledTimes(1) // 没增加
  })
})

// ---- fs-seam 完整示例 ----

describe('fs-seam 示例：one provider swap changes everything', () => {
  it('内存 FS provider → readFile 工具能读', async () => {
    const host = new PluginHost()
    await host.boot([
      createFsPlugin(createMemoryFs({ '/etc/host': 'localhost' })),
      createReadFileToolPlugin(),
    ])

    const readFile = host.ctx.consume(ReadFileTool)
    expect(await readFile('/etc/host')).toBe('localhost')
  })

  it('换 FS provider → 连带卸载 consumer，重新安装后用新 provider', async () => {
    const host = new PluginHost()
    await host.boot([
      createFsPlugin(createMemoryFs({ '/data': 'writable' })),
      createReadFileToolPlugin(),
    ])

    const readFile = host.ctx.consume(ReadFileTool)
    expect(await readFile('/data')).toBe('writable')

    // 换 provider：unmount seam:fs 连带卸载 tool:read-file（反向依赖）
    host.unmount('seam:fs')
    expect(host.isMounted('tool:read-file')).toBe(false)

    // 重新安装新 provider + consumer
    await host.boot([
      createFsPlugin(createReadOnlyFs({ '/data': 'readonly-snapshot' })),
      createReadFileToolPlugin(),
    ])

    const readFile2 = host.ctx.consume(ReadFileTool)
    expect(await readFile2('/data')).toBe('readonly-snapshot')
  })

  it('只读 FS 的 writeFile 抛错', async () => {
    const host = new PluginHost()
    await host.boot([
      createFsPlugin(createReadOnlyFs({})),
    ])

    const fs = host.ctx.useSeam(FsSeam)
    await expect(fs.writeFile('/x', 'y')).rejects.toThrow(/Read-only/)
  })

  it('readFile 工具依赖 fs seam，未提供时 install 失败', async () => {
    const host = new PluginHost()
    await expect(
      host.mount(createReadFileToolPlugin()),
    ).rejects.toThrow(/seam:fs/)
  })
})