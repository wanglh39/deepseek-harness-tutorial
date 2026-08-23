// ============================================================================
// sse-parser.ts —— Server-Sent Events 流解析器
// ============================================================================
// DeepSeek/OpenAI API 的流式响应是 SSE 格式：
//   data: {"choices":[{"delta":{"content":"hel"}}]}\n\n
//   data: {"choices":[{"delta":{"content":"lo"}}]}\n\n
//   data: [DONE]\n\n
//
// 本解析器把 ReadableStream<Uint8Array> 转成 AsyncIterable<unknown>，
// 逐个产出 JSON 对象。[DONE] 时迭代结束。
//
// 【Python 类比】
//   async for chunk in response.aiter_lines():
//       if chunk.startswith('data: '):
//           data = chunk[6:]
//           if data == '[DONE]': break
//           yield json.loads(data)
// ============================================================================

/**
 * 解析 SSE 流，逐个产出 JSON 数据对象。
 *
 * @param stream fetch response.body（ReadableStream<Uint8Array>）
 * @yields JSON 对象（每个 `data:` 行 parse 后的内容）
 *
 * @example
 * const resp = await fetch(url, { ... })
 * for await (const chunk of parseSSE(resp.body!)) {
 *   console.log(chunk)  // { choices: [{ delta: { content: '...' } }] }
 * }
 */
export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      // SSE 事件以空行（\n\n）分隔
      let separatorIdx: number
      while ((separatorIdx = buffer.indexOf('\n\n')) >= 0) {
        const eventBlock = buffer.slice(0, separatorIdx)
        buffer = buffer.slice(separatorIdx + 2)

        // 一个事件块可能有多行，取 data: 行
        for (const line of eventBlock.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue

          const data = trimmed.slice(5).trim() // 去掉 "data:" 前缀
          if (data === '[DONE]') return // 流结束
          if (data === '') continue

          try {
            yield JSON.parse(data)
          } catch {
            // JSON 解析失败：跳过这个 chunk（不中断流）
            // 真实场景：可能是部分 JSON 分片，但 SSE 每个事件应是完整 JSON
          }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * 把一个 JSON 对象数组编码成 SSE 字符串（用于测试 mock）。
 *
 * @example
 * const sseText = encodeSSE([
 *   { choices: [{ delta: { content: 'hi' } }] },
 *   { choices: [{ delta: { content: '!' } }] },
 * ])
 * // "data: {...}\n\ndata: {...}\n\ndata: [DONE]\n\n"
 */
export function encodeSSE(chunks: readonly unknown[]): string {
  let result = ''
  for (const chunk of chunks) {
    result += `data: ${JSON.stringify(chunk)}\n\n`
  }
  result += 'data: [DONE]\n\n'
  return result
}