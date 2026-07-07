/**
 * 指令通道（契约 v1.5 §4.7）：控制面自描述清单 + 通用调用。
 * 注册表是指令元数据的唯一事实源（消费方不得手抄，见 docs/design-command-channel.md）；
 * 执行器与专用端点语义严格等价——共享的操作逻辑抽在本文件，server.ts 路由与指令
 * 执行器调同一份。
 */

import { z } from "zod";
import { ContractError, type Capabilities, type SessionConfig, type SessionRecord, type SessionUiState } from "./contract.ts";
import type { InstancePool } from "./instances.ts";
import type { HostStore } from "./store.ts";

// ── 描述符 ──

export interface CommandParam {
  name: string;
  type: "string" | "boolean" | "enum";
  required: boolean;
  description?: string;
  /** type = enum 时的可选值 */
  values?: string[];
}

export interface CommandDescriptor {
  name: string;
  description: string;
  /** 对应能力键；缺省 = 无门控，所有 runtime 可用 */
  capability?: keyof Capabilities;
  /** 位置有序；消费方按序解析输入参数，最后一个 string 参数吸收剩余输入 */
  params: CommandParam[];
}

export const COMMANDS: CommandDescriptor[] = [
  {
    name: "compact",
    description: "压缩会话上下文",
    capability: "compaction",
    params: [{ name: "instructions", type: "string", required: false, description: "压缩说明（可选）" }],
  },
  {
    name: "rollback",
    description: "回滚会话到指定节点",
    capability: "rollback",
    params: [{ name: "nodeId", type: "string", required: false, description: "目标节点 id；省略 = 回滚到空会话" }],
  },
  {
    name: "fork",
    description: "从指定节点分叉出新会话",
    capability: "fork",
    params: [{ name: "nodeId", type: "string", required: false, description: "分叉点节点 id；省略 = 当前叶" }],
  },
  {
    name: "tree",
    description: "查看会话树",
    capability: "sessionTree",
    params: [],
  },
  {
    name: "model",
    description: "切换模型",
    capability: "modelSwitch",
    params: [{ name: "model", type: "string", required: true, description: "模型 ID" }],
  },
  {
    name: "provider",
    description: "配置供应商凭据与模型",
    capability: "providerSwitch",
    params: [
      { name: "protocol", type: "enum", required: false, values: ["openai-compatible", "anthropic", "gateway"], description: "协议，缺省 openai-compatible" },
      { name: "baseURL", type: "string", required: true },
      { name: "apiKey", type: "string", required: true },
      { name: "model", type: "string", required: false, description: "顺带切换的模型 ID（可选）" },
    ],
  },
  {
    name: "thinking",
    description: "调节推理强度",
    capability: "thinkingLevel",
    params: [{ name: "level", type: "enum", required: true, values: ["off", "low", "medium", "high"] }],
  },
  {
    name: "auto-compaction",
    description: "开关自动压缩",
    capability: "autoCompaction",
    params: [{ name: "enabled", type: "boolean", required: true }],
  },
  {
    name: "auto-retry",
    description: "开关自动重试",
    capability: "autoRetry",
    params: [{ name: "enabled", type: "boolean", required: true }],
  },
  {
    name: "bash",
    description: "容器内直接执行 shell 命令（不经模型）",
    capability: "bash",
    params: [{ name: "command", type: "string", required: true, description: "要执行的命令" }],
  },
  {
    name: "export-html",
    description: "把会话导出为 HTML 文件",
    capability: "exportHtml",
    params: [],
  },
  {
    name: "steering-mode",
    description: "调整 steer 插队时机模式",
    capability: "steeringMode",
    params: [{ name: "mode", type: "enum", required: true, values: ["all", "one-at-a-time"] }],
  },
  {
    name: "follow-up-mode",
    description: "调整 follow-up 排队行为模式",
    capability: "followUpMode",
    params: [{ name: "mode", type: "enum", required: true, values: ["all", "one-at-a-time"] }],
  },
  {
    name: "rename",
    description: "重命名当前会话",
    params: [{ name: "name", type: "string", required: true, description: "新名称" }],
  },
  {
    name: "stats",
    description: "查看 token 用量",
    params: [],
  },
];

