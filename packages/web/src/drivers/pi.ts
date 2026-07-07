/**
 * pi 直驱 driver：pi RPC 方言 → 通用 RuntimeDriver。
 *
 * pi 特点：事件 message_update 包 assistantMessageEvent；凭据经 models.json + 重启注入；
 * 无协议命令自报告（原生指令表手抄）；会话句柄 = sessionFile。
 */

import {
  api,
  bridgeCall,
  bridgeEnsure,
  dropProc,
  jsonInit,
  maskApiKey,
  parseEnvelope,
  patchConsoleSession,
  readVolumeFile,
  subscribeBridge,
  workspaceDir,
  writeVolumeFile,
  type ChatMessage,
  type ChatPart,
  type ConsoleSession,
  type DriverEvent,
  type ModelInfo,
  type NativeCommand,
  type ProviderConfig,
  type RuntimeDriver,
} from './shared.js'

/** pi RPC 协议命令表（手抄自 pi rpc-types.ts；pi 无协议命令自报告，升级需对表） */
export const PI_NATIVE_COMMANDS: NativeCommand[] = [
  { name: 'prompt', hint: 'message=<文本>' },
  { name: 'steer', hint: 'message=<文本>' },
  { name: 'follow_up', hint: 'message=<文本>' },
  { name: 'abort', hint: '' },
  { name: 'new_session', hint: '' },
  { name: 'get_state', hint: '' },
  { name: 'set_model', hint: 'provider=<名> modelId=<id>' },
  { name: 'cycle_model', hint: '' },
  { name: 'get_available_models', hint: '' },
  { name: 'set_thinking_level', hint: 'level=off|low|medium|high' },
  { name: 'cycle_thinking_level', hint: '' },
  { name: 'set_steering_mode', hint: 'mode=all|one-at-a-time' },
  { name: 'set_follow_up_mode', hint: 'mode=all|one-at-a-time' },
  { name: 'compact', hint: 'customInstructions=<可选>' },
  { name: 'set_auto_compaction', hint: 'enabled=true|false' },
  { name: 'set_auto_retry', hint: 'enabled=true|false' },
  { name: 'abort_retry', hint: '' },
  { name: 'bash', hint: 'command=<shell 命令>' },
  { name: 'abort_bash', hint: '' },
  { name: 'get_session_stats', hint: '' },
  { name: 'export_html', hint: 'outputPath=<可选>' },
  { name: 'switch_session', hint: 'sessionPath=<路径>' },
  { name: 'fork', hint: 'entryId=<节点 id>' },
  { name: 'clone', hint: '' },
  { name: 'get_fork_messages', hint: '' },
  { name: 'get_entries', hint: 'since=<可选>' },
  { name: 'get_tree', hint: '' },
  { name: 'get_last_assistant_text', hint: '' },
  { name: 'set_session_name', hint: 'name=<名称>' },
  { name: 'get_messages', hint: '' },
  { name: 'get_commands', hint: '' },
]

const agentDir = (session: ConsoleSession) => `${workspaceDir(session)}/.pi`

// ── 历史翻译：pi get_entries → 通用聊天消息 ──

function contentText(content: unknown, kinds: string[]): string {
  if (typeof content === 'string') return kinds.includes('text') ? content : ''
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => kinds.includes(String((part as { type?: string }).type)))
    .map((part) => String((part as { text?: string; thinking?: string }).text ?? (part as { thinking?: string }).thinking ?? ''))
    .join('')
}

export function entriesToMessages(entries: Array<Record<string, unknown>>): ChatMessage[] {
  const messages: ChatMessage[] = []
  const toolByCall = new Map<string, ChatPart>()
  for (const entry of entries) {
    if (entry.type !== 'message' || !entry.message) continue
    const message = entry.message as { role: string; content: unknown }
    const eid = String(entry.id)
    if (message.role === 'user') {
      const text = contentText(message.content, ['text'])
      if (text) messages.push({ id: `h-${eid}`, role: 'user', parts: [{ kind: 'text', text }] })
    } else if (message.role === 'assistant') {
      const parts: ChatPart[] = []
      const content = Array.isArray(message.content) ? message.content : []
      for (const raw of content) {
        const part = raw as { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }
        if (part.type === 'text' && part.text) parts.push({ kind: 'text', text: part.text })
        else if (part.type === 'thinking' && part.thinking) parts.push({ kind: 'reasoning', text: part.thinking })
        else if (part.type === 'toolCall') {
          const toolPart: ChatPart = { kind: 'tool', toolName: String(part.name ?? ''), toolInput: part.arguments }
          toolByCall.set(String(part.id ?? ''), toolPart)
          parts.push(toolPart)
        }
      }
      if (parts.length) messages.push({ id: `h-${eid}`, role: 'assistant', parts })
    } else if (message.role === 'toolResult') {
      const target = toolByCall.get(String((message as { toolCallId?: string }).toolCallId ?? ''))
      if (target) {
        target.toolOutput = contentText(message.content, ['text']) || JSON.stringify(message.content)
        target.toolError = (message as { isError?: boolean }).isError === true
      }
    }
  }
  return messages
}

// ── 实时事件翻译：pi 方言 → 通用 DriverEvent（纯函数，可单测）──

