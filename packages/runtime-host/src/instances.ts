/**
 * 实例池：sessionId → (RuntimeInstance, SessionSink)。
 * 惰性拉起（首次 chat 或需要实例的操作时），空闲超时回收
 * （状态都在盘上，回收无损，下次访问复活）。
 * runtime 类型由会话继承的 runtimeType 决定，经注册表解析（runtimes.ts）。
 */

import path from "node:path";
import { ContractError, type SessionRecord } from "./contract.ts";
import { getRuntime, type RuntimeInstance } from "./runtimes.ts";
import { SessionSink } from "./sink.ts";
import type { HostStore } from "./store.ts";

const IDLE_REAP_MS = Number(process.env.HOST_IDLE_REAP_MS || 10 * 60 * 1000);

interface Entry {
  instance: RuntimeInstance;
  sink: SessionSink;
  lastUsedAt: number;
}

export class InstancePool {
  private entries = new Map<string, Entry>();
  private reaper: ReturnType<typeof setInterval>;

  constructor(private readonly store: HostStore) {
    this.reaper = setInterval(() => void this.reapIdle(), 60_000);
    this.reaper.unref();
  }

  /** 取会话的 sink（无实例也可取——reconnect 需要），没有则创建纯 sink */
  sinkFor(sessionId: string): SessionSink {
    const entry = this.entries.get(sessionId);
    if (entry) return entry.sink;
    const sink = new SessionSink(sessionId);
    return sink;
  }

  peek(sessionId: string): Entry | undefined {
    const entry = this.entries.get(sessionId);
    if (entry) entry.lastUsedAt = Date.now();
    return entry;
  }

  /** 确保实例存在（惰性拉起 + 恢复会话 + 重放配置） */
  async ensure(record: SessionRecord): Promise<Entry> {
    const existing = this.entries.get(record.sessionId);
    if (existing && !existing.instance.dead) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing) this.entries.delete(record.sessionId);

    const runtime = getRuntime(record.runtimeType);
    if (!runtime) {
      throw new ContractError(409, "not_supported", `runtime ${record.runtimeType} has no adapter`);
    }

    const workspace = this.store.getWorkspace(record.workspaceId);
    const sink = existing?.sink ?? new SessionSink(record.sessionId);
    const instance = runtime.create(record, {
      workspaceDir: this.store.workspaceDir(workspace),
      runtimeStateDir: path.join(this.store.root, ".runtime", runtime.type),
      sink,
    });

    const info = await instance.init();
    // 首次拉起时记下 runtime 会话文件路径与模型，供下次复活 resume
    if (!record.runtimeSessionPath && info.runtimeSessionPath) {
      this.store.updateSession(record.sessionId, {
        runtimeSessionPath: info.runtimeSessionPath,
        model: info.model,
      });
    }

    const entry: Entry = { instance, sink, lastUsedAt: Date.now() };
    this.entries.set(record.sessionId, entry);
    return entry;
  }

  async drop(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId);
    await entry.instance.dispose();
  }

  private async reapIdle(): Promise<void> {
    const now = Date.now();
    for (const [sessionId, entry] of this.entries) {
      if (!entry.instance.busy && entry.instance.pendingAsks().length === 0 && now - entry.lastUsedAt > IDLE_REAP_MS) {
        await this.drop(sessionId);
      }
    }
  }

  async disposeAll(): Promise<void> {
    clearInterval(this.reaper);
    await Promise.allSettled([...this.entries.keys()].map((id) => this.drop(id)));
  }
}