/** 按 runtime 能力矩阵预过滤（契约 §4.7：能力未声明的指令不出现在应答中） */
export function listCommands(capabilities: Capabilities): CommandDescriptor[] {
  return COMMANDS.filter((cmd) => !cmd.capability || capabilities[cmd.capability] === true);
}

// ── 共享操作逻辑（专用端点与指令执行器共用，保证语义等价）──

export function sessionView(pool: InstancePool, record: SessionRecord): Record<string, unknown> {
  const entry = pool.peek(record.sessionId);
  const state: SessionUiState = entry ? (entry.instance.dead ? "dead" : entry.instance.state()) : "idle";
  return {
    sessionId: record.sessionId,
    workspaceId: record.workspaceId,
    runtimeType: record.runtimeType,
    title: record.title ?? null,
    model: record.model ?? null,
    state,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** PUT config 的完整语义（busy 守卫 + setConfig + 持久化合并） */
export async function putConfig(
  store: HostStore,
  pool: InstancePool,
  record: SessionRecord,
  config: SessionConfig,
): Promise<unknown> {
  if (Object.keys(config).length === 0) throw new ContractError(422, "invalid_request", "empty config");
  const entry = await pool.ensure(record);
  if (entry.instance.busy) throw new ContractError(409, "busy", "cannot change config while busy");
  const result = await entry.instance.setConfig(config);
  store.updateSession(record.sessionId, {
    ...((result as { model?: string }).model ? { model: (result as { model?: string }).model } : {}),
    config: { ...record.config, ...config },
  });
  return result;
}

/** POST fork 的完整语义（能力守卫 + runtime fork + 新会话记录） */
export async function forkSession(
  store: HostStore,
  pool: InstancePool,
  record: SessionRecord,
  nodeId: string | null,
): Promise<Record<string, unknown>> {
  const entry = await pool.ensure(record);
  if (!entry.instance.fork) throw new ContractError(409, "not_supported", "runtime does not support fork");
  const result = await entry.instance.fork(nodeId);
  const forked = store.createSession(record.workspaceId);
  store.updateSession(forked.sessionId, {
    runtimeSessionPath: result.runtimeSessionPath,
    ...(record.config ? { config: record.config } : {}),
    ...(record.model ? { model: record.model } : {}),
  });
  return sessionView(pool, store.getSession(forked.sessionId));
}

// ── 通用调用执行器 ──

const argsSchemas: Record<string, z.ZodType> = {
  compact: z.object({ instructions: z.string().optional() }),
  rollback: z.object({ nodeId: z.string().nullable().optional() }),
  fork: z.object({ nodeId: z.string().nullable().optional() }),
  tree: z.object({}),
  model: z.object({ model: z.string().min(1) }),
  provider: z.object({
    protocol: z.enum(["gateway", "openai-compatible", "anthropic"]).optional(),
    baseURL: z.string().min(1),
    apiKey: z.string().min(1),
    model: z.string().optional(),
  }),
  thinking: z.object({ level: z.enum(["off", "low", "medium", "high"]) }),
  "auto-compaction": z.object({ enabled: z.boolean() }),
  "auto-retry": z.object({ enabled: z.boolean() }),
  bash: z.object({ command: z.string().min(1) }),
  "export-html": z.object({}),
  "steering-mode": z.object({ mode: z.enum(["all", "one-at-a-time"]) }),
  "follow-up-mode": z.object({ mode: z.enum(["all", "one-at-a-time"]) }),
  rename: z.object({ name: z.string().min(1).max(200) }),
  stats: z.object({}),
};

export interface CommandOutcome {
  status: 200 | 201;
  result: unknown;
}

/**
 * 执行一条指令（契约 §4.7 POST /sessions/:id/command）。
 * 未知名 404 unknown_command；能力未声明 409 not_supported；args 校验失败 422。
 */
export async function executeCommand(
  store: HostStore,
  pool: InstancePool,
  record: SessionRecord,
  capabilities: Capabilities,
  name: string,
  rawArgs: unknown,
): Promise<CommandOutcome> {
  const descriptor = COMMANDS.find((cmd) => cmd.name === name);
  if (!descriptor) throw new ContractError(404, "unknown_command", `unknown command: ${name}`);
  if (descriptor.capability && capabilities[descriptor.capability] !== true) {
    throw new ContractError(409, "not_supported", `runtime does not support ${name}`);
  }

  const schema = argsSchemas[name];
  if (!schema) throw new ContractError(404, "unknown_command", `unknown command: ${name}`);
  const parsed = schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    throw new ContractError(422, "invalid_request", `invalid args for ${name}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const args = parsed.data as Record<string, unknown>;

  switch (name) {
    case "compact": {
      const entry = await pool.ensure(record);
      if (entry.instance.busy) throw new ContractError(409, "busy", "cannot compact while busy");
      const compacted = await entry.instance.compact(args.instructions as string | undefined);
      return { status: 200, result: { compacted } };
    }
    case "rollback": {
      const entry = await pool.ensure(record);
      if (entry.instance.busy) throw new ContractError(409, "busy", "cannot rollback while busy");
      if (!entry.instance.rollback) throw new ContractError(409, "not_supported", "runtime does not support rollback");
      const nodeId = (args.nodeId ?? null) as string | null;
      await entry.instance.rollback(nodeId);
      return { status: 200, result: { rolledBack: true, nodeId } };
    }
    case "fork":
      return { status: 201, result: await forkSession(store, pool, record, (args.nodeId ?? null) as string | null) };
    case "tree": {
      const entry = await pool.ensure(record);
      return { status: 200, result: await entry.instance.tree() };
    }
    case "model":
      return { status: 200, result: await putConfig(store, pool, record, { model: args.model as string }) };
    case "provider": {
      const provider = {
        protocol: (args.protocol ?? "openai-compatible") as "gateway" | "openai-compatible" | "anthropic",
        baseURL: args.baseURL as string,
        apiKey: args.apiKey as string,
      };
      const config: SessionConfig = { provider, ...(args.model ? { model: args.model as string } : {}) };
      return { status: 200, result: await putConfig(store, pool, record, config) };
    }
    case "thinking":
      return { status: 200, result: await putConfig(store, pool, record, { thinkingLevel: args.level as SessionConfig["thinkingLevel"] }) };
    case "auto-compaction":
      return { status: 200, result: await putConfig(store, pool, record, { autoCompaction: args.enabled as boolean }) };
    case "auto-retry":
      return { status: 200, result: await putConfig(store, pool, record, { autoRetry: args.enabled as boolean }) };
    case "bash": {
      const entry = await pool.ensure(record);
      if (!entry.instance.bash) throw new ContractError(409, "not_supported", "runtime does not support bash");
      return { status: 200, result: await entry.instance.bash(args.command as string) };
    }
    case "export-html": {
      const entry = await pool.ensure(record);
      if (!entry.instance.exportHtml) throw new ContractError(409, "not_supported", "runtime does not support export-html");
      return { status: 200, result: await entry.instance.exportHtml() };
    }
    case "steering-mode": {
      const entry = await pool.ensure(record);
      if (!entry.instance.setSteeringMode) throw new ContractError(409, "not_supported", "runtime does not support steering-mode");
      await entry.instance.setSteeringMode(args.mode as "all" | "one-at-a-time");
      return { status: 200, result: { mode: args.mode } };
    }
    case "follow-up-mode": {
      const entry = await pool.ensure(record);
      if (!entry.instance.setFollowUpMode) throw new ContractError(409, "not_supported", "runtime does not support follow-up-mode");
      await entry.instance.setFollowUpMode(args.mode as "all" | "one-at-a-time");
      return { status: 200, result: { mode: args.mode } };
    }
    case "rename": {
      store.updateSession(record.sessionId, { title: args.name as string });
      return { status: 200, result: sessionView(pool, store.getSession(record.sessionId)) };
    }
    case "stats": {
      const entry = await pool.ensure(record);
      const stats = (await entry.instance.stats()) as { turnCount: number; usage: unknown };
      return { status: 200, result: { turnCount: stats.turnCount, usage: stats.usage } };
    }
    default:
      throw new ContractError(404, "unknown_command", `unknown command: ${name}`);
  }
}
