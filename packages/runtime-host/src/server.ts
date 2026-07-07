/**
 * Runtime Host 的 HTTP 层：实现 Runtime Contract v1.1 的全部端点。
 * 见 docs/runtime-contract-v1.md。
 */

import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import "./adapters/index.ts"; // 注册全部 runtime 适配器
import { registerBridgeRoutes } from "./bridge.ts";
import { executeCommand, forkSession, listCommands, putConfig, sessionView as makeSessionView } from "./commands.ts";
import { CONTRACT_VERSION, ContractError, type SessionRecord } from "./contract.ts";
import { createFolder, deleteFile, listFiles, renameFile, resolveDownload, uploadFile } from "./files.ts";
import { InstancePool } from "./instances.ts";
import { getRuntime, listRuntimes } from "./runtimes.ts";
import type { HostStore } from "./store.ts";

const HOST_VERSION = "0.1.0";

const createWorkspaceSchema = z.object({ name: z.string().min(1), runtimeType: z.string().min(1) });
const createSessionSchema = z.object({ workspaceId: z.string().min(1), config: z.record(z.string(), z.unknown()).optional() });
const chatSchema = z.object({ message: z.string().min(1), mode: z.enum(["auto", "steer"]).optional() });
const respondSchema = z.object({
  askId: z.string().min(1),
  approved: z.boolean().optional(),
  always: z.boolean().optional(),
  reason: z.string().optional(),
  value: z.string().nullable().optional(),
});
const configSchema = z.object({
  model: z.string().optional(),
  provider: z
    .object({
      protocol: z.enum(["gateway", "openai-compatible", "anthropic"]),
      baseURL: z.string().optional(),
      apiKey: z.string().optional(),
      name: z.string().optional(),
    })
    .optional(),
  thinkingLevel: z.enum(["off", "low", "medium", "high"]).optional(),
  autoCompaction: z.boolean().optional(),
  autoRetry: z.boolean().optional(),
});
const abortSchema = z.object({ scope: z.enum(["turn", "retry"]).optional() });
const patchSessionSchema = z.object({ title: z.string().min(1).max(200) });
const forkSchema = z.object({ nodeId: z.string().nullable().optional() });
const rollbackSchema = z.object({ nodeId: z.string().nullable() });
const compactSchema = z.object({ instructions: z.string().optional() });
const commandSchema = z.object({ name: z.string().min(1), args: z.record(z.string(), z.unknown()).optional() });
const folderSchema = z.object({ path: z.string().min(1) });
const uploadSchema = z.object({ path: z.string().optional(), name: z.string().min(1), contentBase64: z.string() });
const renameSchema = z.object({ path: z.string().min(1), name: z.string().min(1) });

