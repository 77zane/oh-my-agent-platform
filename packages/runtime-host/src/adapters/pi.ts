/**
 * pi 适配器（L3）：把 pi coding-agent 的 RPC 模式翻译成 Runtime Contract。
 *
 * - spawn `rpc-entry.ts --mode rpc`（NDJSON stdin/stdout；node ≥23 原生类型擦除可直接跑 .ts）
 * - 命令面：prompt/steer/follow_up/abort/compact/fork/set_model/set_thinking_level/…
 * - 事件面：AgentSessionEvent（agent_start、message_xxx、tool_execution_xxx、compaction_xxx、auto_retry_xxx）
 * - 人类介入：extension_ui_request(confirm/select/input/editor) ↔ extension_ui_response
 * - 凭据：写 models.json（pi 的自定义 provider 机制）并以 --models 传入
 *
 * 能力差异（相对 agent-core）：steer/fork/thinkingLevel 为 true；
 * rollback/toolApproval/mcp 为 false（pi 无对应语义）。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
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
import type { RespondPayload, RuntimeContext, RuntimeDescriptor } from "../runtimes.ts";
import type { SessionSink } from "../sink.ts";

export const PI_CAPABILITIES: Capabilities = {
  streamingDeltas: true,
  reasoning: true,
  tools: true,
  toolApproval: false, // pi 无逐工具审批循环（项目信任模型）
  alwaysApprove: false,
  followUpQueue: true,
  steer: true,
  compaction: true,
  rollback: false, // pi 的分支语义是 fork，不是树内回滚
  fork: true,
  sessionTree: true,
  skills: true, // 映射自 get_commands（扩展命令 + prompt 模板）
  mcp: false,
  modelSwitch: true,
  providerSwitch: true, // 经 models.json 重启注入
  thinkingLevel: true,
  autoCompaction: true,
  autoRetry: true,
  reconnect: true,
  attachments: false,
  bash: true, // v1.6：RPC bash 直通
  exportHtml: true,
  steeringMode: true,
  followUpMode: true,
};

type PiMessage = Record<string, unknown>;

/** pi 的 AgentMessage 最小视图 */
interface PiAgentMessage {
  role: "user" | "assistant" | "toolResult" | string;
  content: string | Array<Record<string, unknown>>;
  usage?: { input: number; output: number; total?: number };
  stopReason?: string;
  toolCallId?: string;
  isError?: boolean;
}

interface PiSessionEntry {
  id: string;
  parentId: string | null;
  type: string;
  message?: PiAgentMessage;
}

function textOf(content: PiAgentMessage["content"] | undefined, kinds: string[]): string {
  // bashExecution 等消息类型没有 content 字段（形状是 command/output）
  if (!content) return "";
  if (typeof content === "string") return content;
  return content
    .filter((p) => kinds.includes(String(p.type)))
    .map((p) => String(p.text ?? p.thinking ?? ""))
    .join("");
}

