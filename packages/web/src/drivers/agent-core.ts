/**
 * agent-core 直驱 driver：agent-core stdio 协议方言 → 通用 RuntimeDriver。
 *
 * 与 pi 的差异（正是"视图零方言"的检验点）：
 * - 事件外壳 {type:"event", event:"text_delta", text}，非 pi 的 message_update 包裹；
 * - 工具事件 tool_call_start/end；错误经独立 error 事件 + turn_end{stopReason:error}；
 * - 凭据是协议命令 set_provider（运行时生效，无需重启）+ 项目 .agent-core/config.json 持久化；
 * - 审批经 AGENT_CORE_APPROVAL_MODE=auto 全自动放行（无反向请求）；
 * - 启动无 CLI 参数，配置走环境变量；会话句柄 = sessionPath，续接经 switch_session。
 */

import {
  api,
  bridgeCall,
  bridgeEnsure,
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

/** agent-core 协议命令表（源自 protocol/types.ts commandSchema；ready 事件亦自报告） */
export const AGENT_CORE_NATIVE_COMMANDS: NativeCommand[] = [
  { name: 'prompt', hint: 'message=<文本>' },
  { name: 'follow_up', hint: 'message=<文本>' },
  { name: 'abort', hint: '' },
  { name: 'compact', hint: 'customInstructions=<可选>' },
  { name: 'set_auto_compaction', hint: 'enabled=true|false' },
  { name: 'set_auto_retry', hint: 'enabled=true|false' },
  { name: 'abort_retry', hint: '' },
  { name: 'get_state', hint: '' },
  { name: 'set_model', hint: 'model=<id>' },
  { name: 'get_available_models', hint: '' },
  { name: 'set_provider', hint: 'protocol=<> baseURL=<> apiKey=<> model=<>' },
  { name: 'new_session', hint: '' },
  { name: 'switch_session', hint: 'path=<路径>' },
  { name: 'list_sessions', hint: '' },
  { name: 'rollback', hint: 'entryId=<节点 id|null>' },
  { name: 'get_entries', hint: '' },
  { name: 'get_messages', hint: '' },
  { name: 'get_tree', hint: '' },
  { name: 'get_session_stats', hint: '' },
  { name: 'get_skills', hint: '' },
]

const configDir = (session: ConsoleSession) => `${workspaceDir(session)}/.agent-core`
const sessionsDirEnv = (session: ConsoleSession) => `$ROOT/${workspaceDir(session)}/.ac-sessions`

// ── 历史翻译：agent-core get_messages（AI SDK ModelMessage）→ 通用聊天消息 ──

interface ModelMessagePart {
  type?: string
  text?: string
  toolCallId?: string
  toolName?: string
  input?: unknown
  output?: unknown
}

function partsFromContent(content: unknown, tools: Map<string, ChatPart>): ChatPart[] {
  if (typeof content === 'string') return content ? [{ kind: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const parts: ChatPart[] = []
  for (const raw of content as ModelMessagePart[]) {
    if (raw.type === 'text' && raw.text) parts.push({ kind: 'text', text: raw.text })
    else if (raw.type === 'reasoning' && raw.text) parts.push({ kind: 'reasoning', text: raw.text })
    else if (raw.type === 'tool-call') {
      const part: ChatPart = { kind: 'tool', toolName: String(raw.toolName ?? ''), toolInput: raw.input }
      tools.set(String(raw.toolCallId ?? ''), part)
      parts.push(part)
    }
  }
  return parts
}

export function messagesToChat(items: Array<{ message: { role: string; content: unknown } }>): ChatMessage[] {
  const out: ChatMessage[] = []
  const tools = new Map<string, ChatPart>()
  let idx = 0
  for (const { message } of items) {
    idx++
    if (message.role === 'user') {
      const parts = partsFromContent(message.content, tools).filter((p) => p.kind === 'text')
      if (parts.length) out.push({ id: `h-${idx}`, role: 'user', parts })
    } else if (message.role === 'assistant') {
      const parts = partsFromContent(message.content, tools)
      if (parts.length) out.push({ id: `h-${idx}`, role: 'assistant', parts })
    } else if (message.role === 'tool') {
      // tool 角色消息携带 tool-result，回填到对应 tool part
      const content = Array.isArray(message.content) ? (message.content as ModelMessagePart[]) : []
      for (const raw of content) {
        if (raw.type === 'tool-result') {
          const target = tools.get(String(raw.toolCallId ?? ''))
          if (target) target.toolOutput = typeof raw.output === 'string' ? raw.output : JSON.stringify(raw.output ?? '')
        }
      }
    }
  }
  return out
}

// ── 实时事件翻译：agent-core 方言 → 通用 DriverEvent（纯函数，可单测）──

export function translateAgentCoreEvent(line: string): DriverEvent | null {
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (msg.type !== 'event') return null
  switch (String(msg.event ?? '')) {
    case 'turn_start':
      return { kind: 'turn_start' }
    case 'text_delta':
      return { kind: 'delta', channel: 'text', text: String(msg.text ?? '') }
    case 'reasoning_delta':
      return { kind: 'delta', channel: 'reasoning', text: String(msg.text ?? '') }
    case 'tool_call_start':
      return { kind: 'tool_start', callId: String(msg.toolCallId), name: String(msg.toolName), input: msg.input }
    case 'tool_call_end': {
      const output = typeof msg.output === 'string' ? msg.output : JSON.stringify(msg.output ?? '')
      return { kind: 'tool_end', callId: String(msg.toolCallId), name: String(msg.toolName), output, isError: msg.status === 'error' }
    }
    case 'turn_end':
      return { kind: 'turn_end' }
    case 'error':
      return { kind: 'error', message: String(msg.message ?? '未知错误') }
    case 'retry_scheduled':
      return { kind: 'retry', attempt: Number(msg.attempt ?? 0), maxAttempts: Number(msg.maxAttempts ?? 0), message: String(msg.reason ?? '') }
    default:
      return null
  }
}

export const agentCoreDriver: RuntimeDriver = {
  nativeCommands: AGENT_CORE_NATIVE_COMMANDS,

  async hasCreds(session) {
    try {
      const payload = (await (await api(`/api/runtime/files?path=${encodeURIComponent(configDir(session))}`)).json()) as {
        items?: Array<{ name: string }>
      }
      return payload.items?.some((i) => i.name === 'config.json') ?? false
    } catch {
      return false
    }
  },

  async ensureProc(session, _options) {
    // agent-core 无 CLI 参数；配置走环境变量。凭据经 cwd 下的 .agent-core/config.json 自动读取。
    await bridgeEnsure(session, {
      args: [],
      env: {
        AGENT_CORE_SESSIONS_DIR: sessionsDirEnv(session),
        AGENT_CORE_APPROVAL_MODE: 'auto', // 默认通过：全自动放行，无反向审批请求
      },
    })
    // 续接已有会话：agent-core 启动会新建会话，需显式切回句柄
    if (session.handle) await bridgeCall(session, { type: 'switch_session', path: session.handle }).catch(() => {})
  },

  async syncHandle(session) {
    const parsed = JSON.parse(await bridgeCall(session, { type: 'get_state' })) as { data?: { sessionPath?: string | null } }
    const handle = parsed.data?.sessionPath ?? null
    if (handle && handle !== session.handle) await patchConsoleSession(session.id, { handle })
    return handle
  },

  async loadHistory(session) {
    const parsed = JSON.parse(await bridgeCall(session, { type: 'get_messages' })) as {
      data?: { messages?: Array<{ message: { role: string; content: unknown } }> }
    }
    return messagesToChat(parsed.data?.messages ?? [])
  },

  openEvents(session, afterSeq, onEvent, onError) {
    return subscribeBridge(session, afterSeq, translateAgentCoreEvent, onEvent, onError)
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
    const raw = await readVolumeFile(`${configDir(session)}/config.json`)
    if (!raw) return null
    try {
      const cfg = JSON.parse(raw) as { protocol?: string; compat?: { baseURL?: string; apiKey?: string }; model?: string }
      return {
        protocol: cfg.protocol === 'anthropic' ? 'anthropic' : 'openai',
        baseURL: cfg.compat?.baseURL ?? '',
        model: cfg.model ?? '',
        apiKeyMasked: maskApiKey(cfg.compat?.apiKey),
      }
    } catch {
      return null
    }
  },

  async listModels(session): Promise<ModelInfo[]> {
    const raw = await bridgeCall(session, { type: 'get_available_models' })
    const parsed = parseEnvelope(raw)
    if (!parsed.ok) throw new Error(parsed.error ?? 'get_available_models 失败')
    const models = (JSON.parse(raw).data?.models ?? []) as Array<{ id: string; name?: string }>
    return models.map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}) }))
  },

  async setProvider(session, input) {
    // apiKey 留空则保留已有（读旧 config.json）
    let apiKey = input.apiKey
    if (!apiKey) {
      const existing = await readVolumeFile(`${configDir(session)}/config.json`)
      apiKey = existing ? ((JSON.parse(existing) as { compat?: { apiKey?: string } }).compat?.apiKey ?? '') : ''
    }
    const protocol = input.protocol === 'anthropic' ? 'anthropic' : 'openai-compatible'
    // 持久化：写项目 .agent-core/config.json（下次启动自动读取）
    await writeVolumeFile(configDir(session), 'config.json', JSON.stringify({ protocol, compat: { baseURL: input.baseURL, apiKey }, model: input.model }))
    // 立即生效：set_provider 协议命令（运行时切换，无需重启）
    return bridgeCall(session, { type: 'set_provider', protocol, baseURL: input.baseURL, apiKey, model: input.model })
  },
}
