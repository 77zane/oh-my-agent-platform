/**
 * Runtime Host 入口：用户容器内的常驻守护进程。
 *
 * 环境变量：
 * - USER_RUNTIME_PORT：监听端口（默认 7070）
 * - USER_RUNTIME_ROOT：用户卷根目录（默认 /home/agent；本机开发可指向任意目录）
 * - AGENT_CORE_ENTRY：agent-core 入口 js（容器内用构建产物；缺省用仓库内 tsx 源码）
 * - HOST_IDLE_REAP_MS：空闲实例回收阈值（默认 10 分钟）
 */

import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { InstancePool } from "./instances.ts";
import { createHostApp } from "./server.ts";
import { HostStore } from "./store.ts";

const PORT = Number(process.env.USER_RUNTIME_PORT || 7070);
const ROOT =
  process.env.USER_RUNTIME_ROOT ||
  (process.platform === "win32" ? path.join(os.homedir(), ".agent-host") : "/home/agent");

for (const dir of ["workspaces", "uploads", "downloads", ".runtime"]) {
  mkdirSync(path.join(ROOT, dir), { recursive: true });
}

const store = new HostStore(ROOT);
const pool = new InstancePool(store);
const app = createHostApp(store, pool);

const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`[host] runtime host listening on ${info.port}, root=${ROOT}`);
});

async function shutdown(): Promise<void> {
  console.log("[host] shutting down");
  server.close();
  await pool.disposeAll();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
