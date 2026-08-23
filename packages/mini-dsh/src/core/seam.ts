// ============================================================================
// seam.ts —— Capability Seam（可替换能力的三角色抽象）
// ============================================================================
// dsh 原文：
//   "A seam is a swappable capability with three roles:
//    a Service Definition declaring the interface,
//    a Service Provider implementing it,
//    and a Consumer using it."
//
//   "Seams are why one provider swap changes the whole product."
//
// 三角色：
//   1. Service Definition —— defineSeam<T>()，声明接口 T
//   2. Service Provider   —— ctx.provideSeam(seam, impl)，提供实现
//   3. Consumer           —— ctx.useSeam(seam)，取用实现
//
// 关键：consumer 只依赖接口 T，不依赖具体实现。换 provider → 行为全变，
// consumer 代码不用改。这就是"one provider swap changes the whole product"。
// ============================================================================

/**
 * Seam 定义（Service Definition 角色）。
 *
 * T 是接口类型——所有 provider 必须实现 T，所有 consumer 通过 T 调用。
 *
 * @example
 * interface FileSystem { readFile(p: string): Promise<string>; ... }
 * const FsSeam = defineSeam<FileSystem>('fs', '文件系统')
 */
export interface Seam<T> {
  readonly id: string
  readonly description?: string
}

/**
 * 定义一个 seam（Service Definition 角色）。
 *
 * 返回的 Seam<T> 是一个带类型的标识符，后续 provideSeam/useSeam 都用它。
 */
export function defineSeam<T>(id: string, description?: string): Seam<T> {
  return { id, description }
}

/**
 * Seam 切换监听器：当 provider 变化时回调。
 *
 * @param impl  新实现
 * @param prev  旧实现（首次提供时为 undefined）
 *
 * 用途：consumer 需要在 provider 切换时重新初始化、清缓存等。
 */
export type SeamChangeHandler<T> = (impl: T, prev: T | undefined) => void | Promise<void>