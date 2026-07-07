/**
 * agent-core 适配器（L3）：
 * - CoreClient：spawn agent-core 子进程，NDJSON 命令/应答关联、事件分发；
 * - 事件翻译：core 私有事件 → 契约 turn/item/ask 事件（映射见契约附录 B）；
 * - AgentCoreInstance：一个会话一个实例，chat/abort/respond/compact/rollback/…
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Capabilities,
  ContentPart,
  Item,
  PendingAsk,
  SessionConfig,
  SessionRecord,
  TurnStats,
} from "../contract.ts";
import { ContractError } from "../contract.ts";
import type { RuntimeDescriptor } from "../runtimes.ts";
import type { SessionSink } from "../sink.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
// agent-core 是独立仓库（oh-my-agent-core），与平台解耦。
// 生产/容器：AGENT_CORE_ENTRY 指向构建产物（Dockerfile 设置）。
// 开发缺省：假设与平台仓库并排 clone（<parent>/oh-my-agent-core），或用 AGENT_CORE_REPO 覆盖。
const agentCoreRepo =
  process.env.AGENT_CORE_REPO ?? path.resolve(here, "..", "..", "..", "..", "..", "oh-my-agent-core");

export const AGENT_CORE_CAPABILITIES: Capabilities = {
  streamingDeltas: true,
  reasoning: true,
  tools: true,
  toolApproval: true,
  alwaysApprove: true,
  followUpQueue: true,
  steer: false,
  compaction: true,
  rollback: true,
  fork: false, // P1：JSONL 树支持 parentSession，实现后翻 true
  sessionTree: true,
  skills: true,
  mcp: true,
  modelSwitch: true,
  providerSwitch: true,
  thinkingLevel: false,
  autoCompaction: true,
  autoRetry: true,
  reconnect: true,
  attachments: false,
  bash: false, // P1：agent-core bash 直通实现后翻 true
  exportHtml: false, // P2：会话导出 HTML 实现后翻 true
  steeringMode: false,
  followUpMode: false,
};

// ── 子进程 RPC 客户端 ──

type CoreMessage = Record<string, unknown>;

/** AI SDK ModelMessage 的最小结构视图（历史回放翻译用） */
interface RawModelMessage {
  role: "user" | "assistant" | "tool";
  content: string | Array<Record<string, unknown>>;
}

/**
 * 历史消息 → 契约 Item 序列。规则与实时翻译对齐：
 * - user/assistant 文本 → message Item；
 * - assistant 的 tool-call part → tool_call Item；
 * - tool 消息的 tool-result part → 追加进对应 callId 的 tool_call Item；
 * - reasoning part 并入所属 message Item。
 */
export function messagesToItems(messages: Array<{ id: string; message: RawModelMessage }>): Item[] {
  const items: Item[] = [];
  const toolItemByCallId = new Map<string, Item>();

  for (const { id: entryId, message } of messages) {
    const role = message.role;
    // item id 基于消息 entry id，保证跨调用稳定（分页 cursor 依赖）
    const msgItemId = `h-${entryId}-m`;

    if (typeof message.content === "string") {
      if (role === "user" || role === "assistant") {
        items.push({
          itemId: msgItemId,
          kind: "message",
          role,
          status: "completed",
          parentItemId: null,
          content: [{ type: "text", text: message.content }],
        });
      }
      continue;
    }

    if (role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") {
          const callId = String(part.toolCallId ?? "");
          const item = toolItemByCallId.get(callId);
          const output = part.output ?? part.result ?? "";
          if (item) {
            item.content.push({
              type: "tool_result",
              callId,
              output: typeof output === "string" ? output : JSON.stringify(output),
              isError: part.isError === true,
            });
            if (part.isError === true) item.status = "failed";
          }
        }
      }
      continue;
    }

    // user / assistant 的 part 数组
    const parts: ContentPart[] = [];
    const toolCallsInMessage: Item[] = [];
    for (const part of message.content) {
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ type: "text", text: part.text });
      } else if (part.type === "reasoning" && typeof part.text === "string") {
        parts.push({ type: "reasoning", text: part.text });
      } else if (part.type === "tool-call") {
        const callId = String(part.toolCallId ?? "");
        const toolItem: Item = {
          itemId: `h-${entryId}-t-${callId}`,
          kind: "tool_call",
          role: "assistant",
          status: "completed",
          parentItemId: null,
          content: [{ type: "tool_call", callId, name: String(part.toolName ?? ""), arguments: part.input }],
        };
        toolItemByCallId.set(callId, toolItem);
        toolCallsInMessage.push(toolItem);
      }
    }
    if (parts.length > 0 && (role === "user" || role === "assistant")) {
      items.push({
        itemId: msgItemId,
        kind: "message",
        role,
        status: "completed",
        parentItemId: null,
        content: parts,
      });
    }
    items.push(...toolCallsInMessage);
  }

  return items;
}

