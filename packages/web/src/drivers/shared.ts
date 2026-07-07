/**
 * 直驱 driver 的共享层：通用类型 + RuntimeDriver 接口 + 平台注册表 CRUD + 输入解析。
 *
 * 架构核心：视图只依赖本文件的通用类型与 RuntimeDriver 接口，对具体 runtime 方言零知识。
 * 每个 runtime 一个 driver（drivers/pi.ts、drivers/agent-core.ts）实现同一接口；
 * 接入新 runtime = 新增一个 driver，视图零改动。
 */

// ── 通用会话内容（runtime 无关）──

export interface ChatPart {
  kind: 'text' | 'reasoning' | 'tool'
  text?: string
  toolName?: string
  toolInput?: unknown
  toolOutput?: string
  toolError?: boolean
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  parts: ChatPart[]
  live?: boolean
}

/** 归一后的实时事件（各 runtime 方言翻译到此）；视图只认这些 kind */
export type DriverEvent =
  | { kind: 'turn_start' }
  | { kind: 'delta'; channel: 'text' | 'reasoning'; text: string }
  | { kind: 'tool_start'; callId: string; name: string; input: unknown }
  | { kind: 'tool_end'; callId: string; name: string; output: string; isError: boolean }
  | { kind: 'turn_end' }
  | { kind: 'error'; message: string }
  | { kind: 'retry'; attempt: number; maxAttempts: number; message: string }

export interface NativeCommand {
  name: string
  /** 参数提示（key=value 语法），仅供补全展示 */
  hint: string
}

export interface ModelInfo {
  id: string
  name?: string
}

/** 模型/供应商配置（workspace 级；apiKey 脱敏回显） */
export interface ProviderConfig {
  protocol: 'openai' | 'anthropic'
  baseURL: string
  model: string
  /** 脱敏后的 apiKey（如 sk-***cdef）；未配置为 null */
  apiKeyMasked: string | null
}

export interface ProviderInput {
  protocol?: 'openai' | 'anthropic'
  baseURL: string
  /** 留空 = 保持已有 apiKey 不变 */
  apiKey?: string
  model: string
}

// ── 平台注册表实体（三层 Runtime→Workspace→Session）──

export interface ConsoleWorkspace {
  id: string
  name: string
  runtimeType: string
}

export interface ConsoleSession {
  id: string
  workspaceId: string
  name: string
  runtimeType: string
  handle: string | null
}

// ── RuntimeDriver 接口：会话相关的一切都在 driver 里翻译 ──

export interface RuntimeDriver {
  /** 该 runtime 的原生指令清单（供斜杠补全） */
  nativeCommands: NativeCommand[]
  /** 凭据是否已配置（持久于卷） */
  hasCreds(session: ConsoleSession): Promise<boolean>
  /** 拉起/复活 runtime 进程（幂等），有句柄则续接会话 */
  ensureProc(session: ConsoleSession, options: { withCreds: boolean }): Promise<void>
  /** 句柄同步：读 runtime 会话句柄并回填平台注册表 */
  syncHandle(session: ConsoleSession): Promise<string | null>
  /** 历史回放 → 通用聊天消息 */
  loadHistory(session: ConsoleSession): Promise<ChatMessage[]>
  /** 订阅事件流，交付归一 DriverEvent（seq 透出供重连游标）。返回关闭函数 */
  openEvents(session: ConsoleSession, afterSeq: number, onEvent: (seq: number, event: DriverEvent | null) => void, onError?: () => void): () => void
  /** 发对话（prompt）：失败抛错，回复经事件流拼接 */
  sendPrompt(session: ConsoleSession, payload: Record<string, unknown>): Promise<void>
  /** 执行原生指令：回包原样 + 成功/错误判定 */
  runNative(session: ConsoleSession, payload: Record<string, unknown>): Promise<{ raw: string; ok: boolean; error?: string }>
  /** 中断当前 turn */
  abort(session: ConsoleSession): Promise<void>
  /** 当前生效的模型/供应商配置（读 workspace 配置文件，apiKey 脱敏）；未配置返回 null */
  getConfig(session: ConsoleSession): Promise<ProviderConfig | null>
  /** 该会话当前 provider 下的可用模型（供下拉；失败时 UI 应允许手输） */
  listModels(session: ConsoleSession): Promise<ModelInfo[]>
  /** 注入模型凭据（workspace 级，持久于卷 + 立即生效；apiKey 留空则保留已有） */
  setProvider(session: ConsoleSession, input: ProviderInput): Promise<string>
}

// ── 传输与路径工具（driver 共用） ──

export const procKey = (session: ConsoleSession) => `console-${session.id}`
/** Workspace 目录：同 workspace 会话共享目录与凭据（Session 继承 Workspace） */
export const workspaceDir = (session: ConsoleSession) => `workspaces/${session.workspaceId}`

export async function api(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(path, { credentials: 'include', ...init })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`${init?.method ?? 'GET'} ${path} → ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`)
  }
  return response
}

export const jsonInit = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/** 原样 RPC：经桥转发一条 runtime 原生命令，回包原样返回（文本） */
export async function bridgeCall(session: ConsoleSession, payload: Record<string, unknown>): Promise<string> {
  const response = await api(`/api/runtime/bridge/proc/${procKey(session)}/call`, jsonInit(payload))
  return response.text()
}

