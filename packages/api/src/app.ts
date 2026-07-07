import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Context } from 'hono'
import type { AuthPort, AuthSession } from './auth/types.js'
import type { AppConfig } from './config.js'
import type { ConsoleRegistry } from './console/registry.js'
import type { UserRuntimeProvider } from './runtime/types.js'

export interface AppDeps {
  config: Pick<AppConfig, 'authTrustedOrigins' | 'devUserId'>
  auth: AuthPort
  userRuntimeProvider: UserRuntimeProvider
  consoleRegistry: ConsoleRegistry
  fetchImpl?: typeof fetch
}

/**
 * 平台后端 = 鉴权网关 + 容器生命周期。
 *
 * Runtime Contract（容器内 Runtime Host 的全部端点）经 `/api/runtime/*` 通配转发，
 * 平台后端不含契约的端点知识——契约升 minor 时后端零改动
 * （见 runtime-host/docs/platform-consumption-guide.md §1.1）。
 */
export function createApp(deps: AppDeps) {
  const app = new Hono()
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)

  app.use(
    '*',
    cors({
      origin: (origin) => {
        if (!origin) return '*'
        return deps.config.authTrustedOrigins.includes(origin) ? origin : deps.config.authTrustedOrigins[0] ?? origin
      },
      credentials: true,
      allowHeaders: ['content-type', 'authorization', 'last-event-id'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  )

  app.onError((error, c) => {
    console.error(error)
    if (error instanceof ApiHttpError) {
      return c.json(error.payload, error.status)
    }
    return c.json(
      {
        error: {
          code: 'internal_error',
          message: error.message || 'Internal server error',
        },
      },
      500,
    )
  })

  const routes = app
    .get('/api/health', (c) =>
      c.json({
        status: 'ok',
        service: '@oh-my-agent-platform/api',
      }),
    )
    .on(['GET', 'POST'], '/api/auth/*', (c) => deps.auth.handler(c.req.raw))
    .get('/api/me', async (c) => {
      const session = await requireCurrentSession(c, deps.auth)
      return c.json(session)
    })
    .get('/api/user-runtime/status', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      return c.json(await deps.userRuntimeProvider.status(userId))
    })
    .post('/api/user-runtime/start', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      return c.json(await deps.userRuntimeProvider.start(userId))
    })
    .post('/api/user-runtime/ensure', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      return c.json(await deps.userRuntimeProvider.ensure(userId))
    })
    .post('/api/user-runtime/stop', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      return c.json(await deps.userRuntimeProvider.stop(userId))
    })
    .post('/api/user-runtime/restart', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      return c.json(await deps.userRuntimeProvider.restart(userId))
    })
    // ── 控制台注册表（直驱链路的平台侧记账；三层 Runtime→Workspace→Session） ──
    .get('/api/console/workspaces', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      return c.json({ workspaces: deps.consoleRegistry.listWorkspaces(userId) })
    })
    .post('/api/console/workspaces', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      const body = (await c.req.json()) as { name?: string; runtimeType?: string }
      if (!body.runtimeType) {
        throw new ApiHttpError(422, { error: { code: 'invalid_request', message: 'runtimeType is required' } })
      }
      const record = deps.consoleRegistry.createWorkspace(userId, {
        name: body.name?.trim() || `Workspace ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`,
        runtimeType: body.runtimeType,
      })
      return c.json(record, 201)
    })
    .delete('/api/console/workspaces/:id', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      deps.consoleRegistry.removeWorkspace(c.req.param('id'), userId)
      return c.json({ deleted: true })
    })
    .get('/api/console/sessions', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      return c.json({ sessions: deps.consoleRegistry.listSessions(userId) })
    })
    .post('/api/console/sessions', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      const body = (await c.req.json()) as { workspaceId?: string; name?: string }
      if (!body.workspaceId) {
        throw new ApiHttpError(422, { error: { code: 'invalid_request', message: 'workspaceId is required' } })
      }
      const workspace = deps.consoleRegistry.getWorkspace(body.workspaceId, userId)
      if (!workspace) throw new ApiHttpError(404, { error: { code: 'not_found', message: 'workspace not found' } })
      // Session 继承 Workspace 的 runtimeType（沿用契约期规定）
      const record = deps.consoleRegistry.createSession(userId, {
        workspaceId: workspace.id,
        name: body.name?.trim() || `会话 ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`,
        runtimeType: workspace.runtimeType,
      })
      return c.json(record, 201)
    })
    .patch('/api/console/sessions/:id', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      const body = (await c.req.json()) as { name?: string; handle?: string }
      const record = deps.consoleRegistry.updateSession(c.req.param('id'), userId, body)
      if (!record) throw new ApiHttpError(404, { error: { code: 'not_found', message: 'console session not found' } })
      return c.json(record)
    })
    .delete('/api/console/sessions/:id', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)
      deps.consoleRegistry.removeSession(c.req.param('id'), userId)
      return c.json({ deleted: true })
    })
    // ── Runtime Contract 通配转发（唯一的 runtime 路由，永不再改） ──
    .all('/api/runtime/*', async (c) => {
      const userId = await requireCurrentUserId(c, deps.auth)

      const url = new URL(c.req.url)
      const path = url.pathname.replace(/^\/api\/runtime/, '') || '/'

      // 平台红线：.runtime/（Host 私有状态）不对用户文件操作暴露
      guardFilesQuery(path, url.searchParams)

      const runtime = await deps.userRuntimeProvider.ensure(userId)
      if (!runtime.endpoint) {
        throw new ApiHttpError(503, {
          error: { code: 'runtime_starting', message: 'User Runtime endpoint is not ready yet.' },
        })
      }

      const headers = new Headers()
      const contentType = c.req.header('content-type')
      if (contentType) headers.set('content-type', contentType)
      const lastEventId = c.req.header('last-event-id')
      if (lastEventId) headers.set('last-event-id', lastEventId)

      const method = c.req.method
      const hasBody = method !== 'GET' && method !== 'HEAD'
      const body = hasBody ? await c.req.arrayBuffer() : undefined
      if (body && body.byteLength > 0) guardFilesBody(path, body)

      const upstream = await fetchImpl(`${runtime.endpoint.replace(/\/$/, '')}${path}${url.search}`, {
        method,
        headers,
        ...(body && body.byteLength > 0 ? { body } : {}),
      })

      const responseHeaders = new Headers(upstream.headers)
      responseHeaders.delete('content-length')
      responseHeaders.delete('content-encoding')
      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      })
    })

  return routes
}

