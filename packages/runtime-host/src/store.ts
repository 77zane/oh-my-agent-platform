/**
 * Host 索引持久化：workspace / session 元数据与绑定关系的事实源。
 * 存于用户卷 .runtime/host/index.json，每次变更同步写盘（数据量小，简单可靠）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ContractError, type SessionRecord, type WorkspaceRecord } from "./contract.ts";

interface IndexFile {
  version: 1;
  workspaces: WorkspaceRecord[];
  sessions: SessionRecord[];
}

export class HostStore {
  private data: IndexFile;
  private readonly indexPath: string;

  constructor(readonly root: string) {
    this.indexPath = path.join(root, ".runtime", "host", "index.json");
    mkdirSync(path.dirname(this.indexPath), { recursive: true });
    if (existsSync(this.indexPath)) {
      this.data = JSON.parse(readFileSync(this.indexPath, "utf8")) as IndexFile;
    } else {
      this.data = { version: 1, workspaces: [], sessions: [] };
    }
  }

  private persist(): void {
    // 写临时文件再原子替换，防止写一半崩溃损坏索引
    const tmp = `${this.indexPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
    renameSync(tmp, this.indexPath);
  }

  // ── Workspace ──

  createWorkspace(name: string, runtimeType: string): WorkspaceRecord {
    const workspaceId = `ws-${randomUUID().slice(0, 8)}`;
    const record: WorkspaceRecord = {
      workspaceId,
      name,
      runtimeType,
      path: path.join("workspaces", workspaceId),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    mkdirSync(path.join(this.root, record.path), { recursive: true });
    this.data.workspaces.push(record);
    this.persist();
    return record;
  }

  listWorkspaces(runtimeType?: string): WorkspaceRecord[] {
    const all = runtimeType
      ? this.data.workspaces.filter((w) => w.runtimeType === runtimeType)
      : this.data.workspaces;
    return [...all].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getWorkspace(id: string): WorkspaceRecord {
    const workspace = this.data.workspaces.find((w) => w.workspaceId === id);
    if (!workspace) throw new ContractError(404, "workspace_not_found", `workspace ${id} not found`);
    return workspace;
  }

  deleteWorkspace(id: string, force: boolean): void {
    this.getWorkspace(id);
    const sessions = this.listSessions(id);
    if (sessions.length > 0 && !force) {
      throw new ContractError(409, "workspace_not_empty", `workspace has ${sessions.length} session(s)`);
    }
    this.data.sessions = this.data.sessions.filter((s) => s.workspaceId !== id);
    this.data.workspaces = this.data.workspaces.filter((w) => w.workspaceId !== id);
    this.persist();
  }

  // ── Session ──

  createSession(workspaceId: string): SessionRecord {
    const workspace = this.getWorkspace(workspaceId);
    const record: SessionRecord = {
      sessionId: `s-${randomUUID().slice(0, 12)}`,
      workspaceId,
      runtimeType: workspace.runtimeType,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.data.sessions.push(record);
    workspace.updatedAt = Date.now();
    this.persist();
    return record;
  }

  listSessions(workspaceId?: string): SessionRecord[] {
    const all = workspaceId
      ? this.data.sessions.filter((s) => s.workspaceId === workspaceId)
      : this.data.sessions;
    return [...all].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSession(id: string): SessionRecord {
    const session = this.data.sessions.find((s) => s.sessionId === id);
    if (!session) throw new ContractError(404, "session_not_found", `session ${id} not found`);
    return session;
  }

  updateSession(id: string, patch: Partial<SessionRecord>): SessionRecord {
    const session = this.getSession(id);
    Object.assign(session, patch, { updatedAt: Date.now() });
    this.persist();
    return session;
  }

  deleteSession(id: string): void {
    this.getSession(id);
    this.data.sessions = this.data.sessions.filter((s) => s.sessionId !== id);
    this.persist();
  }

  workspaceDir(workspace: WorkspaceRecord): string {
    return path.join(this.root, workspace.path);
  }
}
