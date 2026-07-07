/**
 * 直通桥传输级 smoke：只验证传输行为（进程/转发/事件重放），零语义断言、零模型依赖。
 *
 * ensure 拉起 pi RPC 进程 → call get_state 原样回包 → new_session →
 * events 流收原样事件 → Last-Event-ID 重放 → delete 收尸。
 * 用法：tsx test/bridge-smoke.ts
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const PORT = 7373;
const BASE = `http://127.0.0.1:${PORT}`;

const piEntry =
  process.env.PI_ENTRY || path.resolve(projectRoot, "..", "pi", "packages", "coding-agent", "src", "rpc-entry.ts");
if (!existsSync(piEntry)) {
  console.log(`SKIP: pi entry not found at ${piEntry}`);
  process.exit(0);
}

const root = mkdtempSync(path.join(os.tmpdir(), "bridge-smoke-"));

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

const json = (p: string, method: string, body?: unknown) =>
  fetch(`${BASE}${p}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** 收 SSE 若干毫秒后断开，返回 (seq, data) 列表 */
async function collectEvents(key: string, afterSeq: number, ms: number): Promise<Array<{ seq: number; data: string }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const events: Array<{ seq: number; data: string }> = [];
  try {
    const res = await fetch(`${BASE}/bridge/proc/${key}/events?after=${afterSeq}`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let seq = 0;
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) seq = Number(line.slice(3).trim());
          if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (data) events.push({ seq, data });
      }
    }
  } catch {
    // abort 是预期退出方式
  } finally {
    clearTimeout(timer);
  }
  return events;
}

async function main(): Promise<void> {
  await waitHealthy();
  const KEY = "smoke-proc";

  // ensure：拉起 pi RPC 进程（driver 决定全部参数——桥零语义）
  const sessionsDir = path.join(root, "sessions");
  const ensureRes = await json(`/bridge/proc/${KEY}/ensure`, "POST", {
    runtimeType: "pi",
    args: ["--mode", "rpc", "--session-dir", sessionsDir],
    cwd: ".",
  });
  const ensured = (await ensureRes.json()) as { state: string; runtimeType: string };
  check("ensure: pi proc running", ensureRes.status === 200 && ensured.state === "running" && ensured.runtimeType === "pi");

  // ensure 幂等
  const ensure2 = (await (await json(`/bridge/proc/${KEY}/ensure`, "POST", { runtimeType: "pi" })).json()) as {
    state: string;
  };
  check("ensure: idempotent on running proc", ensure2.state === "running");

  // call：原样回包（get_state 是 pi 原生命令，桥不认识它——这正是测试点）
  const stateRes = await json(`/bridge/proc/${KEY}/call`, "POST", { type: "get_state" });
  const stateBody = (await stateRes.json()) as { type: string; command: string; success: boolean; data?: unknown };
  check(
    "call: raw pi envelope passthrough (type=response, command=get_state)",
    stateRes.status === 200 && stateBody.type === "response" && stateBody.command === "get_state" && stateBody.success === true,
  );

  // call：失败也原样回包（桥不判 success，语义归 driver）
  const badRes = await json(`/bridge/proc/${KEY}/call`, "POST", { type: "fork", entryId: "nonexistent" });
  const badBody = (await badRes.json()) as { type: string; success: boolean };
  check("call: failed command still raw 200 (success=false untouched)", badRes.status === 200 && badBody.type === "response" && badBody.success === false);

  // 触发事件：prompt 会产生 agent 事件流（无凭据会报错，但错误事件也是原样事件——正合适）
  await json(`/bridge/proc/${KEY}/call`, "POST", { type: "prompt", message: "hello" }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1_500));

  const events1 = await collectEvents(KEY, 0, 2_000);
  check("events: raw event lines flow (agent_* events present)", events1.length > 0 && events1.every((e) => e.data.startsWith("{")));

  // Last-Event-ID 重放：跳过已收的，不重复
  const half = Math.ceil(events1.length / 2);
  const lastSeen = events1[half - 1]!.seq;
  const events2 = await collectEvents(KEY, lastSeen, 1_500);
  check(
    "events: replay after seq excludes already-seen",
    events2.every((e) => e.seq > lastSeen),
  );

  // 状态查询
  const status = (await (await fetch(`${BASE}/bridge/proc/${KEY}`)).json()) as { state: string; lastSeq: number };
  check("status: running with event seq", status.state === "running" && status.lastSeq >= events1.length);

  // 未知 key
  const missing = await fetch(`${BASE}/bridge/proc/no-such-key/events`);
  check("unknown key → 404", missing.status === 404);

  // delete 收尸
  const del = await json(`/bridge/proc/${KEY}`, "DELETE");
  check("delete: proc dropped", del.status === 200);
  const gone = (await (await fetch(`${BASE}/bridge/proc/${KEY}`)).json()) as { state: string };
  check("status after delete: missing", gone.state === "missing");
}

main()
  .catch((error) => {
    console.error("BRIDGE SMOKE ERROR:", error);
    failed++;
  })
  .finally(() => {
    host.kill();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {}
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  });
