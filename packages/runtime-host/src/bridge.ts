/**
 * 直通桥（bridge）：runtime 原生 RPC 的原样 HTTP 化，零语义翻译。
 *
 * 与契约通道并存（strangler 策略，见 docs/design-command-channel.md 讨论记录）：
 * 平台适配层（driver）经此直接驱动 runtime 原生协议——发什么给什么、回什么吐什么。
 * 桥只有传输职责：进程表、NDJSON↔HTTP 转换、事件环形缓冲与 SSE 重放。
 * 语义（会话模型、指令词表、事件解释）全部归平台 driver。
 *
 * 端点（挂在 /bridge 前缀下，与契约端点不冲突）：
 *   POST   /bridge/proc/:key/ensure { runtimeType, args?, cwd?, env? } → 状态
 *   POST   /bridge/proc/:key/call   { ...原样 RPC 命令 }               → 原样回包
 *   GET    /bridge/proc/:key/events  SSE（Last-Event-ID 重放，非 response 行原样进流）
 *   GET    /bridge/proc/:key         → 状态
 *   DELETE /bridge/proc/:key         → 杀进程
 *
 * 回包匹配约定：两个 runtime 的信封一致——请求带 id，回包 { type: "response", id }。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { ContractError } from "./contract.ts";
import type { HostStore } from "./store.ts";

const ensureSchema = z.object({
  runtimeType: z.enum(["agent-core", "pi"]),
  /** 完整启动参数由平台 driver 决定（桥不懂语义） */
  args: z.array(z.string()).optional(),
  /** 相对用户卷根的工作目录 */
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const EVENT_BUFFER_LIMIT = 5_000;
const CALL_TIMEOUT_MS = 120_000;

/** runtimeType → 入口文件环境变量（桥里唯一的 per-runtime 知识：怎么把进程拉起来） */
const ENTRY_ENV: Record<string, string> = {
  "agent-core": "AGENT_CORE_ENTRY",
  pi: "PI_ENTRY",
};

interface ProcEntry {
  runtimeType: string;
  child: ChildProcess;
  alive: boolean;
  exitCode: number | null;
  pending: Map<string, { resolve: (line: string) => void; reject: (e: Error) => void }>;
  counter: number;
  /** 原样事件环形缓冲（非 response 行） */
  events: Array<{ seq: number; line: string }>;
  seq: number;
  listeners: Set<(seq: number, line: string) => void>;
  startedAt: number;
}

export class BridgePool {
  private procs = new Map<string, ProcEntry>();

  constructor(private readonly root: string) {}

  ensure(key: string, input: z.infer<typeof ensureSchema>): ProcEntry {
    const existing = this.procs.get(key);
    if (existing?.alive) return existing;
    if (existing) this.procs.delete(key);

    const entryVar = ENTRY_ENV[input.runtimeType];
    const entryPath = entryVar ? process.env[entryVar] : undefined;
    if (!entryPath) {
      throw new ContractError(409, "not_supported", `${input.runtimeType} entry is not configured (${entryVar})`);
    }

    const cwd = path.resolve(this.root, input.cwd ?? ".");
    if (!cwd.startsWith(path.resolve(this.root))) {
      throw new ContractError(422, "invalid_request", "cwd escapes user root");
    }
    mkdirSync(cwd, { recursive: true });

    // "$ROOT" 占位符替换为用户卷绝对路径（driver 在容器外，不知道容器内路径）
    const sub = (v: string) => v.replaceAll("$ROOT", path.resolve(this.root));
    const args = (input.args ?? []).map(sub);
    const env = input.env
      ? Object.fromEntries(Object.entries(input.env).map(([k, v]) => [k, sub(v)]))
      : undefined;

    const child = spawn(process.execPath, [entryPath, ...args], {
      cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ...env },
    });

    const proc: ProcEntry = {
      runtimeType: input.runtimeType,
      child,
      alive: true,
      exitCode: null,
      pending: new Map(),
      counter: 0,
      events: [],
      seq: 0,
      listeners: new Set(),
      startedAt: Date.now(),
    };

    child.on("exit", (code) => {
      proc.alive = false;
      proc.exitCode = code;
      for (const { reject } of proc.pending.values()) reject(new Error(`${input.runtimeType} exited (${code})`));
      proc.pending.clear();
      // 进程退出也作为一条原样事件进流，driver 据此感知
      this.push(proc, JSON.stringify({ type: "bridge.proc_exit", code }));
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let parsed: { type?: unknown; id?: unknown };
      try {
        parsed = JSON.parse(line) as { type?: unknown; id?: unknown };
      } catch {
        return; // 非 JSON 行丢弃（runtime 不应产出）
      }
      if (parsed.type === "response" && typeof parsed.id === "string") {
        const waiter = proc.pending.get(parsed.id);
        if (waiter) {
          proc.pending.delete(parsed.id);
          waiter.resolve(line);
          return;
        }
      }
      this.push(proc, line);
    });

