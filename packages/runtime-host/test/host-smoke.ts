/**
 * Runtime Host 契约级端到端测试：以平台视角走完整 HTTP 流程。
 *
 * /info → 建 workspace → 建 session → chat（SSE）→ 多轮记忆 →
 * 工具审批（ask.requested → respond）→ 会话状态。
 *
 * 用法：tsx test/host-smoke.ts（需要模型凭据环境变量）
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const PORT = 7171;
const BASE = `http://127.0.0.1:${PORT}`;

const root = mkdtempSync(path.join(os.tmpdir(), "agent-host-smoke-"));

const host = spawn(
  process.execPath,
  [path.join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs"), path.join(projectRoot, "src", "main.ts")],
  {
    cwd: projectRoot,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, USER_RUNTIME_PORT: String(PORT), USER_RUNTIME_ROOT: root },
  },
);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) passed++;
  else failed++;
}

async function waitHealthy(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("host did not become healthy");
}

interface SseEvent {
  type: string;
  [k: string]: unknown;
}

/** 消费 SSE 流；onEvent 返回 "stop" 可提前断开 */
async function readSse(res: Response, onEvent?: (e: SseEvent) => void | "stop"): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  outer: while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
      if (!dataLine) continue;
      const event = JSON.parse(dataLine.slice(5).trim()) as SseEvent;
      events.push(event);
      if (onEvent?.(event) === "stop") {
        await reader.cancel();
        break outer;
      }
    }
  }
  return events;
}

