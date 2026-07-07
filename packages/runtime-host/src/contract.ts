/**
 * Runtime Contract v1.x 的类型定义（docs/runtime-contract-v1.md 的代码化）。
 * Host 与适配器共用；平台侧按契约文档自行定义，不依赖本文件。
 *
 * v1.1：新增 Files API（Host 级能力，见 files.ts 与契约 §7.1）。
 * v1.2：新增 GET /sessions/:id/skills 与 GET /sessions/:id/models。
 * v1.3：steer 语义、ask 的 confirm/select/input、fork、PATCH title、thinkingLevel。
 * v1.4：GET config、autoCompaction/autoRetry 开关、abort scope、/skill: 确定性调用约定。
 * v1.5：指令通道（GET /sessions/:id/commands + POST /sessions/:id/command，见 commands.ts）。
 * v1.6：pi 独有能力入契约——bash 直通/export-html/steering-mode/follow-up-mode 指令与能力键。
 */

export const CONTRACT_VERSION = "1.6";

// ── 能力矩阵 ──

export interface Capabilities {
  streamingDeltas: boolean;
  reasoning: boolean;
  tools: boolean;
  toolApproval: boolean;
  alwaysApprove: boolean;
  followUpQueue: boolean;
  steer: boolean;
  compaction: boolean;
  rollback: boolean;
  /** 从会话某节点分叉出新会话（v1.3） */
  fork: boolean;
  sessionTree: boolean;
  skills: boolean;
  mcp: boolean;
  modelSwitch: boolean;
  providerSwitch: boolean;
  /** 推理强度调节（v1.3） */
  thinkingLevel: boolean;
  /** 自动压缩可开关（v1.4） */
  autoCompaction: boolean;
  /** 自动重试可开关 + 可取消重试等待（v1.4） */
  autoRetry: boolean;
  reconnect: boolean;
  attachments: boolean;
  /** 容器内直接执行 shell，不经模型（v1.6） */
  bash: boolean;
  /** 会话导出 HTML（v1.6） */
  exportHtml: boolean;
  /** steer 插队时机模式可调（v1.6） */
  steeringMode: boolean;
  /** follow-up 排队行为模式可调（v1.6） */
  followUpMode: boolean;
}

// ── Workspace / Session ──

export interface WorkspaceRecord {
  workspaceId: string;
  name: string;
  runtimeType: string;
  path: string;
  createdAt: number;
  updatedAt: number;
}

export type SessionUiState = "idle" | "busy" | "waiting_ask" | "dead";

export interface SessionRecord {
  sessionId: string;
  workspaceId: string;
  runtimeType: string;
  title?: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  /** runtime 私有：agent-core 为 JSONL 会话文件路径 */
  runtimeSessionPath?: string;
  /** 持久化的会话级配置（供实例复活时重放；apiKey 只存于用户卷） */
  config?: SessionConfig;
}

export interface SessionConfig {
  model?: string;
  provider?: {
    protocol: "gateway" | "openai-compatible" | "anthropic";
    baseURL?: string;
    apiKey?: string;
    name?: string;
  };
  /** v1.3，能力门控 thinkingLevel；runtime 不支持时忽略 */
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /** v1.4，能力门控 autoCompaction */
  autoCompaction?: boolean;
  /** v1.4，能力门控 autoRetry */
  autoRetry?: boolean;
}

// ── Item 模型 ──

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; callId: string; name: string; arguments: unknown }
  | { type: "tool_result"; callId: string; output: string; isError: boolean };

export interface Item {
  itemId: string;
  kind: "message" | "tool_call";
  role: "user" | "assistant";
  status: "in_progress" | "completed" | "failed";
  parentItemId: string | null;
  content: ContentPart[];
}

// ── 事件流 ──

export interface TurnStats {
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  contextTokens?: number;
  contextWindow?: number;
}

export type ContractEvent =
  | { type: "turn.started"; turnId: string }
  | { type: "item.started"; turnId: string; item: Item }
  | { type: "item.delta"; itemId: string; delta: { type: "text" | "reasoning"; text: string } }
  | { type: "item.completed"; turnId: string; item: Item }
  | { type: "ask.requested"; askId: string; kind: string; payload: unknown }
  | { type: "ask.resolved"; askId: string }
  | { type: "turn.completed"; turnId: string; stopReason: "completed" | "aborted" | "error"; stats: TurnStats | null }
  | { type: "compaction.started"; trigger: string }
  | { type: "compaction.completed"; trigger: string; ok: boolean; detail?: string }
  | { type: "retry.scheduled"; attempt: number; maxAttempts: number; delayMs: number; reason: string }
  | { type: "error"; scope: "turn" | "session"; code?: string; message: string };

/** 落到 SSE 帧上的事件（Host 补充公共字段与序号） */
export type StampedEvent = ContractEvent & { timestamp: number; sessionId: string };

// ── Ask ──

export interface PendingAsk {
  askId: string;
  kind: string;
  payload: unknown;
}

// ── 错误 ──

export class ContractError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
