/**
 * driver 事件翻译单测（纯函数，含失败路径——正是之前静默 bug 漏测的地方）。
 * 运行：npx tsx packages/web/src/drivers/pi.translate.test.ts
 */

import assert from 'node:assert/strict'
import { translatePiEvent } from './pi.js'

let n = 0
const t = (name: string, fn: () => void) => {
  fn()
  n++
  console.log('ok', name)
}

t('agent_start → turn_start', () => {
  assert.deepEqual(translatePiEvent(JSON.stringify({ type: 'agent_start' })), { kind: 'turn_start' })
})

t('text_delta → delta/text', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }))
  assert.deepEqual(e, { kind: 'delta', channel: 'text', text: 'hi' })
})

t('thinking_delta → delta/reasoning', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'mm' } }))
  assert.deepEqual(e, { kind: 'delta', channel: 'reasoning', text: 'mm' })
})

t('tool_execution_start → tool_start', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { cmd: 'ls' } }))
  assert.deepEqual(e, { kind: 'tool_start', callId: 'c1', name: 'bash', input: { cmd: 'ls' } })
})

t('tool_execution_end → tool_end (string result)', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: 'out', isError: false }))
  assert.deepEqual(e, { kind: 'tool_end', callId: 'c1', name: 'bash', output: 'out', isError: false })
})

t('agent_end clean → turn_end', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'agent_end', messages: [{ stopReason: 'stop' }] }))
  assert.deepEqual(e, { kind: 'turn_end' })
})

// 失败路径：这些正是之前视图静默丢弃、导致"发消息没反应"的事件
t('agent_end with stopReason=error (messages[]) → error', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'agent_end', messages: [{ stopReason: 'error', errorMessage: 'No model selected' }] }))
  assert.deepEqual(e, { kind: 'error', message: 'No model selected' })
})

t('message_end with stopReason=error (message) → error', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'message_end', message: { stopReason: 'error', errorMessage: 'bad key' } }))
  assert.deepEqual(e, { kind: 'error', message: 'bad key' })
})

t('auto_retry_start → retry', () => {
  const e = translatePiEvent(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, errorMessage: 'rate limited' }))
  assert.deepEqual(e, { kind: 'retry', attempt: 1, maxAttempts: 3, message: 'rate limited' })
})

t('unrelated event → null', () => {
  assert.equal(translatePiEvent(JSON.stringify({ type: 'queue_update' })), null)
})

t('malformed line → null (no throw)', () => {
  assert.equal(translatePiEvent('not json'), null)
})

console.log(`\n${n} passed`)