async function main(): Promise<void> {
  await waitHealthy();

  // /info
  const info = (await (await fetch(`${BASE}/info`)).json()) as {
    contractVersion: string;
    runtimes: Array<{ type: string; capabilities: Record<string, boolean> }>;
  };
  check("info: contractVersion 1.6", info.contractVersion === "1.6");
  const infoHost = (info as unknown as { host: { features?: string[] } }).host;
  check("info: host features include files", infoHost.features?.includes("files") ?? false);
  check("info: agent-core runtime declared", info.runtimes.some((r) => r.type === "agent-core"));
  check("info: capabilities include toolApproval", info.runtimes[0]!.capabilities.toolApproval === true);

  // workspace
  const wsRes = await fetch(`${BASE}/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "smoke-ws", runtimeType: "agent-core" }),
  });
  const ws = (await wsRes.json()) as { workspaceId: string };
  check("workspace created (201)", wsRes.status === 201 && !!ws.workspaceId);

  const badWs = await fetch(`${BASE}/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "x", runtimeType: "no-such-runtime" }),
  });
  check("unknown runtimeType rejected (422)", badWs.status === 422);

  // session（无 runtimeType 参数，继承自 workspace）
  const sessionRes = await fetch(`${BASE}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId: ws.workspaceId }),
  });
  const session = (await sessionRes.json()) as { sessionId: string; runtimeType: string };
  check("session created, runtime inherited", sessionRes.status === 201 && session.runtimeType === "agent-core");

  // chat 第一轮
  const chat1 = await fetch(`${BASE}/sessions/${session.sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Remember the codeword HOST_OK_77. Confirm briefly, no tool calls." }),
  });
  check("chat responds with SSE", chat1.headers.get("content-type")?.includes("text/event-stream") ?? false);
  const events1 = await readSse(chat1);
  const types1 = events1.map((e) => e.type);
  check("turn.started emitted", types1.includes("turn.started"));
  check(
    "user message item synthesized in stream",
    events1.some(
      (e) =>
        e.type === "item.completed" &&
        (e.item as { kind: string; role: string }).kind === "message" &&
        (e.item as { role: string }).role === "user",
    ),
  );
  check("item.delta streamed", types1.includes("item.delta"));
  check(
    "message item completed",
    events1.some((e) => e.type === "item.completed" && (e.item as { kind: string }).kind === "message"),
  );
  const turnEnd1 = events1.find((e) => e.type === "turn.completed") as { stopReason: string; stats: { totalTokens: number } | null } | undefined;
  check("turn.completed(completed) with stats", turnEnd1?.stopReason === "completed" && (turnEnd1?.stats?.totalTokens ?? 0) > 0);

  // chat 第二轮：记忆 + 工具审批
  const chat2 = await fetch(`${BASE}/sessions/${session.sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Use the bash tool to run exactly: echo CODEWORD_IS_$(echo HOST_OK_77). Then report the output.",
    }),
  });

  let askSeen = false;
  let toolCompleted = false;
  const events2 = await readSse(chat2, (e) => {
    if (e.type === "ask.requested" && e.kind === "tool_approval") {
      askSeen = true;
      // 扮演平台：批准
      void fetch(`${BASE}/sessions/${session.sessionId}/respond`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ askId: e.askId, approved: true }),
      });
    }
    if (e.type === "item.completed" && (e.item as { kind: string }).kind === "tool_call") {
      const item = e.item as { status: string; content: Array<{ type: string; output?: string }> };
      if (item.status === "completed" && item.content.some((p) => p.type === "tool_result" && p.output?.includes("HOST_OK_77"))) {
        toolCompleted = true;
      }
    }
  });
  check("ask.requested (tool approval) emitted", askSeen);
  check("ask.resolved emitted", events2.some((e) => e.type === "ask.resolved"));
  check("tool_call item completed with result", toolCompleted);
  check("turn 2 completed", events2.some((e) => e.type === "turn.completed" && e.stopReason === "completed"));

  // 历史回放
  const itemsRes = (await (await fetch(`${BASE}/sessions/${session.sessionId}/items`)).json()) as {
    items: Array<{ itemId: string; kind: string; role: string; content: Array<{ type: string; text?: string; output?: string }> }>;
    hasMore: boolean;
  };
  const hasUserCodeword = itemsRes.items.some(
    (i) => i.kind === "message" && i.role === "user" && i.content.some((p) => p.text?.includes("HOST_OK_77")),
  );
  const hasToolItem = itemsRes.items.some((i) => i.kind === "tool_call");
  check("items replay includes user message", hasUserCodeword);
  check("items replay includes tool_call item", hasToolItem);
  check("items replay not paginated (hasMore false)", itemsRes.hasMore === false);

  // 分页 cursor 稳定性：after 第一个 item 应少一条且 id 不变
  const firstId = itemsRes.items[0]!.itemId;
  const page2 = (await (await fetch(`${BASE}/sessions/${session.sessionId}/items?after=${firstId}`)).json()) as {
    items: Array<{ itemId: string }>;
  };
  check(
    "items pagination cursor stable",
    page2.items.length === itemsRes.items.length - 1 && page2.items[0]!.itemId === itemsRes.items[1]!.itemId,
  );

  // 状态与列表
  const list = (await (await fetch(`${BASE}/sessions?workspaceId=${ws.workspaceId}`)).json()) as {
    sessions: Array<{ sessionId: string; state: string }>;
  };
  check("session listed idle after turns", list.sessions[0]?.state === "idle");

  // reconnect：空闲会话应 204（无流可接）
  const reconnectIdle = await fetch(`${BASE}/sessions/${session.sessionId}/reconnect`, { method: "POST" });
  check("reconnect on idle session returns 204", reconnectIdle.status === 204);

  const notFound = await fetch(`${BASE}/sessions/nope/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "x" }),
  });
  check("unknown session 404", notFound.status === 404);

  // ── v1.3：改名 / fork 门控 ──

  const patchRes = await fetch(`${BASE}/sessions/${session.sessionId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "smoke 改名" }),
  });
  const patched = (await patchRes.json()) as { title: string | null };
  check("PATCH session title", patchRes.status === 200 && patched.title === "smoke 改名");

  const forkRes = await fetch(`${BASE}/sessions/${session.sessionId}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const forkBody = (await forkRes.json()) as { error?: { code: string } };
  check("fork gated by capability (agent-core → 409 not_supported)", forkRes.status === 409 && forkBody.error?.code === "not_supported");

  // ── tree 形状（契约 §4.3：nodes/kind，防适配器透传私有形状） ──

  const treeRes = (await (await fetch(`${BASE}/sessions/${session.sessionId}/tree`)).json()) as {
    nodes?: Array<{ id: string; kind: string; onActivePath: boolean }>;
    leafId?: string | null;
  };
  check(
    "tree: contract shape (nodes[].kind + leafId)",
    Array.isArray(treeRes.nodes) &&
      treeRes.nodes.length > 0 &&
      treeRes.nodes.every((n) => typeof n.kind === "string") &&
      treeRes.leafId !== undefined,
  );

  // ── v1.4：config 读写 / abort scope ──

  const cfg1 = (await (await fetch(`${BASE}/sessions/${session.sessionId}/config`)).json()) as {
    model: string;
    autoCompaction?: boolean;
    autoRetry?: boolean;
  };
  check("GET config: model + toggles present", !!cfg1.model && cfg1.autoCompaction === true && cfg1.autoRetry === true);

  const putToggle = await fetch(`${BASE}/sessions/${session.sessionId}/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ autoCompaction: false }),
  });
  const cfg2 = (await (await fetch(`${BASE}/sessions/${session.sessionId}/config`)).json()) as {
    autoCompaction?: boolean;
    autoRetry?: boolean;
  };
  check(
    "PUT config toggle roundtrip (autoCompaction=false)",
    putToggle.status === 200 && cfg2.autoCompaction === false && cfg2.autoRetry === true,
  );

  const abortRetry = await fetch(`${BASE}/sessions/${session.sessionId}/abort`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "retry" }),
  });
  check("abort scope=retry accepted", abortRetry.status === 200);

  // ── Skill 清单与模型列表（契约 v1.2 §4.5）──

  const skillsRes = (await (await fetch(`${BASE}/sessions/${session.sessionId}/skills`)).json()) as {
    skills: Array<{ name: string; description: string }>;
  };
  check("skills: returns array", Array.isArray(skillsRes.skills));

  const modelsRes = (await (await fetch(`${BASE}/sessions/${session.sessionId}/models`)).json()) as {
    models: Array<{ id: string }>;
  };
  check(
    "models: provider-aware list includes current model",
    Array.isArray(modelsRes.models) &&
      modelsRes.models.length > 0 &&
      modelsRes.models.every((m) => typeof m.id === "string") &&
      modelsRes.models.some((m) => m.id.includes("deepseek")),
  );

  // ── 指令通道（契约 v1.5 §4.7）──

  const cmdList = (await (await fetch(`${BASE}/sessions/${session.sessionId}/commands`)).json()) as {
    commands: Array<{ name: string; description: string; params: Array<{ name: string; type: string; required: boolean }> }>;
  };
  const cmdNames = cmdList.commands.map((cmd) => cmd.name);
  check(
    "commands: pre-filtered list (agent-core has rollback, no fork)",
    cmdNames.includes("rollback") && cmdNames.includes("provider") && !cmdNames.includes("fork") && !cmdNames.includes("thinking"),
  );
  check(
    "commands: v1.6 pi-only commands filtered out for agent-core",
    !cmdNames.includes("bash") && !cmdNames.includes("export-html") && !cmdNames.includes("steering-mode"),
  );
  check(
    "commands: descriptors carry params schema",
    cmdList.commands.every((cmd) => Array.isArray(cmd.params)) &&
      cmdList.commands.find((cmd) => cmd.name === "model")?.params[0]?.required === true,
  );

  const cmdRename = await fetch(`${BASE}/sessions/${session.sessionId}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "rename", args: { name: "指令通道改名" } }),
  });
  const cmdRenamed = (await cmdRename.json()) as { result?: { title?: string } };
  check("command: rename executes (200, result=session view)", cmdRename.status === 200 && cmdRenamed.result?.title === "指令通道改名");

  const cmdStats = await fetch(`${BASE}/sessions/${session.sessionId}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "stats" }),
  });
  const cmdStatsBody = (await cmdStats.json()) as { result?: { turnCount?: number } };
  const statsDirect = (await (await fetch(`${BASE}/sessions/${session.sessionId}/stats`)).json()) as { turnCount: number };
  check("command: stats equivalent to GET stats", cmdStats.status === 200 && cmdStatsBody.result?.turnCount === statsDirect.turnCount);

  const cmdUnknown = await fetch(`${BASE}/sessions/${session.sessionId}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "no-such-command" }),
  });
  const cmdUnknownBody = (await cmdUnknown.json()) as { error?: { code: string } };
  check("command: unknown name → 404 unknown_command", cmdUnknown.status === 404 && cmdUnknownBody.error?.code === "unknown_command");

  const cmdGated = await fetch(`${BASE}/sessions/${session.sessionId}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "fork" }),
  });
  const cmdGatedBody = (await cmdGated.json()) as { error?: { code: string } };
  check("command: gated name → 409 not_supported (agent-core fork)", cmdGated.status === 409 && cmdGatedBody.error?.code === "not_supported");

  const cmdBadArgs = await fetch(`${BASE}/sessions/${session.sessionId}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "model", args: {} }),
  });
  const cmdBadArgsBody = (await cmdBadArgs.json()) as { error?: { code: string } };
  check("command: invalid args → 422 invalid_request", cmdBadArgs.status === 422 && cmdBadArgsBody.error?.code === "invalid_request");

  // ── Files API（契约 v1.1 §7.1）──

  const json = (path: string, method: string, body?: unknown) =>
    fetch(`${BASE}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const folderRes = await json("/files/folder", "POST", { path: "uploads/smoke-dir" });
  check("files: folder created (201)", folderRes.status === 201 && ((await folderRes.json()) as { type: string }).type === "directory");

  const content = Buffer.from("hello files v1.1\n").toString("base64");
  const uploadRes = await json("/files/upload", "POST", { path: "uploads/smoke-dir", name: "hello.txt", contentBase64: content });
  const uploaded = (await uploadRes.json()) as { name: string; type: string; size: number };
  check("files: upload (201, file entry)", uploadRes.status === 201 && uploaded.type === "file" && uploaded.size > 0);

  const listRes = (await (await fetch(`${BASE}/files?path=uploads/smoke-dir`)).json()) as {
    path: string;
    items: Array<{ name: string; type: string }>;
  };
  check("files: list shows uploaded file", listRes.items.some((i) => i.name === "hello.txt" && i.type === "file"));

  const dl = await fetch(`${BASE}/files/download?path=uploads/smoke-dir/hello.txt`);
  check("files: download roundtrip", dl.status === 200 && (await dl.text()) === "hello files v1.1\n");

  const dlMissing = await fetch(`${BASE}/files/download?path=uploads/nope.txt`);
  check("files: download missing → 404 file_not_found", dlMissing.status === 404);

  const renameRes = await json("/files/rename", "PUT", { path: "uploads/smoke-dir/hello.txt", name: "renamed.txt" });
  check("files: rename", renameRes.status === 200 && ((await renameRes.json()) as { name: string }).name === "renamed.txt");

  const escape = await fetch(`${BASE}/files?path=..%2F..%2Fetc`);
  check("files: path escape rejected (422)", escape.status === 422);

  const rootDelete = await fetch(`${BASE}/files?path=`, { method: "DELETE" });
  check("files: delete root rejected (422)", rootDelete.status === 422);

  const delRes = (await (await fetch(`${BASE}/files?path=uploads/smoke-dir`, { method: "DELETE" })).json()) as { deleted: boolean };
  const delAgain = (await (await fetch(`${BASE}/files?path=uploads/smoke-dir`, { method: "DELETE" })).json()) as { deleted: boolean };
  check("files: recursive delete then idempotent false", delRes.deleted === true && delAgain.deleted === false);
}

main()
  .catch((error) => {
    console.error("HOST SMOKE ERROR:", error);
    failed++;
  })
  .finally(async () => {
    host.kill();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      host.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await new Promise((r) => setTimeout(r, 500));
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Windows 上子进程句柄释放偶有延迟，残留临时目录无碍
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  });