class CoreClient {
  private child: ChildProcess;
  private pending = new Map<string, { resolve: (m: CoreMessage) => void; reject: (e: Error) => void }>();
  private counter = 0;
  private readyPromise: Promise<CoreMessage>;
  onEvent: ((event: CoreMessage) => void) | null = null;
  onRequest: ((request: CoreMessage) => void) | null = null;
  onExit: ((code: number | null) => void) | null = null;

  constructor(options: { cwd: string; env: Record<string, string | undefined> }) {
    const entry = process.env.AGENT_CORE_ENTRY;
    const [cmd, args] = entry
      ? [process.execPath, [entry]]
      : [process.execPath, [path.join(agentCoreRepo, "node_modules", "tsx", "dist", "cli.mjs"), path.join(agentCoreRepo, "src", "main.ts")]];

    this.child = spawn(cmd, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ...options.env },
    });
    this.child.on("exit", (code) => {
      for (const { reject } of this.pending.values()) reject(new Error("agent-core exited"));
      this.pending.clear();
      this.onExit?.(code);
    });

    let resolveReady!: (m: CoreMessage) => void;
    let rejectReady!: (e: Error) => void;
    this.readyPromise = new Promise<CoreMessage>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const readyTimer = setTimeout(() => rejectReady(new Error("agent-core did not become ready in 30s")), 30_000);

    const rl = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: CoreMessage;
      try {
        msg = JSON.parse(line) as CoreMessage;
      } catch {
        return;
      }
      if (msg.type === "event") {
        if (msg.event === "ready") {
          clearTimeout(readyTimer);
          resolveReady(msg);
        }
        this.onEvent?.(msg);
      } else if (msg.type === "response") {
        const entry = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined;
        if (entry) {
          this.pending.delete(msg.id as string);
          entry.resolve(msg);
        }
      } else if (msg.type === "request") {
        this.onRequest?.(msg);
      }
    });
  }

  waitReady(): Promise<CoreMessage> {
    return this.readyPromise;
  }

  /** 发命令并等待对应 id 的应答；应答 success=false 时抛错 */
  async call(command: CoreMessage): Promise<CoreMessage> {
    const id = `c${++this.counter}`;
    const response = await new Promise<CoreMessage>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin!.write(`${JSON.stringify({ id, ...command })}\n`);
    });
    if (response.success === false) {
      throw new ContractError(500, "runtime_error", String(response.error ?? "runtime command failed"));
    }
    return response;
  }

  /** 只发不等（request_response 这类无应答消息） */
  send(message: CoreMessage): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  async dispose(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin?.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 5_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

// ── 实例：翻译状态机 + 会话级操作 ──

export class AgentCoreInstance {
  private client: CoreClient;
  private sink: SessionSink;

  /** 已发出但尚未 turn_end 的 turn 数（prompt + 排队的 follow_up） */
  private pendingTurns = 0;
  private turnCounter = 0;
  private currentTurnId = "";
  private turnStartedAt = 0;
  private queueDrained: (() => void) | null = null;

  private itemCounter = 0;
  /** 各 turn 的用户输入（FIFO），turn_start 时合成 user item.completed（契约 §5.4） */
  private pendingUserMessages: string[] = [];
  private currentMessageItem: Item | null = null;
  private toolItems = new Map<string, Item>();
  private asks = new Map<string, PendingAsk>();
  private lastStats: TurnStats | null = null;
  dead = false;

  constructor(
    readonly record: SessionRecord,
    options: { workspaceDir: string; sessionsDir: string; sink: SessionSink },
  ) {
    this.sink = options.sink;
    this.client = new CoreClient({
      cwd: options.workspaceDir,
      env: {
        AGENT_CORE_SESSIONS_DIR: options.sessionsDir,
        AGENT_CORE_APPROVAL_MODE: process.env.AGENT_CORE_APPROVAL_MODE || "dangerous",
      },
    });
    this.client.onEvent = (e) => this.translate(e);
    this.client.onRequest = (r) => this.handleAskRequest(r);
    this.client.onExit = () => {
      this.dead = true;
      if (this.pendingTurns > 0) {
        this.sink.emit({ type: "error", scope: "session", code: "runtime_exited", message: "runtime process exited" });
        this.pendingTurns = 0;
        this.queueDrained?.();
      }
    };
  }

  /** 启动：等 ready、恢复/记录 runtime 会话、重放持久化配置 */
  async init(): Promise<{ runtimeSessionPath: string; model: string }> {
    await this.client.waitReady();

    if (this.record.runtimeSessionPath) {
      await this.client.call({ type: "switch_session", path: this.record.runtimeSessionPath });
    }
    const config = this.record.config;
    if (config?.provider) {
      await this.client.call({ type: "set_provider", ...config.provider, ...(config.model ? { model: config.model } : {}) });
    } else if (config?.model) {
      await this.client.call({ type: "set_model", model: config.model });
    }
    if (config?.autoCompaction !== undefined) {
      await this.client.call({ type: "set_auto_compaction", enabled: config.autoCompaction });
    }
    if (config?.autoRetry !== undefined) {
      await this.client.call({ type: "set_auto_retry", enabled: config.autoRetry });
    }

    const state = await this.client.call({ type: "get_state" });
    const data = state.data as { sessionPath: string | null; model: string };
    return { runtimeSessionPath: data.sessionPath ?? "", model: data.model };
  }

  state(): "idle" | "busy" | "waiting_ask" {
    if (this.asks.size > 0) return "waiting_ask";
    return this.pendingTurns > 0 ? "busy" : "idle";
  }

  get busy(): boolean {
    return this.pendingTurns > 0;
  }

  pendingAsks(): PendingAsk[] {
    return [...this.asks.values()];
  }

  /**
   * 发起对话。返回 queued=true 表示已排队（不新开流），position 为队列位次（契约 §5.1）。
   * waitQueueDrained() 供 chat 流等待"队列清空"后关流。
   */
  async chat(message: string): Promise<{ queued: boolean; position: number }> {
    const wasBusy = this.pendingTurns > 0;
    this.pendingTurns++;
    this.pendingUserMessages.push(message);
    await this.client.call(wasBusy ? { type: "follow_up", message } : { type: "prompt", message });
    return { queued: wasBusy, position: wasBusy ? this.pendingTurns - 1 : 0 };
  }

  waitQueueDrained(): Promise<void> {
    if (this.pendingTurns === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const prev = this.queueDrained;
      this.queueDrained = () => {
        prev?.();
        resolve();
      };
    });
  }

  async abort(scope: "turn" | "retry" = "turn"): Promise<boolean> {
    if (scope === "retry") {
      await this.client.call({ type: "abort_retry" });
      return true;
    }
    const response = await this.client.call({ type: "abort" });
    return (response.data as { aborted: boolean }).aborted;
  }

  respond(askId: string, payload: { approved?: boolean; always?: boolean; reason?: string; value?: string | null }): void {
    if (!this.asks.has(askId)) {
      throw new ContractError(409, "ask_not_pending", `ask ${askId} is not pending`);
    }
    this.asks.delete(askId);
    this.client.send({ type: "request_response", id: askId, ...payload });
    this.sink.emit({ type: "ask.resolved", askId });
  }

  async setConfig(config: SessionConfig): Promise<{ model: string; provider: unknown }> {
    if (config.provider) {
      await this.client.call({ type: "set_provider", ...config.provider, ...(config.model ? { model: config.model } : {}) });
    } else if (config.model) {
      await this.client.call({ type: "set_model", model: config.model });
    }
    if (config.autoCompaction !== undefined) {
      await this.client.call({ type: "set_auto_compaction", enabled: config.autoCompaction });
    }
    if (config.autoRetry !== undefined) {
      await this.client.call({ type: "set_auto_retry", enabled: config.autoRetry });
    }
    return (await this.getConfig()) as { model: string; provider: unknown };
  }

  /** 当前生效配置（get_state 的脱敏视图，v1.4） */
  async getConfig(): Promise<Record<string, unknown>> {
    const state = await this.client.call({ type: "get_state" });
    const data = state.data as {
      model: string;
      provider: unknown;
      autoCompaction?: boolean;
      autoRetry?: boolean;
    };
    return {
      model: data.model,
      provider: data.provider ?? null,
      ...(data.autoCompaction !== undefined ? { autoCompaction: data.autoCompaction } : {}),
      ...(data.autoRetry !== undefined ? { autoRetry: data.autoRetry } : {}),
    };
  }

  async compact(instructions?: string): Promise<boolean> {
    const response = await this.client.call({ type: "compact", ...(instructions ? { customInstructions: instructions } : {}) });
    return (response.data as { compacted: boolean }).compacted;
  }

  async rollback(nodeId: string | null): Promise<void> {
    await this.client.call({ type: "rollback", entryId: nodeId });
  }

  async tree(): Promise<unknown> {
    const response = await this.client.call({ type: "get_tree" });
    // core 私有形状 {tree:[{type,…}],leafId} → 契约 §4.3 {nodes:[{kind,…}],leafId}
    const data = response.data as {
      tree: Array<{ id: string; parentId: string | null; type: string; role?: string; preview?: string; onActivePath: boolean }>;
      leafId: string | null;
    };
    return {
      nodes: data.tree.map(({ type, ...node }) => ({ ...node, kind: type })),
      leafId: data.leafId,
    };
  }

  async stats(): Promise<unknown> {
    const response = await this.client.call({ type: "get_session_stats" });
    return response.data;
  }

  async skills(): Promise<unknown> {
    const response = await this.client.call({ type: "get_skills" });
    return response.data;
  }

  async models(): Promise<unknown> {
    const response = await this.client.call({ type: "get_available_models" });
    return response.data;
  }

  /** 历史回放：活动路径消息 → 契约 Item 序列（item id 确定性，分页 cursor 稳定） */
  async items(): Promise<Item[]> {
    const response = await this.client.call({ type: "get_messages" });
    const messages = (response.data as { messages: Array<{ id: string; message: RawModelMessage }> }).messages;
    return messagesToItems(messages);
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
  }

  // ── core 事件 → 契约事件 ──

  private nextItemId(): string {
    return `i-${this.record.sessionId.slice(-6)}-${++this.itemCounter}`;
  }

  private completeCurrentMessage(): void {
    if (!this.currentMessageItem) return;
    this.currentMessageItem.status = "completed";
    this.sink.emit({ type: "item.completed", turnId: this.currentTurnId, item: this.currentMessageItem });
    this.currentMessageItem = null;
  }

  private ensureMessageItem(): Item {
    if (!this.currentMessageItem) {
      this.currentMessageItem = {
        itemId: this.nextItemId(),
        kind: "message",
        role: "assistant",
        status: "in_progress",
        parentItemId: null,
        content: [],
      };
      this.sink.emit({ type: "item.started", turnId: this.currentTurnId, item: this.currentMessageItem });
    }
    return this.currentMessageItem;
  }

  private appendDelta(kind: "text" | "reasoning", text: string): void {
    const item = this.ensureMessageItem();
    const last = item.content.at(-1);
    if (last && last.type === kind) {
      (last as { text: string }).text += text;
    } else {
      item.content.push({ type: kind, text } as ContentPart);
    }
    this.sink.emit({ type: "item.delta", itemId: item.itemId, delta: { type: kind, text } });
  }

  private translate(e: CoreMessage): void {
    switch (e.event) {
      case "turn_start": {
        this.currentTurnId = `t-${++this.turnCounter}`;
        this.turnStartedAt = Date.now();
        this.sink.emit({ type: "turn.started", turnId: this.currentTurnId });
        // 合成用户消息 item（契约 §5.4：UI 无需自己回显）
        const userMessage = this.pendingUserMessages.shift();
        if (userMessage !== undefined) {
          this.sink.emit({
            type: "item.completed",
            turnId: this.currentTurnId,
            item: {
              itemId: this.nextItemId(),
              kind: "message",
              role: "user",
              status: "completed",
              parentItemId: null,
              content: [{ type: "text", text: userMessage }],
            },
          });
        }
        break;
      }
      case "text_delta":
        this.appendDelta("text", String(e.text));
        break;
      case "reasoning_delta":
        this.appendDelta("reasoning", String(e.text));
        break;
      case "tool_call_start": {
        this.completeCurrentMessage();
        const item: Item = {
          itemId: this.nextItemId(),
          kind: "tool_call",
          role: "assistant",
          status: "in_progress",
          parentItemId: null,
          content: [
            { type: "tool_call", callId: String(e.toolCallId), name: String(e.toolName), arguments: e.input },
          ],
        };
        this.toolItems.set(String(e.toolCallId), item);
        this.sink.emit({ type: "item.started", turnId: this.currentTurnId, item });
        break;
      }
      case "tool_call_end": {
        const item = this.toolItems.get(String(e.toolCallId));
        if (!item) break;
        this.toolItems.delete(String(e.toolCallId));
        const isError = e.status === "error";
        item.status = isError ? "failed" : "completed";
        item.content.push({
          type: "tool_result",
          callId: String(e.toolCallId),
          output: typeof e.output === "string" ? e.output : JSON.stringify(e.output),
          isError,
        });
        this.sink.emit({ type: "item.completed", turnId: this.currentTurnId, item });
        break;
      }
      case "turn_end": {
        this.completeCurrentMessage();
        const usage = e.usage as { inputTokens?: number; outputTokens?: number; totalTokens?: number } | null;
        this.lastStats = usage
          ? {
              durationMs: Date.now() - this.turnStartedAt,
              inputTokens: usage.inputTokens ?? 0,
              outputTokens: usage.outputTokens ?? 0,
              totalTokens: usage.totalTokens ?? 0,
            }
          : null;
        this.sink.emit({
          type: "turn.completed",
          turnId: this.currentTurnId,
          stopReason: e.stopReason as "completed" | "aborted" | "error",
          stats: this.lastStats,
        });
        this.pendingTurns = Math.max(0, this.pendingTurns - 1);
        if (this.pendingTurns === 0) {
          const drained = this.queueDrained;
          this.queueDrained = null;
          drained?.();
        }
        break;
      }
      case "compaction_start":
        this.sink.emit({ type: "compaction.started", trigger: String(e.trigger) });
        break;
      case "compaction_end":
        this.sink.emit({
          type: "compaction.completed",
          trigger: String(e.trigger),
          ok: e.ok === true,
          ...(e.message ? { detail: String(e.message) } : {}),
        });
        break;
      case "retry_scheduled":
        this.sink.emit({
          type: "retry.scheduled",
          attempt: Number(e.attempt),
          maxAttempts: Number(e.maxAttempts),
          delayMs: Number(e.delayMs),
          reason: String(e.reason),
        });
        break;
      case "error":
        this.sink.emit({ type: "error", scope: e.scope === "turn" ? "turn" : "session", message: String(e.message) });
        break;
      default:
        break; // text_start/end、reasoning_start/end、step_end 等由状态机隐式覆盖
    }
  }

  private handleAskRequest(r: CoreMessage): void {
    if (r.method !== "tool_approval") return;
    // 直接复用 core 的反向请求 id 作为 askId，respond 时原样带回
    const askId = String(r.id);
    const ask: PendingAsk = {
      askId,
      kind: "tool_approval",
      payload: { toolName: r.toolName, input: r.input },
    };
    this.asks.set(askId, ask);
    this.sink.emit({ type: "ask.requested", askId, kind: ask.kind, payload: ask.payload });
  }
}

// ── 注册描述符 ──

export const agentCoreRuntime: RuntimeDescriptor = {
  type: "agent-core",
  displayName: "Agent Core",
  version: "0.1.0",
  capabilities: AGENT_CORE_CAPABILITIES,
  create: (record, context) =>
    new AgentCoreInstance(record, {
      workspaceDir: context.workspaceDir,
      sessionsDir: path.join(context.runtimeStateDir, "sessions"),
      sink: context.sink,
    }),
};
