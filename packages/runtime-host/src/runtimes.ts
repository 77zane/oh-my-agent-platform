/**
 * Runtime 抽象与注册表：Host 与具体 runtime 适配器之间的内部接口。
 *
 * 一个 runtime 适配器 = 一个 RuntimeDescriptor（能力声明 + 实例工厂）。
 * Host（server/instances）只面向本接口编程；新接 runtime 只需实现并注册，
 * 不改 Host 任何代码。注意这是容器内部接口，不是对平台的契约——
 * 对平台的契约见 docs/runtime-contract-v1.md 与 contract.ts。
 */

import type { Capabilities, Item, PendingAsk, SessionConfig, SessionRecord } from "./contract.ts";
import type { SessionSink } from "./sink.ts";

export interface RespondPayload {
  approved?: boolean;
  always?: boolean;
  reason?: string;
  value?: string | null;
}

/** 一个会话对应的 runtime 实例。可选方法 = 能力矩阵里对应键为 false 时可不实现 */
export interface RuntimeInstance {
  readonly dead: boolean;
  readonly busy: boolean;
  state(): "idle" | "busy" | "waiting_ask";
  pendingAsks(): PendingAsk[];

  /** 启动：等就绪、恢复/记录 runtime 会话、重放持久化配置 */
  init(): Promise<{ runtimeSessionPath: string; model: string }>;
  chat(message: string): Promise<{ queued: boolean; position: number }>;
  waitQueueDrained(): Promise<void>;
  /** scope="retry"（v1.4）只取消进行中的重试等待；默认中断整个 turn 与队列 */
  abort(scope?: "turn" | "retry"): Promise<boolean>;
  respond(askId: string, payload: RespondPayload): void;
  setConfig(config: SessionConfig): Promise<{ model: string; provider: unknown }>;
  /** v1.4：当前生效配置（apiKey 脱敏），字段按 runtime 能力裁剪 */
  getConfig(): Promise<Record<string, unknown>>;
  compact(instructions?: string): Promise<boolean>;

  // 能力门控的可选操作
  rollback?(nodeId: string | null): Promise<void>;
  fork?(nodeId: string | null): Promise<{ runtimeSessionPath: string }>;
  steer?(message: string): Promise<void>;
  // v1.6：指令通道扩充的可选操作
  bash?(command: string): Promise<unknown>;
  exportHtml?(): Promise<{ path: string }>;
  setSteeringMode?(mode: "all" | "one-at-a-time"): Promise<void>;
  setFollowUpMode?(mode: "all" | "one-at-a-time"): Promise<void>;

  tree(): Promise<unknown>;
  stats(): Promise<unknown>;
  skills(): Promise<unknown>;
  models(): Promise<unknown>;
  items(): Promise<Item[]>;
  dispose(): Promise<void>;
}

export interface RuntimeContext {
  workspaceDir: string;
  /** runtime 私有状态根：<用户卷>/.runtime/<type>（适配器自行组织子目录） */
  runtimeStateDir: string;
  sink: SessionSink;
}

export interface RuntimeDescriptor {
  type: string;
  displayName: string;
  version: string;
  capabilities: Capabilities;
  create(record: SessionRecord, context: RuntimeContext): RuntimeInstance;
}

const registry = new Map<string, RuntimeDescriptor>();

export function registerRuntime(descriptor: RuntimeDescriptor): void {
  registry.set(descriptor.type, descriptor);
}

export function getRuntime(type: string): RuntimeDescriptor | undefined {
  return registry.get(type);
}

export function listRuntimes(): RuntimeDescriptor[] {
  return [...registry.values()];
}