export function createHostApp(store: HostStore, pool: InstancePool): Hono {
  const app = new Hono();

  const sessionView = (record: SessionRecord): Record<string, unknown> => makeSessionView(pool, record);

  app.onError((error, c) => {
    if (error instanceof ContractError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.status as 404);
    }
    return c.json({ error: { code: "runtime_error", message: error.message } }, 500);
  });

  // ── 发现 ──

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.get("/info", (c) =>
    c.json({
      contractVersion: CONTRACT_VERSION,
      host: { version: HOST_VERSION, features: ["files"] },
      runtimes: listRuntimes().map(({ type, displayName, version, capabilities }) => ({
        type,
        displayName,
        version,
        capabilities,
      })),
    }),
  );

  // ── Files（契约 v1.1 §7.1）──

  app.get("/files", (c) => c.json(listFiles(store.root, c.req.query("path") ?? "")));

  app.get("/files/download", (c) => {
    const target = resolveDownload(store.root, c.req.query("path") ?? "");
    const body = Readable.toWeb(createReadStream(target)) as ReadableStream;
    return c.body(body, 200, { "content-type": "application/octet-stream" });
  });

  app.post("/files/folder", async (c) => {
    const body = folderSchema.parse(await c.req.json());
    return c.json(createFolder(store.root, body.path), 201);
  });

  app.post("/files/upload", async (c) => {
    const body = uploadSchema.parse(await c.req.json());
    return c.json(uploadFile(store.root, body), 201);
  });

  app.put("/files/rename", async (c) => {
    const body = renameSchema.parse(await c.req.json());
    return c.json(renameFile(store.root, body.path, body.name));
  });

  app.delete("/files", (c) => c.json(deleteFile(store.root, c.req.query("path") ?? "")));

  // ── Workspace ──

  app.post("/workspaces", async (c) => {
    const body = createWorkspaceSchema.parse(await c.req.json());
    if (!getRuntime(body.runtimeType)) {
      throw new ContractError(422, "invalid_request", `unknown runtimeType: ${body.runtimeType}`);
    }
    return c.json(store.createWorkspace(body.name, body.runtimeType), 201);
  });

  app.get("/workspaces", (c) => {
    const workspaces = store.listWorkspaces(c.req.query("runtimeType")).map((w) => ({
      ...w,
      sessionCount: store.listSessions(w.workspaceId).length,
    }));
    return c.json({ workspaces });
  });

  app.get("/workspaces/:id", (c) => {
    const workspace = store.getWorkspace(c.req.param("id"));
    return c.json({ ...workspace, sessionCount: store.listSessions(workspace.workspaceId).length });
  });

  app.delete("/workspaces/:id", async (c) => {
    const id = c.req.param("id");
    const force = c.req.query("force") === "true";
    for (const session of store.listSessions(id)) await pool.drop(session.sessionId);
    store.deleteWorkspace(id, force);
    return c.json({ deleted: true });
  });

  // ── Session ──

  app.post("/sessions", async (c) => {
    const body = createSessionSchema.parse(await c.req.json());
    const record = store.createSession(body.workspaceId);
    if (body.config) store.updateSession(record.sessionId, { config: body.config });
    return c.json(sessionView(store.getSession(record.sessionId)), 201);
  });

  app.get("/sessions", (c) => {
    const sessions = store.listSessions(c.req.query("workspaceId")).map(sessionView);
    return c.json({ sessions });
  });

  app.get("/sessions/:id", (c) => c.json(sessionView(store.getSession(c.req.param("id")))));

  app.patch("/sessions/:id", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = patchSessionSchema.parse(await c.req.json());
    store.updateSession(record.sessionId, { title: body.title });
    return c.json(sessionView(store.getSession(record.sessionId)));
  });

  app.delete("/sessions/:id", async (c) => {
    const id = c.req.param("id");
    store.getSession(id);
    await pool.drop(id);
    store.deleteSession(id);
    return c.json({ deleted: true });
  });

  // ── Chat（SSE）──

  app.post("/sessions/:id/chat", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = chatSchema.parse(await c.req.json());

    const entry = await pool.ensure(record);

    if (entry.instance.busy) {
      if (body.mode === "steer") {
        // 转向：注入进行中的 turn，不产生新 turn（契约 §5.1，能力门控 steer）
        if (!entry.instance.steer) throw new ContractError(409, "not_supported", "runtime does not support steer");
        await entry.instance.steer(body.message);
        store.updateSession(record.sessionId, {});
        return c.json({ steered: true }, 202);
      }
      // 排队：事件走当前已打开的流
      const { position } = await entry.instance.chat(body.message);
      store.updateSession(record.sessionId, {});
      return c.json({ queued: true, position }, 202);
    }

    store.updateSession(record.sessionId, {});
    return streamSSE(c, async (stream) => {
      // 先挂 writer 再发 prompt，保证 turn 开头的事件不漏
      const generation = entry.sink.attach(async (seq, event) => {
        await stream.writeSSE({ id: String(seq), event: event.type, data: JSON.stringify(event) });
      });

      const heartbeat = setInterval(() => void stream.write(": ping\n\n").catch(() => {}), 15_000);
      c.req.raw.signal.addEventListener("abort", () => entry.sink.detach(generation));

      try {
        await entry.instance.chat(body.message);
        await entry.instance.waitQueueDrained();
        await entry.sink.flush(); // 尾帧写完再关流
      } finally {
        clearInterval(heartbeat);
        entry.sink.detach(generation);
      }
    });
  });

  // ── 控制 ──

  app.post("/sessions/:id/abort", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = abortSchema.parse(await c.req.json().catch(() => ({})));
    const entry = pool.peek(record.sessionId);
    const aborted = entry ? await entry.instance.abort(body.scope ?? "turn") : false;
    return c.json({ aborted });
  });

  app.post("/sessions/:id/respond", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = respondSchema.parse(await c.req.json());
    const entry = pool.peek(record.sessionId);
    if (!entry) throw new ContractError(409, "ask_not_pending", "no runtime instance");
    entry.instance.respond(body.askId, {
      approved: body.approved,
      always: body.always,
      reason: body.reason,
      ...(body.value !== undefined ? { value: body.value } : {}),
    });
    return c.json({});
  });

  app.get("/sessions/:id/pending-asks", (c) => {
    const record = store.getSession(c.req.param("id"));
    const entry = pool.peek(record.sessionId);
    return c.json({ asks: entry ? entry.instance.pendingAsks() : [] });
  });

  // ── 重连 ──

  app.post("/sessions/:id/reconnect", (c) => {
    const record = store.getSession(c.req.param("id"));
    const entry = pool.peek(record.sessionId);
    if (!entry || !entry.instance.busy) {
      if (!entry || entry.instance.pendingAsks().length === 0) {
        return c.body(null, 204);
      }
    }

    const lastEventId = Number(c.req.header("Last-Event-ID") || 0);

    return streamSSE(c, async (stream) => {
      for (const { seq, event } of entry!.sink.replay(lastEventId)) {
        await stream.writeSSE({ id: String(seq), event: event.type, data: JSON.stringify(event) });
      }
      const generation = entry!.sink.attach(async (seq, event) => {
        await stream.writeSSE({ id: String(seq), event: event.type, data: JSON.stringify(event) });
      });
      const heartbeat = setInterval(() => void stream.write(": ping\n\n").catch(() => {}), 15_000);
      c.req.raw.signal.addEventListener("abort", () => entry!.sink.detach(generation));
      try {
        await entry!.instance.waitQueueDrained();
        await entry!.sink.flush();
      } finally {
        clearInterval(heartbeat);
        entry!.sink.detach(generation);
      }
    });
  });

  // ── 会话操作 ──

  app.get("/sessions/:id/config", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const entry = await pool.ensure(record);
    return c.json(await entry.instance.getConfig());
  });

  app.put("/sessions/:id/config", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = configSchema.parse(await c.req.json());
    // 完整语义（busy 守卫 + setConfig + 持久化合并）在 commands.ts，与指令通道共用
    return c.json(await putConfig(store, pool, record, body));
  });

  app.post("/sessions/:id/compact", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = compactSchema.parse(await c.req.json().catch(() => ({})));
    const entry = await pool.ensure(record);
    if (entry.instance.busy) throw new ContractError(409, "busy", "cannot compact while busy");
    const compacted = await entry.instance.compact(body.instructions);
    return c.json({ compacted });
  });

  app.post("/sessions/:id/fork", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = forkSchema.parse(await c.req.json().catch(() => ({})));
    // 完整语义在 commands.ts，与指令通道共用
    return c.json(await forkSession(store, pool, record, body.nodeId ?? null), 201);
  });

  app.post("/sessions/:id/rollback", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = rollbackSchema.parse(await c.req.json());
    const entry = await pool.ensure(record);
    if (entry.instance.busy) throw new ContractError(409, "busy", "cannot rollback while busy");
    if (!entry.instance.rollback) throw new ContractError(409, "not_supported", "runtime does not support rollback");
    await entry.instance.rollback(body.nodeId);
    return c.json({ rolledBack: true, nodeId: body.nodeId });
  });

  app.get("/sessions/:id/items", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const after = c.req.query("after");
    const limit = Math.min(Math.max(Number(c.req.query("limit") || 200), 1), 1000);

    const entry = await pool.ensure(record);
    const all = await entry.instance.items();

    let start = 0;
    if (after) {
      const idx = all.findIndex((i) => i.itemId === after);
      start = idx >= 0 ? idx + 1 : 0;
    }
    const page = all.slice(start, start + limit);
    return c.json({ items: page, hasMore: start + limit < all.length });
  });

  app.get("/sessions/:id/tree", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const entry = await pool.ensure(record);
    return c.json(await entry.instance.tree());
  });

  app.get("/sessions/:id/stats", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const entry = await pool.ensure(record);
    const stats = (await entry.instance.stats()) as { turnCount: number; usage: unknown };
    return c.json({ turnCount: stats.turnCount, usage: stats.usage });
  });

  // ── Skill 清单与模型列表（契约 v1.2）──

  app.get("/sessions/:id/skills", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const entry = await pool.ensure(record);
    return c.json(await entry.instance.skills());
  });

  app.get("/sessions/:id/models", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const entry = await pool.ensure(record);
    return c.json(await entry.instance.models());
  });

  // ── 指令通道（契约 v1.5 §4.7）──

  app.get("/sessions/:id/commands", (c) => {
    const record = store.getSession(c.req.param("id"));
    const runtime = getRuntime(record.runtimeType);
    if (!runtime) throw new ContractError(409, "not_supported", `runtime ${record.runtimeType} has no adapter`);
    // 按会话 runtime 的能力矩阵预过滤：消费方拿到即可用
    return c.json({ commands: listCommands(runtime.capabilities) });
  });

  app.post("/sessions/:id/command", async (c) => {
    const record = store.getSession(c.req.param("id"));
    const body = commandSchema.parse(await c.req.json());
    const runtime = getRuntime(record.runtimeType);
    if (!runtime) throw new ContractError(409, "not_supported", `runtime ${record.runtimeType} has no adapter`);
    const outcome = await executeCommand(store, pool, record, runtime.capabilities, body.name, body.args);
    return c.json({ result: outcome.result }, outcome.status);
  });

  // ── 直通桥（与契约通道并存；见 bridge.ts 头注释）──

  registerBridgeRoutes(app, store);

  return app;
}