/** pi 会话 entry → 契约 Item 序列（id 确定性，分页 cursor 稳定） */
export function piEntriesToItems(entries: PiSessionEntry[]): Item[] {
  const items: Item[] = [];
  const toolItemByCallId = new Map<string, Item>();

  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message;

    if (message.role === "user") {
      const text = textOf(message.content, ["text"]);
      if (text) {
        items.push({
          itemId: `h-${entry.id}-m`,
          kind: "message",
          role: "user",
          status: "completed",
          parentItemId: null,
          content: [{ type: "text", text }],
        });
      }
      continue;
    }

    if (message.role === "assistant") {
      const parts: ContentPart[] = [];
      const toolItems: Item[] = [];
      const content = typeof message.content === "string" ? [] : message.content;
      for (const part of content) {
        if (part.type === "text" && typeof part.text === "string") {
          parts.push({ type: "text", text: part.text });
        } else if (part.type === "thinking" && typeof part.thinking === "string") {
          parts.push({ type: "reasoning", text: part.thinking });
        } else if (part.type === "toolCall") {
          const callId = String(part.id ?? "");
          const toolItem: Item = {
            itemId: `h-${entry.id}-t-${callId}`,
            kind: "tool_call",
            role: "assistant",
            status: "completed",
            parentItemId: null,
            content: [{ type: "tool_call", callId, name: String(part.name ?? ""), arguments: part.arguments }],
          };
          toolItemByCallId.set(callId, toolItem);
          toolItems.push(toolItem);
        }
      }
      if (parts.length > 0) {
        items.push({
          itemId: `h-${entry.id}-m`,
          kind: "message",
          role: "assistant",
          status: "completed",
          parentItemId: null,
          content: parts,
        });
      }
      items.push(...toolItems);
      continue;
    }

    if (message.role === "toolResult") {
      const callId = String(message.toolCallId ?? "");
      const item = toolItemByCallId.get(callId);
      if (item) {
        item.content.push({
          type: "tool_result",
          callId,
          output: textOf(message.content, ["text"]),
          isError: message.isError === true,
        });
        if (message.isError === true) item.status = "failed";
      }
    }
  }
  return items;
}

// ── 子进程 RPC 客户端 ──

class PiClient {
  private child: ChildProcess;
  private pending = new Map<string, { resolve: (m: PiMessage) => void; reject: (e: Error) => void }>();
  private counter = 0;
  onEvent: ((event: PiMessage) => void) | null = null;
  onUiRequest: ((request: PiMessage) => void) | null = null;
  onExit: ((code: number | null) => void) | null = null;