type HonoContext = Context

async function requireCurrentSession(c: HonoContext, auth: AuthPort): Promise<AuthSession> {
  const session = await auth.getSession(c.req.raw)
  if (!session) {
    throw new ApiHttpError(401, {
      error: {
        code: 'unauthorized',
        message: '请先登录。',
      },
    })
  }
  return session
}

async function requireCurrentUserId(c: HonoContext, auth: AuthPort): Promise<string> {
  return (await requireCurrentSession(c, auth)).userId
}

function isRuntimePrivatePath(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false
  const normalized = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return normalized === '.runtime' || normalized.startsWith('.runtime/')
}

function guardFilesQuery(path: string, searchParams: URLSearchParams): void {
  if (!path.startsWith('/files')) return
  if (isRuntimePrivatePath(searchParams.get('path'))) {
    throw new ApiHttpError(403, {
      error: { code: 'forbidden', message: 'Platform runtime metadata is not exposed in the file manager.' },
    })
  }
}

function guardFilesBody(path: string, body: ArrayBuffer): void {
  if (!path.startsWith('/files')) return
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { path?: unknown }
    if (isRuntimePrivatePath(parsed?.path)) {
      throw new ApiHttpError(403, {
        error: { code: 'forbidden', message: 'Platform runtime metadata is not exposed in the file manager.' },
      })
    }
  } catch (error) {
    if (error instanceof ApiHttpError) throw error
    // 非 JSON body（如未来的二进制上传）不做内容检查
  }
}

class ApiHttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 503,
    readonly payload: { error: { code: string; message: string } },
  ) {
    super(payload.error.message)
  }
}

export type AppType = ReturnType<typeof createApp>
