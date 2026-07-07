export interface RuntimeCapabilities {
  streamingDeltas?: boolean
  reasoning?: boolean
  tools?: boolean
  toolApproval?: boolean
  alwaysApprove?: boolean
  followUpQueue?: boolean
  steer?: boolean
  compaction?: boolean
  rollback?: boolean
  fork?: boolean
  sessionTree?: boolean
  skills?: boolean
  mcp?: boolean
  modelSwitch?: boolean
  providerSwitch?: boolean
  thinkingLevel?: boolean
  autoCompaction?: boolean
  autoRetry?: boolean
  reconnect?: boolean
  attachments?: boolean
  /** v1.6 指令通道扩充 */
  bash?: boolean
  exportHtml?: boolean
  steeringMode?: boolean
  followUpMode?: boolean
  [key: string]: boolean | undefined
}

export interface RuntimeDescriptor {
  type: string
  displayName: string
  version: string
  capabilities: RuntimeCapabilities
}

export interface RuntimeHostInfo {
  contractVersion: string
  host: {
    version: string
    features?: string[]
  }
  runtimes: RuntimeDescriptor[]
}

export interface Workspace {
  workspaceId: string
  name: string
  runtimeType: string
  path: string
  sessionCount: number
  createdAt: number
  updatedAt: number
}

export type SessionState = 'idle' | 'busy' | 'waiting_ask' | 'dead'

export interface Session {
  sessionId: string
  workspaceId: string
  runtimeType: string
  title?: string | null
  model?: string
  state: SessionState
  createdAt: number
  updatedAt: number
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; callId: string; name: string; arguments: unknown }
  | { type: 'tool_result'; callId: string; output: string; isError: boolean }
  | { type: string; [key: string]: unknown }

export interface Item {
  itemId: string
  kind: 'message' | 'tool_call' | string
  role?: 'user' | 'assistant' | string
  status: 'in_progress' | 'completed' | 'failed' | string
  parentItemId?: string | null
  content: ContentPart[]
}

export interface ItemsPage {
  items: Item[]
  hasMore: boolean
}

export interface TurnStats {
  durationMs?: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  contextTokens?: number
  contextWindow?: number
  costUsd?: number
}

export interface SessionStats {
  turnCount: number
  usage: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
  }
}

export interface Ask {
  askId: string
  kind: string
  payload: unknown
}

export interface RuntimeHostEvent<TData = unknown> {
  id: string
  event: string
  data: TData
}

export interface QueuedChatResponse {
  queued: true
  position: number
}

export interface SteeredChatResponse {
  steered: true
}

export interface StreamedChatResponse {
  streamed: true
}

export type ChatResponse = QueuedChatResponse | SteeredChatResponse | StreamedChatResponse

// ── v1.2-v1.4 ──

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high'

export interface ProviderConfigInput {
  protocol: 'gateway' | 'openai-compatible' | 'anthropic'
  baseURL?: string
  apiKey?: string
  name?: string
}

/** PUT /sessions/:id/config（部分更新，字段按能力矩阵门控） */
export interface SessionConfigInput {
  model?: string
  provider?: ProviderConfigInput
  thinkingLevel?: ThinkingLevel
  autoCompaction?: boolean
  autoRetry?: boolean
}

// ── v1.5 指令通道（契约 §4.7）──

export interface CommandParam {
  name: string
  type: 'string' | 'boolean' | 'enum'
  required: boolean
  description?: string
  /** type = enum 时的可选值 */
  values?: string[]
}

/** GET /sessions/:id/commands 的条目：Host 自描述，已按会话 runtime 能力预过滤 */
export interface CommandDescriptor {
  name: string
  description: string
  capability?: string
  /** 位置有序；最后一个 string 参数吸收剩余输入 */
  params: CommandParam[]
}

/** GET /sessions/:id/config（apiKey 已脱敏） */
export interface SessionConfigView {
  model: string
  provider: { protocol: string; baseURL: string | null; apiKey: string | null } | null
  thinkingLevel?: string
  autoCompaction?: boolean
  autoRetry?: boolean
}

export interface ModelInfo {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

export interface SkillInfo {
  name: string
  description: string
}

export interface SessionTreeNode {
  id: string
  parentId: string | null
  kind: string
  role?: string
  preview?: string
  onActivePath: boolean
}

export interface SessionTree {
  nodes: SessionTreeNode[]
  leafId: string | null
}

export type ChatMode = 'auto' | 'steer'
export type AbortScope = 'turn' | 'retry'
