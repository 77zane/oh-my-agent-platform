import type {
  AbortScope,
  Ask,
  ChatMode,
  ChatResponse,
  CommandDescriptor,
  ItemsPage,
  ModelInfo,
  RuntimeHostEvent,
  Session,
  SessionConfigInput,
  SessionConfigView,
  SessionStats,
  SessionTree,
  SkillInfo,
} from './runtime-contract.js'
import type { Transport } from './transport.js'

export interface CreateSessionInput {
  workspaceId: string
  config?: SessionConfigInput
}

const BASE = '/api/runtime/sessions'

export class SessionClient {
  constructor(private readonly transport: Transport) {}

  async list(params: { workspaceId?: string } = {}): Promise<Session[]> {
    const search = new URLSearchParams()
    if (params.workspaceId) search.set('workspaceId', params.workspaceId)
    const suffix = search.size ? `?${search.toString()}` : ''
    const payload = await this.transport.get<{ sessions: Session[] }>(`${BASE}${suffix}`)
    return payload.sessions
  }

  create(input: CreateSessionInput): Promise<Session> {
    return this.transport.post(BASE, input)
  }

  get(sessionId: string): Promise<Session> {
    return this.transport.get(`${BASE}/${sessionId}`)
  }

  /** v1.3：改名 */
  rename(sessionId: string, title: string): Promise<Session> {
    return this.transport
      .raw(`${BASE}/${sessionId}`, { method: 'PATCH', body: { title } })
      .then((response) => parseJsonOrThrow<Session>(response))
  }

  remove(sessionId: string): Promise<{ deleted: boolean }> {
    return this.transport.delete(`${BASE}/${sessionId}`)
  }

  items(sessionId: string, params: { after?: string; limit?: number } = {}): Promise<ItemsPage> {
    const search = new URLSearchParams()
    if (params.after) search.set('after', params.after)
    if (params.limit) search.set('limit', String(params.limit))
    const suffix = search.size ? `?${search.toString()}` : ''
    return this.transport.get(`${BASE}/${sessionId}/items${suffix}`)
  }

  stats(sessionId: string): Promise<SessionStats> {
    return this.transport.get(`${BASE}/${sessionId}/stats`)
  }

  /** v1.4：当前生效配置（apiKey 已脱敏） */
  getConfig(sessionId: string): Promise<SessionConfigView> {
    return this.transport.get(`${BASE}/${sessionId}/config`)
  }

  /** 部分更新：只发要改的字段（能力门控见契约 §4.2） */
  updateConfig(sessionId: string, config: SessionConfigInput): Promise<SessionConfigView> {
    return this.transport.put(`${BASE}/${sessionId}/config`, config)
  }

  /** v1.2：按会话当前 provider 查询可用模型（失败时 UI 应允许手输 model id） */
  async models(sessionId: string): Promise<ModelInfo[]> {
    const payload = await this.transport.get<{ models: ModelInfo[] }>(`${BASE}/${sessionId}/models`)
    return payload.models
  }

  /** v1.2：skill 清单（数据面：以 "/skill:<name>" 原文经 chat 调用，契约 §6.1） */
  async skills(sessionId: string): Promise<SkillInfo[]> {
    const payload = await this.transport.get<{ skills: SkillInfo[] }>(`${BASE}/${sessionId}/skills`)
    return payload.skills
  }

  /** v1.5：控制面指令清单（Host 自描述，已按会话 runtime 能力预过滤，契约 §4.7） */
  async commands(sessionId: string): Promise<CommandDescriptor[]> {
    const payload = await this.transport.get<{ commands: CommandDescriptor[] }>(`${BASE}/${sessionId}/commands`)
    return payload.commands
  }

  /** v1.5：通用指令调用（语义与对应专用端点等价，契约 §4.7） */
  async runCommand(sessionId: string, name: string, args?: Record<string, unknown>): Promise<unknown> {
    const payload = await this.transport.post<{ result: unknown }>(
      `${BASE}/${sessionId}/command`,
      args && Object.keys(args).length > 0 ? { name, args } : { name },
    )
    return payload.result
  }