    this.procs.set(key, proc);
    return proc;
  }

  private push(proc: ProcEntry, line: string): void {
    const seq = ++proc.seq;
    proc.events.push({ seq, line });
    if (proc.events.length > EVENT_BUFFER_LIMIT) proc.events.shift();
    for (const listener of proc.listeners) listener(seq, line);
  }

  get(key: string): ProcEntry {
    const proc = this.procs.get(key);
    if (!proc) throw new ContractError(404, "proc_not_found", `no process for key: ${key}`);
    return proc;
  }

  peek(key: string): ProcEntry | undefined {
    return this.procs.get(key);
  }

  /** 原样转发一条 RPC：桥分配 id、写 stdin、按 id 等回包，原样返回（不解析语义、不判 success） */
  async call(key: string, payload: Record<string, unknown>): Promise<string> {
    const proc = this.get(key);
    if (!proc.alive) throw new ContractError(409, "proc_dead", "process has exited");
    const id = `b${++proc.counter}`;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc.pending.delete(id);
        reject(new ContractError(500, "runtime_error", `call timeout: ${String(payload.type)}`));
      }, CALL_TIMEOUT_MS);
      proc.pending.set(id, {
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      proc.child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }

  async drop(key: string): Promise<void> {
    const proc = this.procs.get(key);
    if (!proc) return;
    this.procs.delete(key);
    if (!proc.alive) return;
    proc.child.stdin?.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.child.kill();
        resolve();
      }, 5_000);
      proc.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  status(key: string): Record<string, unknown> {
    const proc = this.peek(key);
    if (!proc) return { key, state: "missing" };
    return {
      key,
      state: proc.alive ? "running" : "exited",
      runtimeType: proc.runtimeType,
      exitCode: proc.exitCode,
      startedAt: proc.startedAt,
      lastSeq: proc.seq,
    };
  }
}

export function registerBridgeRoutes(app: Hono, store: HostStore): BridgePool {
  const pool = new BridgePool(store.root);

  app.post("/bridge/proc/:key/ensure", async (c) => {
    const body = ensureSchema.parse(await c.req.json());
    pool.ensure(c.req.param("key"), body);
    return c.json(pool.status(c.req.param("key")));
  });

  app.get("/bridge/proc/:key", (c) => c.json(pool.status(c.req.param("key"))));

  app.post("/bridge/proc/:key/call", async (c) => {
    const payload = (await c.req.json()) as Record<string, unknown>;
    if (typeof payload !== "object" || payload === null || typeof payload.type !== "string") {
      throw new ContractError(422, "invalid_request", "payload must be an RPC command object with type");
    }
    const line = await pool.call(c.req.param("key"), payload);
    // 原样回包：不重新序列化，保持 runtime 输出的每一个字节
    return c.newResponse(line, 200, { "content-type": "application/json" });
  });

  app.get("/bridge/proc/:key/events", (c) => {
    const proc = pool.get(c.req.param("key"));
    const lastEventId = Number(c.req.header("Last-Event-ID") || c.req.query("after") || 0);

    return streamSSE(c, async (stream) => {
      for (const { seq, line } of proc.events.filter((e) => e.seq > lastEventId)) {
        await stream.writeSSE({ id: String(seq), event: "raw", data: line });
      }
      let tail = Promise.resolve();
      const listener = (seq: number, line: string) => {
        tail = tail.then(() => stream.writeSSE({ id: String(seq), event: "raw", data: line })).catch(() => {});
      };
      proc.listeners.add(listener);
      const heartbeat = setInterval(() => void stream.write(": ping\n\n").catch(() => {}), 15_000);
      await new Promise<void>((resolve) => {
        c.req.raw.signal.addEventListener("abort", () => resolve());
        // 进程退了、尾帧写完就收流
        if (!proc.alive) resolve();
      });
      clearInterval(heartbeat);
      proc.listeners.delete(listener);
    });
  });

  app.delete("/bridge/proc/:key", async (c) => {
    await pool.drop(c.req.param("key"));
    return c.json({ deleted: true });
  });

  return pool;
}
