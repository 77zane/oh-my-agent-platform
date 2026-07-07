/**
 * agent-core driver 事件翻译单测（含失败路径）。
 * 关键：与 pi 事件方言不同（{type:"event",event:...} 外壳），但归一到同一组 DriverEvent。
 * 运行：npx tsx packages/web/src/drivers/agent-core.translate.test.ts
 */

import assert from 'node:assert/strict'
import { messagesToChat, translateAgentCoreEvent } from './agent-core.js'

let n = 0
const t = (name: string, fn: () => void) => {
  fn()
  n++
  console.log('ok', name)
}
const ev = (o: unknown) => translateAgentCoreEvent(JSON.stringify(o))

t('turn_start → turn_start', () => {
  assert.deepEqual(ev({ type: 'event', event: 'turn_start' }), { kind: 'turn_start' })
})

t('text_delta → delta/text', () => {
  assert.deepEqual(ev({ type: 'event', event: 'text_delta', text: 'hi' }), { kind: 'delta', channel: 'text', text: 'hi' })
})

t('reasoning_delta → delta/reasoning', () => {
  assert.deepEqual(ev({ type: 'event', event: 'reasoning_delta', text: 'mm' }), { kind: 'delta', channel: 'reasoning', text: 'mm' })
})

t('tool_call_start → tool_start', () => {
  assert.deepEqual(ev({ type: 'event', event: 'tool_call_start', toolCallId: 'c1', toolName: 'bash', input: { cmd: 'ls' } }), {
    kind: 'tool_start',
    callId: 'c1',
    name: 'bash',
    input: { cmd: 'ls' },
  })
})

t('tool_call_end error status → tool_end isError', () => {
  assert.deepEqual(ev({ type: 'event', event: 'tool_call_end', toolCallId: 'c1', toolName: 'bash', status: 'error', output: 'boom' }), {
    kind: 'tool_end',
    callId: 'c1',
    name: 'bash',
    output: 'boom',
    isError: true,
  })
})

t('turn_end → turn_end', () => {
  assert.deepEqual(ev({ type: 'event', event: 'turn_end', stopReason: 'completed', usage: null }), { kind: 'turn_end' })
})

// 失败路径：agent-core 用独立 error 事件（不同于 pi 的 stopReason:error 藏在 message 里）
t('error event → error', () => {
  assert.deepEqual(ev({ type: 'event', event: 'error', scope: 'turn', message: 'No provider configured' }), {
    kind: 'error',
    message: 'No provider configured',
  })
})

t('retry_scheduled → retry', () => {
  assert.deepEqual(ev({ type: 'event', event: 'retry_scheduled', attempt: 1, maxAttempts: 3, delayMs: 500, reason: 'rate limited' }), {
    kind: 'retry',
    attempt: 1,
    maxAttempts: 3,
    message: 'rate limited',
  })
})

t('response envelope (not event) → null', () => {
  assert.equal(ev({ type: 'response', command: 'get_state', success: true }), null)
})

t('ready event → null', () => {
  assert.equal(ev({ type: 'event', event: 'ready', version: '1', commands: [] }), null)
})

t('malformed → null', () => {
  assert.equal(translateAgentCoreEvent('nope'), null)
})

// 历史翻译：AI SDK ModelMessage → 通用聊天消息（含 tool-call/result 配对）
t('messagesToChat: user + assistant text', () => {
  const out = messagesToChat([
    { message: { role: 'user', content: '你好' } },
    { message: { role: 'assistant', content: [{ type: 'text', text: '你好！' }] } },
  ])
  assert.equal(out.length, 2)
  assert.deepEqual(out[0], { id: 'h-1', role: 'user', parts: [{ kind: 'text', text: '你好' }] })
  assert.deepEqual(out[1]!.parts, [{ kind: 'text', text: '你好！' }])
})

t('messagesToChat: tool-call + tool-result pairing', () => {
  const out = messagesToChat([
    { message: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'bash', input: { cmd: 'ls' } }] } },
    { message: { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', output: 'file.txt' }] } },
  ])
  const toolPart = out[0]!.parts[0]
  assert.equal(toolPart!.kind, 'tool')
  assert.equal(toolPart!.toolName, 'bash')
  assert.equal(toolPart!.toolOutput, 'file.txt')
})

console.log(`\n${n} passed`)