  tree(sessionId: string): Promise<SessionTree> {
    return this.transport.get(`${BASE}/${sessionId}/tree`)
  }

  rollback(sessionId: string, nodeId: string | null): Promise<{ rolledBack: boolean; nodeId: string | null }> {
    return this.transport.post(`${BASE}/${sessionId}/rollback`, { nodeId })
  }

  compact(sessionId: string, instructions?: string): Promise<{ compacted: boolean }> {
    return this.transport.post(`${BASE}/${sessionId}/compact`, instructions ? { instructions } : {})
  }

  /** v1.3：分叉出新会话（原会话不受影响；能力门控 fork） */
  fork(sessionId: string, nodeId?: string | null): Promise<Session> {
    return this.transport.post(`${BASE}/${sessionId}/fork`, nodeId !== undefined ? { nodeId } : {})
  }

  pendingAsks(sessionId: string): Promise<{ asks: Ask[] }> {
    return this.transport.get(`${BASE}/${sessionId}/pending-asks`)
  }

  /** scope="retry"（v1.4）只取消重试等待；默认中断整个 turn */
  abort(sessionId: string, scope?: AbortScope): Promise<{ aborted: boolean }> {
    return this.transport.post(`${BASE}/${sessionId}/abort`, scope ? { scope } : {})
  }

  respond(sessionId: string, body: unknown): Promise<Record<string, never>> {
    return this.transport.post(`${BASE}/${sessionId}/respond`, body)
  }

  async reconnect(
    sessionId: string,
    lastEventId: string | undefined,
    onEvent: (event: RuntimeHostEvent) => void,
  ): Promise<{ reconnected: boolean }> {
    const headers = lastEventId ? { 'last-event-id': lastEventId } : undefined
    const response = await this.transport.raw(`${BASE}/${sessionId}/reconnect`, {
      method: 'POST',
      headers,
    })

    if (response.status === 204) {
      return { reconnected: false }
    }

    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      throw new Error(payload?.error?.message || `Reconnect failed: ${response.status}`)
    }

    if (response.body) {
      await readSseStream(response.body, onEvent)
    }
    return { reconnected: true }
  }

  async chat(
    sessionId: string,
    message: string,
    onEvent: (event: RuntimeHostEvent) => void,
    options: { mode?: ChatMode } = {},
  ): Promise<ChatResponse> {
    const response = await this.transport.raw(`${BASE}/${sessionId}/chat`, {
      method: 'POST',
      body: { message, ...(options.mode ? { mode: options.mode } : {}) },
    })

    if (response.status === 202) {
      return (await response.json()) as ChatResponse
    }

    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      throw new Error(payload?.error?.message || `Chat failed: ${response.status}`)
    }

    if (!response.body) return { streamed: true }

    await readSseStream(response.body, onEvent)
    return { streamed: true }
  }
}

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => undefined)
  if (!response.ok) {
    throw new Error((payload as { error?: { message?: string } })?.error?.message || `Request failed: ${response.status}`)
  }
  return payload as T
}

async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: RuntimeHostEvent) => void,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    buffer = buffer.replace(/\r/g, '')

    while (true) {
      const boundary = buffer.indexOf('\n\n')
      if (boundary === -1) break
      const block = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const event = parseSseBlock(block)
      if (event) onEvent(event)
    }
  }

  buffer += decoder.decode()
  const finalBlock = buffer.trim()
  if (finalBlock) {
    const event = parseSseBlock(finalBlock)
    if (event) onEvent(event)
  }
}

function parseSseBlock(block: string): RuntimeHostEvent | null {
  let id = ''
  let event = 'message'
  const data: string[] = []

  for (const line of block.replace(/\r/g, '').split('\n')) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('id:')) id = line.slice(3).trim()
    if (line.startsWith('event:')) event = line.slice(6).trim()
    if (line.startsWith('data:')) data.push(line.slice(5).trim())
  }

  if (data.length === 0) return null
  return {
    id,
    event,
    data: JSON.parse(data.join('\n')),
  }
}