export async function bridgeEnsure(session: ConsoleSession, body: { args?: string[]; env?: Record<string, string> }): Promise<void> {
  await api(
    `/api/runtime/bridge/proc/${procKey(session)}/ensure`,
    jsonInit({ runtimeType: session.runtimeType, cwd: workspaceDir(session), ...body }),
  )
}

export async function dropProc(session: ConsoleSession): Promise<void> {
  await api(`/api/runtime/bridge/proc/${procKey(session)}`, { method: 'DELETE' }).catch(() => {})
}

/** 读卷内文件文本（经 Files API）；不存在返回 null */
export async function readVolumeFile(relPath: string): Promise<string | null> {
  try {
    const response = await fetch(`/api/runtime/files/download?path=${encodeURIComponent(relPath)}`, { credentials: 'include' })
    if (!response.ok) return null
    return await response.text()
  } catch {
    return null
  }
}

/** 写卷内文件（经 Files API upload：path=目录, name=文件名） */
export async function writeVolumeFile(dir: string, name: string, content: string): Promise<void> {
  await api('/api/runtime/files/upload', jsonInit({ path: dir, name, contentBase64: btoa(unescape(encodeURIComponent(content))) }))
}

/** apiKey 脱敏：保留前 3 后 4 */
export function maskApiKey(key: string | undefined | null): string | null {
  if (!key) return null
  if (key.length <= 8) return '***'
  return `${key.slice(0, 3)}***${key.slice(-4)}`
}

/** 订阅桥事件流，交给 driver 的 translate 归一。返回关闭函数 */
export function subscribeBridge(
  session: ConsoleSession,
  afterSeq: number,
  translate: (line: string) => DriverEvent | null,
  onEvent: (seq: number, event: DriverEvent | null) => void,
  onError?: () => void,
): () => void {
  const source = new EventSource(`/api/runtime/bridge/proc/${procKey(session)}/events?after=${afterSeq}`, { withCredentials: true })
  source.addEventListener('raw', (event) => {
    const message = event as MessageEvent<string>
    onEvent(Number(message.lastEventId || 0), translate(message.data))
  })
  source.onerror = () => onError?.()
  return () => source.close()
}

/** 回包信封判定（success 字段是 stdio 协议约定，pi 与 agent-core 一致） */
export function parseEnvelope(raw: string): { ok: boolean; error?: string } {
  try {
    const parsed = JSON.parse(raw) as { success?: boolean; error?: unknown }
    return { ok: parsed.success !== false, error: parsed.error ? String(parsed.error) : undefined }
  } catch {
    return { ok: true }
  }
}

// ── 控制台注册表（平台侧记账，runtime 无关）──

export async function listConsoleWorkspaces(): Promise<ConsoleWorkspace[]> {
  return ((await (await api('/api/console/workspaces')).json()) as { workspaces: ConsoleWorkspace[] }).workspaces
}

export async function createConsoleWorkspace(runtimeType: string, name?: string): Promise<ConsoleWorkspace> {
  return (await (await api('/api/console/workspaces', jsonInit({ runtimeType, ...(name ? { name } : {}) }))).json()) as ConsoleWorkspace
}

export async function deleteConsoleWorkspace(id: string): Promise<void> {
  await api(`/api/console/workspaces/${id}`, { method: 'DELETE' })
}

export async function listConsoleSessions(): Promise<ConsoleSession[]> {
  return ((await (await api('/api/console/sessions')).json()) as { sessions: ConsoleSession[] }).sessions
}

export async function createConsoleSession(workspaceId: string, name?: string): Promise<ConsoleSession> {
  return (await (await api('/api/console/sessions', jsonInit({ workspaceId, ...(name ? { name } : {}) }))).json()) as ConsoleSession
}

export async function patchConsoleSession(id: string, patch: { handle?: string; name?: string }): Promise<void> {
  await api(`/api/console/sessions/${id}`, { ...jsonInit(patch), method: 'PATCH' })
}

export async function deleteConsoleSessionRecord(id: string): Promise<void> {
  await api(`/api/console/sessions/${id}`, { method: 'DELETE' })
}

// ── 输入解析（斜杠语法 runtime 无关）──

/** "/type key=value ..." → RPC payload；值尽量按 JSON 解析，失败当字符串 */
export function parseNativeInput(input: string): { payload: Record<string, unknown> } | { error: string } | null {
  if (!input.startsWith('/')) return null
  const [head, ...rest] = input.slice(1).split(/\s+/)
  if (!head) return null
  const payload: Record<string, unknown> = { type: head }
  for (const token of rest) {
    const eq = token.indexOf('=')
    if (eq <= 0) return { error: `参数需为 key=value 形式：${token}` }
    const key = token.slice(0, eq)
    const rawValue = token.slice(eq + 1)
    try {
      payload[key] = JSON.parse(rawValue)
    } catch {
      payload[key] = rawValue
    }
  }
  // message 类参数吸收空格
  for (const key of ['message', 'command', 'customInstructions', 'name']) {
    const marker = `${key}=`
    const at = input.indexOf(marker)
    if (at !== -1 && typeof payload[key] === 'string') payload[key] = input.slice(at + marker.length)
  }
  return { payload }
}
