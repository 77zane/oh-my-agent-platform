/**
 * pi runtime 契约级端到端测试：平台视角走 HTTP，验证第二个 runtime 接入。
 *
 * 需要：PI_ENTRY 指向 pi 的 rpc-entry.ts（本机默认 ../pi/...），且 pi 本地已配置模型凭据。
 * 用法：tsx test/pi-smoke.ts
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const PORT = 7272;
const BASE = `http://127.0.0.1:${PORT}`;

const piEntry =
  process.env.PI_ENTRY || path.resolve(projectRoot, "..", "pi", "packages", "coding-agent", "src", "rpc-entry.ts");
if (!existsSync(piEntry)) {
  console.log(`SKIP: pi entry not found at ${piEntry}`);
  process.exit(0);
}

const root = mkdtempSync(path.join(os.tmpdir(), "pi-host-smoke-"));

const host = spawn(
  process.execPath,
  [path.join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs"), path.join(projectRoot, "src", "main.ts")],
  {
    cwd: projectRoot,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, USER_RUNTIME_PORT: String(PORT), USER_RUNTIME_ROOT: root, PI_ENTRY: piEntry },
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

async function readSse(res: Response): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
      if (dataLine) events.push(JSON.parse(dataLine.slice(5).trim()) as SseEvent);
    }
  }
  return events;
}

const json = (p: string, method: string, body?: unknown) =>
  fetch(`${BASE}${p}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function main(): Promise<void> {
  await waitHealthy();

  // 发现：pi 出现在 runtimes 且能力声明正确
  const info = (await (await fetch(`${BASE}/info`)).json()) as {
    runtimes: Array<{ type: string; capabilities: Record<string, boolean> }>;
  };
  const pi = info.runtimes.find((r) => r.type === "pi");
  check("info: pi runtime declared", !!pi);
  check(
    "info: pi capabilities (steer/fork true, rollback/toolApproval false)",
    pi?.capabilities.steer === true &&
      pi?.capabilities.fork === true &&
      pi?.capabilities.rollback === false &&
      pi?.capabilities.toolApproval === false,
  );

  // workspace + session（runtime 继承）
  const ws = (await (await json("/workspaces", "POST", { name: "pi-ws", runtimeType: "pi" })).json()) as {
    workspaceId: string;
  };
  const session = (await (
    await json("/sessions", "POST", { workspaceId: ws.workspaceId })
  ).json()) as { sessionId: string; runtimeType: string };
  check("session created with runtimeType=pi", session.runtimeType === "pi");

  // providerSwitch：经契约注入凭据（写 models.json + 重启实例 + set_model）
  const baseURL = process.env.AGENT_CORE_COMPAT_BASE_URL;
  const apiKey = process.env.AGENT_CORE_COMPAT_API_KEY;
  if (baseURL && apiKey) {
    const protocol = process.env.AGENT_CORE_PROTOCOL === "anthropic" ? "anthropic" : "openai-compatible";
    const cfgRes = await json(`/sessions/${session.sessionId}/config`, "PUT", {
      model: process.env.AGENT_CORE_MODEL || "deepseek-v4-flash",
      provider: { protocol, baseURL, apiKey },
    });
    const cfg = (await cfgRes.json()) as { model: string; provider: { apiKey: string | null } };
    check(
      "config: provider injected via models.json, key masked",
      cfgRes.status === 200 && cfg.model.startsWith("custom/") && !!cfg.provider.apiKey?.includes("***"),
    );
  }

  // 对话（真实模型）
  const chat1 = await json(`/sessions/${session.sessionId}/chat`, "POST", {
    message: "Remember the codeword PI_HOST_77. Confirm briefly without using tools.",
  });
  check("chat responds with SSE", chat1.headers.get("content-type")?.includes("text/event-stream") ?? false);
  const events1 = await readSse(chat1);
  const types1 = events1.map((e) => e.type);
  check("turn.started emitted", types1.includes("turn.started"));
  check(
    "user message item in stream",
    events1.some(
      (e) => e.type === "item.completed" && (e.item as { role: string; kind: string }).role === "user",
    ),
  );
  check("item.delta streamed", types1.includes("item.delta"));
  check(
    "assistant item completed",
    events1.some(
      (e) => e.type === "item.completed" && (e.item as { role: string; kind: string }).role === "assistant",
    ),
  );
  const end1 = events1.find((e) => e.type === "turn.completed") as
    | { stopReason: string; stats: { totalTokens: number } | null }
    | undefined;
  check("turn.completed with real token stats", end1?.stopReason === "completed" && (end1?.stats?.totalTokens ?? 0) > 0);

  // 历史回放
  const items = (await (await fetch(`${BASE}/sessions/${session.sessionId}/items`)).json()) as {
    items: Array<{ itemId: string; kind: string; role: string; content: Array<{ text?: string }> }>;
  };
  check(
    "items replay includes user codeword",
    items.items.some((i) => i.role === "user" && i.content.some((p) => p.text?.includes("PI_HOST_77"))),
  );

  // stats / models / skills / tree
  const stats = (await (await fetch(`${BASE}/sessions/${session.sessionId}/stats`)).json()) as {
    turnCount: number;
    usage: { totalTokens: number };
  };
  check("stats: turnCount=1 with usage", stats.turnCount === 1 && stats.usage.totalTokens > 0);

  const models = (await (await fetch(`${BASE}/sessions/${session.sessionId}/models`)).json()) as {
    models: Array<{ id: string }>;
  };
  check("models: registry list non-empty", models.models.length > 0);

  const skills = (await (await fetch(`${BASE}/sessions/${session.sessionId}/skills`)).json()) as {
    skills: Array<{ name: string }>;
  };
  check("skills: returns array (pi commands)", Array.isArray(skills.skills));

  // 指令通道（契约 v1.5 §4.7）：pi 的预过滤清单与 agent-core 互补
  const cmdList = (await (await fetch(`${BASE}/sessions/${session.sessionId}/commands`)).json()) as {
    commands: Array<{ name: string }>;
  };
  const cmdNames = cmdList.commands.map((cmd) => cmd.name);
  check(
    "commands: pre-filtered list (pi has fork+thinking, no rollback)",
    cmdNames.includes("fork") && cmdNames.includes("thinking") && !cmdNames.includes("rollback"),
  );
  check(
    "commands: v1.6 pi commands present (bash/export-html/modes)",
    cmdNames.includes("bash") && cmdNames.includes("export-html") && cmdNames.includes("steering-mode") && cmdNames.includes("follow-up-mode"),
  );

  // v1.6 bash 直通：不经模型，可真执行
  const bashRun = await json(`/sessions/${session.sessionId}/command`, "POST", {
    name: "bash",
    args: { command: "echo PI_BASH_OK_42" },
  });
  const bashBody = (await bashRun.json()) as { result?: { output?: string; exitCode?: number } };
  check(
    "command: bash executes without model (output roundtrip)",
    bashRun.status === 200 && (bashBody.result?.output ?? "").includes("PI_BASH_OK_42") && bashBody.result?.exitCode === 0,
  );

  const modeRun = await json(`/sessions/${session.sessionId}/command`, "POST", {
    name: "steering-mode",
    args: { mode: "one-at-a-time" },
  });
  check("command: steering-mode set", modeRun.status === 200);

  const tree = (await (await fetch(`${BASE}/sessions/${session.sessionId}/tree`)).json()) as {
    nodes: Array<{ id: string; onActivePath: boolean }>;
    leafId: string | null;
  };
  check("tree: nodes with active path + leafId", tree.nodes.length > 0 && !!tree.leafId && tree.nodes.some((n) => n.onActivePath));

  // v1.3：rollback 对 pi 应为 not_supported；fork 应成功
  const rollback = await json(`/sessions/${session.sessionId}/rollback`, "POST", { nodeId: null });
  check("rollback gated (pi → 409 not_supported)", rollback.status === 409);

  const forkRes = await json(`/sessions/${session.sessionId}/fork`, "POST", {});
  const forked = (await forkRes.json()) as { sessionId: string };
  check("fork creates new session (201)", forkRes.status === 201 && !!forked.sessionId && forked.sessionId !== session.sessionId);

  const forkedItems = (await (await fetch(`${BASE}/sessions/${forked.sessionId}/items`)).json()) as {
    items: Array<{ role: string; content: Array<{ text?: string }> }>;
  };
  check(
    "forked session carries history",
    forkedItems.items.some((i) => i.content.some((p) => p.text?.includes("PI_HOST_77"))),
  );

  // 原会话不受 fork 影响：记忆仍在（第二轮对话）
  const chat2 = await json(`/sessions/${session.sessionId}/chat`, "POST", {
    message: "What was the codeword I asked you to remember? Reply with just the codeword.",
  });
  const events2 = await readSse(chat2);
  const answer = events2
    .filter((e) => e.type === "item.completed" && (e.item as { role: string }).role === "assistant")
    .map((e) => JSON.stringify((e.item as { content: unknown }).content))
    .join(" ");
  check("original session memory intact after fork", answer.includes("PI_HOST_77"));
}

main()
  .catch((error) => {
    console.error("PI SMOKE ERROR:", error);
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
    } catch {}
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  });
