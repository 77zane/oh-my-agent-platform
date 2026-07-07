/**
 * 控制台注册表（直驱架构的平台侧事实源）。
 *
 * 三层信息架构（沿用契约期的规定）：Runtime → Workspace → Session。
 * - Runtime：runtimeType（pi / agent-core…），不落库，来自可用 runtime；
 * - Workspace：绑定 runtimeType，对应容器卷内一个目录 `workspaces/<id>`；
 * - Session：属于某 Workspace，继承其 runtimeType，持 runtime 私有句柄（pi: sessionPath）。
 *
 * 句柄是 runtime 方言，平台只存不解释——解释归前端 driver。
 */

import { mkdirSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

export interface ConsoleWorkspaceRecord {
  id: string
  userId: string
  name: string
  runtimeType: string
  createdAt: number
}

export interface ConsoleSessionRecord {
  id: string
  userId: string
  workspaceId: string
  name: string
  runtimeType: string
  /** runtime 私有会话句柄（pi 为容器内 sessionPath）；创建后由 driver 回填 */
  handle: string | null
  createdAt: number
  updatedAt: number
}

export class ConsoleRegistry {
  private db: Database.Database

  constructor(dbPath: string) {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    this.db = new Database(dbPath)
    // 建表（不含依赖 workspace_id 的索引，避免老库缺列时报错）
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS console_workspaces (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        runtime_type TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_console_workspaces_user ON console_workspaces(user_id);

      CREATE TABLE IF NOT EXISTS console_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        runtime_type TEXT NOT NULL,
        handle TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_console_sessions_user ON console_sessions(user_id);
    `)
    // 迁移：老库 console_sessions 若无 workspace_id 列则补上（必须先于建 ws 索引）
    const cols = this.db.prepare('PRAGMA table_info(console_sessions)').all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === 'workspace_id')) {
      this.db.exec(`ALTER TABLE console_sessions ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''`)
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_console_sessions_ws ON console_sessions(workspace_id)`)
  }

  // ── Workspace ──

  listWorkspaces(userId: string): ConsoleWorkspaceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM console_workspaces WHERE user_id = ? ORDER BY created_at ASC')
      .all(userId) as Array<Record<string, unknown>>
    return rows.map(rowToWorkspace)
  }

  getWorkspace(id: string, userId: string): ConsoleWorkspaceRecord | null {
    const row = this.db.prepare('SELECT * FROM console_workspaces WHERE id = ? AND user_id = ?').get(id, userId) as
      | Record<string, unknown>
      | undefined
    return row ? rowToWorkspace(row) : null
  }

  createWorkspace(userId: string, input: { name: string; runtimeType: string }): ConsoleWorkspaceRecord {
    const now = Date.now()
    const id = `cw-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    this.db
      .prepare('INSERT INTO console_workspaces (id, user_id, name, runtime_type, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, userId, input.name, input.runtimeType, now)
    return this.getWorkspace(id, userId)!
  }

  removeWorkspace(id: string, userId: string): boolean {
    this.db.prepare('DELETE FROM console_sessions WHERE workspace_id = ? AND user_id = ?').run(id, userId)
    return this.db.prepare('DELETE FROM console_workspaces WHERE id = ? AND user_id = ?').run(id, userId).changes > 0
  }

  // ── Session ──

  listSessions(userId: string): ConsoleSessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM console_sessions WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as Array<Record<string, unknown>>
    return rows.map(rowToSession)
  }

  getSession(id: string, userId: string): ConsoleSessionRecord | null {
    const row = this.db.prepare('SELECT * FROM console_sessions WHERE id = ? AND user_id = ?').get(id, userId) as
      | Record<string, unknown>
      | undefined
    return row ? rowToSession(row) : null
  }

  createSession(userId: string, input: { workspaceId: string; name: string; runtimeType: string }): ConsoleSessionRecord {
    const now = Date.now()
    const id = `cs-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    this.db
      .prepare(
        'INSERT INTO console_sessions (id, user_id, workspace_id, name, runtime_type, handle, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
      )
      .run(id, userId, input.workspaceId, input.name, input.runtimeType, now, now)
    return this.getSession(id, userId)!
  }

  updateSession(id: string, userId: string, patch: { name?: string; handle?: string }): ConsoleSessionRecord | null {
    const existing = this.getSession(id, userId)
    if (!existing) return null
    this.db
      .prepare('UPDATE console_sessions SET name = ?, handle = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run(patch.name ?? existing.name, patch.handle ?? existing.handle, Date.now(), id, userId)
    return this.getSession(id, userId)
  }

  removeSession(id: string, userId: string): boolean {
    return this.db.prepare('DELETE FROM console_sessions WHERE id = ? AND user_id = ?').run(id, userId).changes > 0
  }
}

function rowToWorkspace(row: Record<string, unknown>): ConsoleWorkspaceRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    runtimeType: String(row.runtime_type),
    createdAt: Number(row.created_at),
  }
}

function rowToSession(row: Record<string, unknown>): ConsoleSessionRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    workspaceId: String(row.workspace_id ?? ''),
    name: String(row.name),
    runtimeType: String(row.runtime_type),
    handle: row.handle === null || row.handle === undefined ? null : String(row.handle),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}