export function translatePiEvent(line: string): DriverEvent | null {
  let event: Record<string, unknown>
  try {
    event = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  switch (String(event.type ?? '')) {
    case 'agent_start':
      return { kind: 'turn_start' }
    case 'message_update': {
      const inner = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined
      if (inner?.type === 'text_delta') return { kind: 'delta', channel: 'text', text: String(inner.delta ?? '') }
      if (inner?.type === 'thinking_delta') return { kind: 'delta', channel: 'reasoning', text: String(inner.delta ?? '') }
      return null
    }
    case 'tool_execution_start':
      return { kind: 'tool_start', callId: String(event.toolCallId), name: String(event.toolName), input: event.args }
    case 'tool_execution_end': {
      const result = event.result as { output?: unknown; content?: unknown } | string | undefined
      const output =
        typeof result === 'string' ? result : typeof result?.output === 'string' ? result.output : JSON.stringify(result?.content ?? result ?? '')
      return { kind: 'tool_end', callId: String(event.toolCallId), name: String(event.toolName), output, isError: event.isError === true }
    }
    case 'message_end':
    case 'agent_end': {
      const list = (event.messages as Array<{ stopReason?: string; errorMessage?: string }>) ?? []
      const single = event.message as { stopReason?: string; errorMessage?: string } | undefined
      const failed = [...(single ? [single] : []), ...list].find((m) => m.stopReason === 'error')
      return failed ? { kind: 'error', message: failed.errorMessage ?? '未知错误' } : { kind: 'turn_end' }
    }
    case 'auto_retry_start':
      return { kind: 'retry', attempt: Number(event.attempt ?? 0), maxAttempts: Number(event.maxAttempts ?? 0), message: String(event.errorMessage ?? '') }
    default:
      return null
  }
}

export const piDriver: RuntimeDriver = {
  nativeCommands: PI_NATIVE_COMMANDS,

  async hasCreds(session) {
    try {
      const payload = (await (await api(`/api/runtime/files?path=${encodeURIComponent(agentDir(session))}`)).json()) as {
        items?: Array<{ name: string }>
      }
      return payload.items?.some((i) => i.name === 'models.json') ?? false
    } catch {
      return false
    }
  },

  async ensureProc(session, options) {
    await bridgeEnsure(session, {
      args: [
        '--mode', 'rpc',
        '--session-dir', `$ROOT/${workspaceDir(session)}/.pi-sessions`,
        ...(session.handle ? ['--session', session.handle] : []),
      ],
      ...(options.withCreds ? { env: { PI_CODING_AGENT_DIR: `$ROOT/${agentDir(session)}` } } : {}),
    })
  },

  async syncHandle(session) {
    const parsed = JSON.parse(await bridgeCall(session, { type: 'get_state' })) as { data?: { sessionFile?: string | null } }
    const handle = parsed.data?.sessionFile ?? null
    if (handle && handle !== session.handle) await patchConsoleSession(session.id, { handle })
    return handle
  },

  async loadHistory(session) {
    const parsed = JSON.parse(await bridgeCall(session, { type: 'get_entries' })) as { data?: { entries?: Array<Record<string, unknown>> } }
    return entriesToMessages(parsed.data?.entries ?? [])
  },

  openEvents(session, afterSeq, onEvent, onError) {
    return subscribeBridge(session, afterSeq, translatePiEvent, onEvent, onError)
  },

  async sendPrompt(session, payload) {
    const parsed = parseEnvelope(await bridgeCall(session, payload))
    if (!parsed.ok) throw new Error(parsed.error ?? '模型未就绪')
  },

  async runNative(session, payload) {
    const raw = await bridgeCall(session, payload)
    return { raw, ...parseEnvelope(raw) }
  },

  async abort(session) {
    await bridgeCall(session, { type: 'abort' })
  },

  async getConfig(session): Promise<ProviderConfig | null> {
    const raw = await readVolumeFile(`${agentDir(session)}/models.json`)
    if (!raw) return null
    try {
      const custom = (JSON.parse(raw) as { providers?: Record<string, PiProvider> }).providers?.custom
      if (!custom) return null
      return {
        protocol: custom.api === 'anthropic-messages' ? 'anthropic' : 'openai',
        baseURL: custom.baseUrl ?? '',
        model: custom.models?.[0]?.id ?? '',
        apiKeyMasked: maskApiKey(custom.apiKey),
      }
    } catch {
      return null
    }
  },

  async listModels(session): Promise<ModelInfo[]> {
    const raw = await bridgeCall(session, { type: 'get_available_models' })
    const parsed = parseEnvelope(raw)
    if (!parsed.ok) throw new Error(parsed.error ?? 'get_available_models 失败')
    const models = (JSON.parse(raw).data?.models ?? []) as Array<{ provider: string; id: string; name?: string }>
    return models.map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}) }))
  },

  async setProvider(session, input) {
    // apiKey 留空则保留已有（读旧 models.json）
    let apiKey = input.apiKey
    if (!apiKey) {
      const existing = await readVolumeFile(`${agentDir(session)}/models.json`)
      apiKey = existing ? ((JSON.parse(existing) as { providers?: { custom?: { apiKey?: string } } }).providers?.custom?.apiKey ?? '') : ''
    }
    const modelsJson = JSON.stringify({
      providers: {
        custom: {
          baseUrl: input.baseURL,
          apiKey,
          api: input.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
          models: [{ id: input.model }],
        },
      },
    })
    await writeVolumeFile(agentDir(session), 'models.json', modelsJson)
    // pi 的凭据只在启动参数层生效：写文件后重启进程带 PI_CODING_AGENT_DIR
    await dropProc(session)
    await this.ensureProc(session, { withCreds: true })
    return bridgeCall(session, { type: 'set_model', provider: 'custom', modelId: input.model })
  },
}

interface PiProvider {
  baseUrl?: string
  apiKey?: string
  api?: string
  models?: Array<{ id: string }>
}
