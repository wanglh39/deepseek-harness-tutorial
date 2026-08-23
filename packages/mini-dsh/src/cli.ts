#!/usr/bin/env node
// ============================================================================
// cli.ts —— mini-dsh 命令行入口
// ============================================================================
// 用法：
//   npx mini-dsh                           # 用 DEEPSEEK_API_KEY 环境变量
//   npx mini-dsh --mock                    # 用 mock LLM（不调真实 API）
//   npx mini-dsh --model deepseek-reasoner # 指定模型
//   npx mini-dsh --max-steps 10            # 限制最大 step 数
//
// 交互命令：
//   /exit    退出
//   /log     打印 session log
//   /tools   列出已注册工具
// ============================================================================

import { createMiniDsh } from './core/mini-dsh'
import { createMockLlm } from './seams/llm-seam'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const useMock = args.includes('--mock')
  const modelIdx = args.indexOf('--model')
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'deepseek-chat'
  const maxStepsIdx = args.indexOf('--max-steps')
  const maxSteps = maxStepsIdx >= 0 ? parseInt(args[maxStepsIdx + 1], 10) : 20

  const apiKey = process.env.DEEPSEEK_API_KEY

  console.log('mini-dsh — mini DeepSeek Harness')
  console.log('---')

  if (useMock) {
    console.log('LLM: mock')
  } else if (apiKey) {
    console.log(`LLM: DeepSeek (${model})`)
  } else {
    console.log('LLM: mock (no DEEPSEEK_API_KEY set, --mock to suppress this)')
  }
  console.log(`maxSteps: ${maxSteps}`)
  console.log('---')
  console.log('输入消息开始对话，/exit 退出，/log 查看日志，/tools 查看工具')

  const dsh = await createMiniDsh({
    apiKey: useMock ? undefined : apiKey,
    model,
    maxSteps,
    llm: useMock
      ? createMockLlm([
          { content: '我是 mock 助手。设置 DEEPSEEK_API_KEY 环境变量以使用真实 API。' },
        ])
      : undefined,
  })

  // 动态 import readline（ESM）
  const readline = await import('node:readline/promises')
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  while (true) {
    const input = await rl.question('\n你> ').catch(() => null)
    if (input === null) break // EOF

    const trimmed = input.trim()
    if (trimmed === '') continue
    if (trimmed === '/exit') break
    if (trimmed === '/log') {
      for (const e of dsh.log.events) {
        console.log(`  [${e.id}] ${e.type} ${JSON.stringify(e.data)}`)
      }
      continue
    }
    if (trimmed === '/tools') {
      for (const spec of dsh.registry.specs()) {
        console.log(`  ${spec.name}: ${spec.description}`)
      }
      continue
    }

    try {
      const reply = await dsh.turn(trimmed)
      console.log(`\n助手> ${reply}`)
    } catch (err) {
      console.log(`\n[错误] ${(err as Error).message}`)
    }
  }

  rl.close()
  console.log('再见！')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})