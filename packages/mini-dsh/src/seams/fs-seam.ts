// ============================================================================
// fs-seam.ts —— 文件系统 Seam 示例（完整展示三角色）
// ============================================================================
// 这个示例展示 dsh "one provider swap changes the whole product"：
//   - 定义 FileSystem 接口（Service Definition）
//   - 两个 provider：内存 FS / 只读 FS（Service Provider）
//   - 一个 readFile 工具插件（Consumer）
// 换 fs provider，readFile 工具自动跟着走，工具代码不用改。
// ============================================================================

import { defineSeam } from '../core/seam'
import { definePlugin } from '../core/plugin'
import { serviceKey } from '../core/context'
import type { Plugin } from '../core/plugin'

// ---- 角色 1：Service Definition ----

/**
 * 文件系统接口。所有 provider 必须实现它，所有 consumer 通过它调用。
 *
 * dsh 的 ctx.fs 就是这个 seam 的真实版，local 和 sandbox 两个 provider。
 */
export interface FileSystem {
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
  listDir(prefix: string): Promise<string[]>
}

/** 文件系统 seam 定义 */
export const FsSeam = defineSeam<FileSystem>('fs', '文件系统')

// ---- 角色 2：Service Provider ----

/**
 * Provider A：内存文件系统。
 *
 * 用于测试/沙箱场景。文件存在 Map 里，不碰真实磁盘。
 */
export function createMemoryFs(initial: Record<string, string> = {}): FileSystem {
  const files = new Map<string, string>(Object.entries(initial))
  return {
    async readFile(path: string): Promise<string> {
      const c = files.get(path)
      if (c === undefined) throw new Error(`File not found: ${path}`)
      return c
    },
    async writeFile(path: string, content: string): Promise<void> {
      files.set(path, content)
    },
    async listDir(prefix: string): Promise<string[]> {
      return [...files.keys()].filter((k) => k.startsWith(prefix))
    },
  }
}

/**
 * Provider B：只读文件系统。
 *
 * 从快照创建，writeFile 直接抛错。用于"只允许读不允许写"的安全场景。
 *
 * 对比 Provider A：同一接口，不同行为。换 provider 就换行为，
 * consumer（readFile 工具）完全不用改。
 */
export function createReadOnlyFs(snapshot: Record<string, string>): FileSystem {
  return {
    async readFile(path: string): Promise<string> {
      const c = snapshot[path]
      if (c === undefined) throw new Error(`File not found: ${path}`)
      return c
    },
    async writeFile(): Promise<void> {
      throw new Error('Read-only filesystem: write not permitted')
    },
    async listDir(prefix: string): Promise<string[]> {
      return Object.keys(snapshot).filter((k) => k.startsWith(prefix))
    },
  }
}

/** 把一个 fs 实现挂到 ctx 的插件（Provider 插件） */
export function createFsPlugin(fs: FileSystem): Plugin {
  return definePlugin('seam:fs', (ctx) => {
    ctx.provideSeam(FsSeam, fs)
  })
}

// ---- 角色 3：Consumer ----

/** readFile 工具的服务 key */
export const ReadFileTool = serviceKey<(path: string) => Promise<string>>('tool:read-file')

/**
 * Consumer 插件：提供 readFile 工具，内部通过 fs seam 读文件。
 *
 * 关键：它只依赖 FileSystem 接口（useSeam(FsSeam)），不关心是内存还是只读。
 * 换 fs provider，这个插件的行为自动跟着变。
 */
export function createReadFileToolPlugin(): Plugin {
  return definePlugin('tool:read-file', (ctx) => {
    // 每次调用时从 ctx 取最新 fs（seam 可动态替换，consumer 总拿当前 provider）
    ctx.provide(ReadFileTool, (path: string) => ctx.useSeam(FsSeam).readFile(path))
  }, ['seam:fs']) // 依赖 fs seam 已有 provider
}