// ============================================================================
// demo.ts —— 可运行 demo
// ============================================================================
// 串起 EventBus + AppContext + PluginRegistry，演示：
//   1. 注册两个插件（logger、counter），各自往 ctx 挂服务 + 监听事件
//   2. emit 事件，看插件响应
//   3. 卸载 logger，看"可逆 effect"——它的服务和事件监听都自动回滚
//   4. 再 emit，确认 logger 已无响应
//
// 运行：pnpm --filter @tutorial/ts-primer exec tsx src/demo.ts
// ============================================================================

import { EventBus } from './event-bus'
import { AppContext } from './context'
import { PluginRegistry } from './plugin-registry'
import type { Plugin } from './types'

// 定义事件映射（typed events）。
// 这就是 dsh "SessionEventMap" 的雏形：每个事件名绑定一个 payload 类型。
interface MyEvents {
  greeting: { message: string }
  count: { value: number }
}

async function main(): Promise<void> {
  console.log('=== Part 0 Demo: 事件总线 + 插件注册 ===\n')

  const bus = new EventBus<MyEvents>()
  const ctx = new AppContext()
  const registry = new PluginRegistry()

  // ---- logger 插件 ----
  // 贡献：往 ctx 注册 'logger' 服务 + 监听 'greeting' 事件
  // 卸载时：两者都回滚
  const loggerPlugin: Plugin = {
    name: 'logger',
    install(ctx) {
      const log = (msg: string): void => console.log(`  [logger] ${msg}`)
      const sub = bus.on('greeting', (p) => log(p.message))
      const svc = ctx.registerService('logger', log, 'logger')
      // 组合两个 Disposable 成一个：dispose 时两个都回滚
      return {
        dispose() {
          sub.dispose()
          svc.dispose()
        },
      }
    },
  }

  // ---- counter 插件 ----
  // 贡献：往 ctx 注册 'counter' 服务（带 get 方法）+ 监听 'count' 事件累加
  const counterPlugin: Plugin = {
    name: 'counter',
    install(ctx) {
      let total = 0
      const sub = bus.on('count', (p) => {
        total += p.value
        console.log(`  [counter] total = ${total}`)
      })
      const svc = ctx.registerService('counter', { get: () => total }, 'counter')
      return {
        dispose() {
          sub.dispose()
          svc.dispose()
        },
      }
    },
  }

  // ---- 安装 ----
  await registry.install(loggerPlugin, ctx)
  await registry.install(counterPlugin, ctx)

  // ---- 发事件 ----
  console.log('\n--- emit 事件 ---')
  await bus.emit('greeting', { message: 'hello, dsh!' })
  await bus.emit('count', { value: 10 })
  await bus.emit('count', { value: 5 })

  console.log(`\n已安装插件: ${registry.list().join(', ')}`)
  console.log(`ctx 有 logger? ${ctx.has('logger')}, 有 counter? ${ctx.has('counter')}`)

  // ---- 卸载 logger，看可逆 effect ----
  console.log('\n--- 卸载 logger（观察回滚）---')
  registry.uninstall('logger')
  console.log(`ctx 有 logger? ${ctx.has('logger')}`)
  console.log(`greeting 监听器数量: ${bus.listenerCount('greeting')}`)

  // logger 卸载后，greeting 事件不再有人响应
  console.log('\n--- 再 emit greeting（应无 [logger] 输出）---')
  await bus.emit('greeting', { message: '没人听了' })

  // ---- 清理 ----
  registry.disposeAll()
  console.log('\n=== Demo 结束 ===')
}

void main()