  constructor(options: { entry: string; args: string[]; cwd: string; env?: Record<string, string> }) {
    this.child = spawn(process.execPath, [options.entry, ...options.args], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ...options.env },
    });
    this.child.on("exit", (code) => {
      for (const { reject } of this.pending.values()) reject(new Error("pi exited"));
      this.pending.clear();
      this.onExit?.(code);
    });

    const rl = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: PiMessage;
      try {
        msg = JSON.parse(line) as PiMessage;
      } catch {
        return;
      }
      if (msg.type === "response") {
        const entry = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined;
        if (entry) {
          this.pending.delete(msg.id as string);
          entry.resolve(msg);
        }
      } else if (msg.type === "extension_ui_request") {
        this.onUiRequest?.(msg);
      } else if (msg.type === "extension_error") {
        // 扩展错误不终止会话，忽略
      } else {
        // 其余都是 AgentSessionEvent
        this.onEvent?.(msg);
      }
    });
  }

  async call(command: PiMessage, timeoutMs = 60_000): Promise<PiMessage> {
    const id = `p${++this.counter}`;
    const response = await new Promise<PiMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi command timeout: ${String(command.type)}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin!.write(`${JSON.stringify({ id, ...command })}\n`);
    });
    if (response.success === false) {
      throw new ContractError(500, "runtime_error", String(response.error ?? "pi command failed"));
    }
    return response;
  }

  send(message: PiMessage): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  async dispose(): Promise<void> {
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

// ── 实例 ──

export class PiInstance {
  private client!: PiClient;
  private sink: SessionSink;

  private pendingTurns = 0;
  private turnCounter = 0;
  private currentTurnId = "";
  private turnStartedAt = 0;
  private queueDrained: (() => void) | null = null;
  private willRetry = false;

  private itemCounter = 0;
  private currentMessageItem: Item | null = null;
  private toolItems = new Map<string, Item>();
  private asks = new Map<string, PendingAsk>();
  dead = false;

  private runtimeSessionPath = "";

  constructor(
    readonly record: SessionRecord,
    private readonly options: { workspaceDir: string; runtimeStateDir: string; sink: SessionSink },
  ) {
    this.sink = options.sink;
  }

  /** 会话专属的 pi agent 目录（PI_CODING_AGENT_DIR）：放注入的 models.json，隔离凭据 */
  private agentDir(): string {
    return path.join(this.options.runtimeStateDir, `agent-${this.record.sessionId}`);
  }

  private modelsFilePath(): string {
    return path.join(this.agentDir(), "models.json");
  }

  /** 把契约 provider 配置写成 pi 的 models.json（含凭据，只落用户卷） */
  private writeModelsFile(config: SessionConfig): string {
    const provider = config.provider!;
    if (provider.protocol === "gateway") {
      throw new ContractError(422, "invalid_request", "pi runtime does not support the gateway protocol");
    }
    if (!config.model) {
      throw new ContractError(422, "invalid_request", "pi provider config requires model");
    }
    const name = provider.name || "custom";
    const file = this.modelsFilePath();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        providers: {
          [name]: {
            baseUrl: provider.baseURL,
            ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
            api: provider.protocol === "anthropic" ? "anthropic-messages" : "openai-completions",
            models: [{ id: config.model }],
          },
        },
      }),
    );
    return name;
  }

  private spawnClient(): void {
    const entry = process.env.PI_ENTRY;
    if (!entry) throw new ContractError(500, "runtime_error", "PI_ENTRY is not configured");
    const sessionsDir = path.join(this.options.runtimeStateDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const args = ["--mode", "rpc", "--session-dir", sessionsDir];
    if (this.runtimeSessionPath) args.push("--session", this.runtimeSessionPath);
    // 注入过 provider 的会话使用专属 agent 目录（内含 models.json），否则继承默认
    const env = existsSync(this.modelsFilePath()) ? { PI_CODING_AGENT_DIR: this.agentDir() } : undefined;

    this.client = new PiClient({ entry, args, cwd: this.options.workspaceDir, ...(env ? { env } : {}) });
    this.client.onEvent = (e) => this.translate(e);
    this.client.onUiRequest = (r) => this.handleUiRequest(r);
    this.client.onExit = () => {
      this.dead = true;
      if (this.pendingTurns > 0) {
        this.sink.emit({ type: "error", scope: "session", code: "runtime_exited", message: "pi process exited" });
        this.pendingTurns = 0;
        this.queueDrained?.();
      }
    };
  }

  async init(): Promise<{ runtimeSessionPath: string; model: string }> {
    this.runtimeSessionPath = this.record.runtimeSessionPath ?? "";
    const config = this.record.config;
    if (config?.provider) this.writeModelsFile(config);
    this.spawnClient();

    // pi 无 ready 事件：以首个 get_state 应答为就绪信号
    const state = await this.client.call({ type: "get_state" }, 30_000);
    if (config?.provider || config?.model) await this.applyModel(config);
    if (config?.thinkingLevel) await this.client.call({ type: "set_thinking_level", level: config.thinkingLevel });

    const finalState = config?.provider || config?.model ? await this.client.call({ type: "get_state" }) : state;
    const data = finalState.data as { sessionFile: string | null; model: { provider: string; id: string } | null };
    this.runtimeSessionPath = data.sessionFile ?? "";
    return { runtimeSessionPath: this.runtimeSessionPath, model: modelLabel(data.model) };
  }

  private async applyModel(config: SessionConfig): Promise<void> {
    if (config.provider) {
      const providerName = config.provider.name || "custom";
      await this.client.call({ type: "set_model", provider: providerName, modelId: config.model });
      return;
    }
    // 无 provider：model 形如 "provider/id"，或在可用列表中按 id 匹配
    const model = config.model!;
    const slash = model.indexOf("/");
    if (slash > 0) {
      await this.client.call({ type: "set_model", provider: model.slice(0, slash), modelId: model.slice(slash + 1) });
      return;
    }
    const available = await this.client.call({ type: "get_available_models" });
    const models = (available.data as { models: Array<{ provider: string; id: string }> }).models;
    const found = models.find((m) => m.id === model);
    if (!found) throw new ContractError(422, "invalid_request", `model not found: ${model}`);
    await this.client.call({ type: "set_model", provider: found.provider, modelId: found.id });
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

  async chat(message: string): Promise<{ queued: boolean; position: number }> {
    const wasBusy = this.pendingTurns > 0;
    this.pendingTurns++;
    try {
      await this.client.call(wasBusy ? { type: "follow_up", message } : { type: "prompt", message });
    } catch (error) {
      this.pendingTurns--; // preflight 失败：turn 未开始，避免状态泄漏
      throw error;
    }
    return { queued: wasBusy, position: wasBusy ? this.pendingTurns - 1 : 0 };
  }

  async steer(message: string): Promise<void> {
    await this.client.call({ type: "steer", message });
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
    const wasBusy = this.pendingTurns > 0;
    await this.client.call({ type: "abort" });
    return wasBusy;
  }

  respond(askId: string, payload: RespondPayload): void {
    const ask = this.asks.get(askId);
    if (!ask) throw new ContractError(409, "ask_not_pending", `ask ${askId} is not pending`);
    this.asks.delete(askId);

    const kind = ask.kind;
    let response: PiMessage;
    if (kind === "confirm" || kind === "tool_approval") {
      response = { type: "extension_ui_response", id: askId, confirmed: payload.approved === true };
    } else if (payload.value === null || payload.value === undefined) {
      response = { type: "extension_ui_response", id: askId, cancelled: true };
    } else {
      response = { type: "extension_ui_response", id: askId, value: payload.value };
    }
    this.client.send(response);
    this.sink.emit({ type: "ask.resolved", askId });
  }

  async setConfig(config: SessionConfig): Promise<{ model: string; provider: unknown }> {
    if (config.provider) {
      // 凭据要在启动参数层生效：写 models.json 后重启实例（Host 已保证 idle）
      this.writeModelsFile(config);
      await this.client.dispose();
      this.spawnClient();
      await this.client.call({ type: "get_state" }, 30_000);
    }
    if (config.provider || config.model) await this.applyModel(config);
    if (config.thinkingLevel) await this.client.call({ type: "set_thinking_level", level: config.thinkingLevel });
    if (config.autoCompaction !== undefined) {
      await this.client.call({ type: "set_auto_compaction", enabled: config.autoCompaction });
    }
    if (config.autoRetry !== undefined) {
      await this.client.call({ type: "set_auto_retry", enabled: config.autoRetry });
    }

    const state = await this.client.call({ type: "get_state" });
    const data = state.data as { model: { provider: string; id: string } | null };
    return {
      model: modelLabel(data.model),
      provider: config.provider
        ? { protocol: config.provider.protocol, baseURL: config.provider.baseURL ?? null, apiKey: maskKey(config.provider.apiKey) }
        : null,
    };
  }

  /** 当前生效配置（v1.4）；pi 的 get_state 自带 thinkingLevel/autoCompaction 状态 */
  async getConfig(): Promise<Record<string, unknown>> {
    const state = await this.client.call({ type: "get_state" });
    const data = state.data as {
      model: { provider: string; id: string } | null;
      thinkingLevel?: string;
      autoCompactionEnabled?: boolean;
    };
    const provider = this.record.config?.provider;
    return {
      model: modelLabel(data.model),
      provider: provider
        ? { protocol: provider.protocol, baseURL: provider.baseURL ?? null, apiKey: maskKey(provider.apiKey) }
        : null,
      ...(data.thinkingLevel ? { thinkingLevel: data.thinkingLevel } : {}),
      ...(data.autoCompactionEnabled !== undefined ? { autoCompaction: data.autoCompactionEnabled } : {}),
      ...(this.record.config?.autoRetry !== undefined ? { autoRetry: this.record.config.autoRetry } : {}),
    };
  }

  async compact(instructions?: string): Promise<boolean> {
    await this.client.call({ type: "compact", ...(instructions ? { customInstructions: instructions } : {}) }, 300_000);
    return true;
  }

  /** fork：pi 会把当前实例切到新会话，取到新路径后再切回原会话 */
  async fork(nodeId: string | null): Promise<{ runtimeSessionPath: string }> {
    const original = this.runtimeSessionPath;
    if (nodeId) {
      await this.client.call({ type: "fork", entryId: nodeId });
    } else {
      await this.client.call({ type: "clone" });
    }
    const state = await this.client.call({ type: "get_state" });
    const forkedPath = (state.data as { sessionFile: string | null }).sessionFile ?? "";
    if (original && forkedPath !== original) {
      await this.client.call({ type: "switch_session", sessionPath: original });
    }
    return { runtimeSessionPath: forkedPath };
  }

  async tree(): Promise<unknown> {
    const response = await this.client.call({ type: "get_entries" });
    const { entries, leafId } = response.data as { entries: PiSessionEntry[]; leafId: string | null };
    const active = new Set<string>();
    const byId = new Map(entries.map((e) => [e.id, e]));
    for (let cursor = leafId; cursor; ) {
      active.add(cursor);
      cursor = byId.get(cursor)?.parentId ?? null;
    }
    return {
      nodes: entries.map((e) => ({
        id: e.id,
        parentId: e.parentId,
        kind: e.type,
        ...(e.message ? { role: e.message.role === "toolResult" ? "assistant" : e.message.role } : {}),
        preview: e.message
          ? (textOf(e.message.content, ["text", "thinking"]) ||
              String((e.message as { command?: string }).command ?? e.type)).slice(0, 80)
          : e.type,
        onActivePath: active.has(e.id),
      })),
      leafId,
    };
  }

  async stats(): Promise<unknown> {
    const response = await this.client.call({ type: "get_session_stats" });
    const data = response.data as {
      userMessages: number;
      tokens: { input: number; output: number; total: number };
    };
    return {
      turnCount: data.userMessages,
      usage: { inputTokens: data.tokens.input, outputTokens: data.tokens.output, totalTokens: data.tokens.total },
    };
  }

  async skills(): Promise<unknown> {
    const response = await this.client.call({ type: "get_commands" });
    const commands = (response.data as { commands: Array<{ name: string; description?: string }> }).commands ?? [];
    return { skills: commands.map((c) => ({ name: c.name, description: c.description ?? "" })) };
  }

  async models(): Promise<unknown> {
    const response = await this.client.call({ type: "get_available_models" });
    const models = (response.data as {
      models: Array<{ provider: string; id: string; name?: string; contextWindow?: number; maxTokens?: number }>;
    }).models;
    return {
      models: models.map((m) => ({
        id: `${m.provider}/${m.id}`,
        ...(m.name ? { name: m.name } : {}),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
      })),
    };
  }

  async items(): Promise<Item[]> {
    const response = await this.client.call({ type: "get_entries" });
    const { entries } = response.data as { entries: PiSessionEntry[] };
    return piEntriesToItems(entries);
  }

  // ── v1.6 指令通道扩充 ──

  /** bash 直通（不经模型）；result 即 pi 的 BashResult { output, exitCode?, cancelled, truncated } */
  async bash(command: string): Promise<unknown> {
    const response = await this.client.call({ type: "bash", command });
    return response.data;
  }

  async exportHtml(): Promise<{ path: string }> {
    const response = await this.client.call({ type: "export_html" });
    return response.data as { path: string };
  }

  async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
    await this.client.call({ type: "set_steering_mode", mode });
  }

  async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
    await this.client.call({ type: "set_follow_up_mode", mode });
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
  }

  // ── 事件翻译 ──

  private nextItemId(): string {
    return `i-${++this.itemCounter}`;
  }

  private completeCurrentMessage(): void {
    if (!this.currentMessageItem) return;
    const item = this.currentMessageItem;
    this.currentMessageItem = null;
    if (item.content.length === 0) return;
    item.status = "completed";
    this.sink.emit({ type: "item.completed", turnId: this.currentTurnId, item });
  }

  private appendDelta(kind: "text" | "reasoning", text: string): void {
    if (!text) return;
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
    const item = this.currentMessageItem;
    const last = item.content.at(-1);
    if (last && last.type === kind) {
      (last as { text: string }).text += text;
    } else {
      item.content.push({ type: kind, text } as ContentPart);
    }
    this.sink.emit({ type: "item.delta", itemId: item.itemId, delta: { type: kind, text } });
  }

  private translate(e: PiMessage): void {
    switch (e.type) {
      case "agent_start": {
        this.currentTurnId = `t-${++this.turnCounter}`;
        this.turnStartedAt = Date.now();
        this.willRetry = false;
        this.sink.emit({ type: "turn.started", turnId: this.currentTurnId });
        break;
      }
      case "message_end": {
        const message = e.message as PiAgentMessage | undefined;
        if (!message) break;
        if (message.role === "user") {
          const text = textOf(message.content, ["text"]);
          if (text) {
            this.sink.emit({
              type: "item.completed",
              turnId: this.currentTurnId,
              item: {
                itemId: this.nextItemId(),
                kind: "message",
                role: "user",
                status: "completed",
                parentItemId: null,
                content: [{ type: "text", text }],
              },
            });
          }
        } else if (message.role === "assistant") {
          this.completeCurrentMessage();
        }
        break;
      }
      case "message_update": {
        const inner = e.assistantMessageEvent as PiMessage | undefined;
        if (!inner) break;
        if (inner.type === "text_delta") this.appendDelta("text", String(inner.delta ?? ""));
        else if (inner.type === "thinking_delta") this.appendDelta("reasoning", String(inner.delta ?? ""));
        break;
      }
      case "tool_execution_start": {
        this.completeCurrentMessage();
        const callId = String(e.toolCallId);
        const item: Item = {
          itemId: this.nextItemId(),
          kind: "tool_call",
          role: "assistant",
          status: "in_progress",
          parentItemId: null,
          content: [{ type: "tool_call", callId, name: String(e.toolName), arguments: e.args }],
        };
        this.toolItems.set(callId, item);
        this.sink.emit({ type: "item.started", turnId: this.currentTurnId, item });
        break;
      }
      case "tool_execution_end": {
        const callId = String(e.toolCallId);
        const item = this.toolItems.get(callId);
        if (!item) break;
        this.toolItems.delete(callId);
        const isError = e.isError === true;
        const result = e.result as { content?: unknown; output?: unknown } | string | undefined;
        const output =
          typeof result === "string"
            ? result
            : typeof result?.output === "string"
              ? result.output
              : JSON.stringify(result?.content ?? result ?? "");
        item.status = isError ? "failed" : "completed";
        item.content.push({ type: "tool_result", callId, output, isError });
        this.sink.emit({ type: "item.completed", turnId: this.currentTurnId, item });
        break;
      }
      case "agent_end": {
        this.completeCurrentMessage();
        if (e.willRetry === true) {
          this.willRetry = true;
          break; // 重试中：turn 未结束，等 auto_retry_* 决定归宿
        }
        this.emitTurnCompleted(e.messages as PiAgentMessage[] | undefined);
        break;
      }
      case "auto_retry_start": {
        this.sink.emit({
          type: "retry.scheduled",
          attempt: Number(e.attempt ?? 0),
          maxAttempts: Number(e.maxAttempts ?? 0),
          delayMs: Number(e.delayMs ?? 0),
          reason: String(e.errorMessage ?? ""),
        });
        break;
      }
      case "auto_retry_end": {
        if (e.success !== true && this.willRetry) {
          // 重试彻底失败：补发 error + turn.completed(error)
          this.sink.emit({ type: "error", scope: "turn", message: String(e.finalError ?? "retry failed") });
          this.emitTurnCompleted(undefined, "error");
        }
        break;
      }
      case "compaction_start":
        this.sink.emit({ type: "compaction.started", trigger: String(e.reason ?? "manual") });
        break;
      case "compaction_end":
        this.sink.emit({
          type: "compaction.completed",
          trigger: String(e.reason ?? "manual"),
          ok: e.aborted !== true && !e.errorMessage,
          ...(e.errorMessage ? { detail: String(e.errorMessage) } : {}),
        });
        break;
      default:
        break; // 其余事件（queue_update/entry_appended/…）对契约无对应
    }
  }

  private emitTurnCompleted(messages: PiAgentMessage[] | undefined, forcedReason?: "error"): void {
    let stopReason: "completed" | "aborted" | "error" = forcedReason ?? "completed";
    let stats: TurnStats | null = null;

    const assistants = (messages ?? []).filter((m) => m.role === "assistant");
    const last = assistants.at(-1) as (PiAgentMessage & { errorMessage?: string }) | undefined;
    if (!forcedReason && last?.stopReason === "aborted") stopReason = "aborted";
    else if (!forcedReason && last?.stopReason === "error") {
      stopReason = "error";
      // 契约 §5.3：turn 级错误先发 error 事件，随后 turn.completed(error)
      this.sink.emit({ type: "error", scope: "turn", message: String(last.errorMessage ?? "model call failed") });
    }

    if (assistants.length > 0) {
      let input = 0;
      let output = 0;
      for (const m of assistants) {
        input += m.usage?.input ?? 0;
        output += m.usage?.output ?? 0;
      }
      stats = {
        durationMs: Date.now() - this.turnStartedAt,
        inputTokens: input,
        outputTokens: output,
        totalTokens: input + output,
      };
    }

    this.sink.emit({ type: "turn.completed", turnId: this.currentTurnId, stopReason, stats });
    this.willRetry = false;
    this.pendingTurns = Math.max(0, this.pendingTurns - 1);
    if (this.pendingTurns === 0) {
      const drained = this.queueDrained;
      this.queueDrained = null;
      drained?.();
    }
  }

  private handleUiRequest(request: PiMessage): void {
    const method = String(request.method ?? "");
    if (method === "notify") return; // 通知类无需应答，契约无对应事件

    const askId = String(request.id);
    const kindMap: Record<string, string> = { confirm: "confirm", select: "select", input: "input", editor: "input" };
    const kind = kindMap[method] ?? "input";
    const payload: Record<string, unknown> = { title: String(request.title ?? "") };
    if (method === "confirm" && request.message) payload.message = request.message;
    if (method === "select") payload.options = request.options ?? [];
    if (method === "input" && request.placeholder) payload.placeholder = request.placeholder;
    if (method === "editor") {
      payload.multiline = true;
      if (request.prefill) payload.prefill = request.prefill;
    }

    const ask: PendingAsk = { askId, kind, payload };
    this.asks.set(askId, ask);
    this.sink.emit({ type: "ask.requested", askId, kind, payload });
  }
}

function modelLabel(model: { provider: string; id: string } | null): string {
  return model ? `${model.provider}/${model.id}` : "";
}

function maskKey(key: string | undefined): string | null {
  if (!key) return null;
  if (key.length <= 8) return "***";
  return `${key.slice(0, 3)}***${key.slice(-4)}`;
}

// ── 注册描述符（PI_ENTRY 存在才可用） ──

export const piRuntime: RuntimeDescriptor = {
  type: "pi",
  displayName: "pi",
  version: "0.1.0",
  capabilities: PI_CAPABILITIES,
  create: (record: SessionRecord, context: RuntimeContext) => new PiInstance(record, context),
};

export function piAvailable(): boolean {
  const entry = process.env.PI_ENTRY;
  return !!entry && existsSync(entry);
}
