import type { UserRuntimeProvider } from '../runtime/types.js'
import type { RuntimeHostErrorBody, RuntimeHostInfo } from './types.js'

export interface RuntimeHostClientOptions {
  userRuntimeProvider: UserRuntimeProvider
  fetchImpl?: typeof fetch
}

export interface RuntimeHostRequestOptions {
  method?: string
  body?: unknown
  headers?: HeadersInit
}

export class RuntimeHostHttpError extends Error {
  readonly status: number
  readonly payload: RuntimeHostErrorBody

  constructor(status: number, payload: RuntimeHostErrorBody) {
    super(payload.error.message)
    this.name = 'RuntimeHostHttpError'
    this.status = status
    this.payload = payload
  }
}

export class RuntimeHostClient {
  private readonly userRuntimeProvider: UserRuntimeProvider
  private readonly fetchImpl: typeof fetch

  constructor(options: RuntimeHostClientOptions) {
    this.userRuntimeProvider = options.userRuntimeProvider
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  }

  async info(userId: string): Promise<RuntimeHostInfo> {
    const info = await this.json<RuntimeHostInfo>(userId, '/info')
    const major = info.contractVersion.split('.')[0]
    if (major !== '1') {
      throw new RuntimeHostHttpError(502, {
        error: {
          code: 'contract_version_unsupported',
          message: `Unsupported Runtime Host contract version: ${info.contractVersion}`,
        },
      })
    }
    return info
  }

  async json<T>(userId: string, path: string, options: RuntimeHostRequestOptions = {}): Promise<T> {
    const response = await this.request(userId, path, options)
    const payload = await response.json().catch(() => undefined)

    if (!response.ok) {
      throw new RuntimeHostHttpError(response.status, normalizeErrorBody(payload, response.status))
    }

    return payload as T
  }

  async request(
    userId: string,
    path: string,
    options: RuntimeHostRequestOptions = {},
  ): Promise<Response> {
    const endpoint = await this.endpointFor(userId)
    const headers = new Headers(options.headers)
    let body: string | undefined

    if (options.body !== undefined) {
      headers.set('content-type', 'application/json; charset=utf-8')
      body = JSON.stringify(options.body)
    }

    return this.fetchImpl(`${endpoint}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body,
    })
  }

  private async endpointFor(userId: string): Promise<string> {
    const runtime = await this.userRuntimeProvider.ensure(userId)
    if (!runtime.endpoint) {
      throw new RuntimeHostHttpError(503, {
        error: {
          code: 'runtime_starting',
          message: 'User Runtime endpoint is not ready yet.',
        },
      })
    }
    return runtime.endpoint.replace(/\/$/, '')
  }
}

function normalizeErrorBody(payload: unknown, status: number): RuntimeHostErrorBody {
  if (isRuntimeHostErrorBody(payload)) return payload
  return {
    error: {
      code: status === 404 ? 'not_found' : 'runtime_error',
      message: `Runtime Host request failed with status ${status}`,
    },
  }
}

function isRuntimeHostErrorBody(value: unknown): value is RuntimeHostErrorBody {
  if (!value || typeof value !== 'object') return false
  const error = (value as { error?: unknown }).error
  if (!error || typeof error !== 'object') return false
  return (
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  )
}
