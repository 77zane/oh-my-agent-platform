import { PlatformAuthClient } from './auth.js'
import { AgentCoreRegistryClient } from './agent-cores.js'
import { UserRuntimeClient } from './user-runtime.js'
import { RuntimeFilesClient } from './files.js'
import { RuntimeHostContractClient } from './runtime-host.js'
import { SessionClient } from './sessions.js'
import type { RawRequestOptions, Transport } from './transport.js'
import { WorkspaceClient } from './workspaces.js'
import type { CurrentUser } from './types.js'

export type {
  CurrentUser,
  RuntimeInfo,
  RuntimeState,
  UserRuntimeInfo,
  UserRuntimeState,
} from './types.js'
export type * from './runtime-contract.js'
export { AgentCoreRegistryClient } from './agent-cores.js'
export type { AgentCoreDescriptor } from './agent-cores.js'
export { PlatformAuthClient } from './auth.js'
export type { AuthSession, SignInInput, SignUpInput } from './auth.js'
export { RuntimeFilesClient } from './files.js'
export type { RuntimeFileEntry, RuntimeFileList, RuntimeFileUpload } from './files.js'
export { RuntimeClient } from './runtime.js'
export { RuntimeHostContractClient } from './runtime-host.js'
export { SessionClient } from './sessions.js'
export { UserRuntimeClient } from './user-runtime.js'
export { WorkspaceClient } from './workspaces.js'
export { commandUsage, parseCommandArgs, parseSlashInput } from './slash.js'
export type { ParsedCommandArgs } from './slash.js'

export interface AgentPlatformClientOptions {
  baseUrl?: string
  userId?: string
  fetchImpl?: typeof fetch
}

export class AgentPlatformClient {
  readonly auth: PlatformAuthClient
  readonly agentCores: AgentCoreRegistryClient
  readonly userRuntime: UserRuntimeClient
  readonly runtime: UserRuntimeClient
  readonly runtimeHost: RuntimeHostContractClient
  readonly files: RuntimeFilesClient
  readonly workspaces: WorkspaceClient
  readonly sessions: SessionClient
  private readonly baseUrl: string
  private readonly userId?: string
  private readonly fetchImpl: typeof fetch

  constructor(options: AgentPlatformClientOptions = {}) {
    this.baseUrl = options.baseUrl?.replace(/\/$/, '') ?? ''
    this.userId = options.userId
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.auth = new PlatformAuthClient({
      baseUrl: this.baseUrl,
      fetchImpl: this.fetchImpl,
    })
    const transport: Transport = {
      get: <T>(path: string) => this.request<T>(path),
      post: <T>(path: string, body?: unknown) => this.request<T>(path, { method: 'POST', body }),
      put: <T>(path: string, body?: unknown) => this.request<T>(path, { method: 'PUT', body }),
      delete: <T>(path: string) => this.request<T>(path, { method: 'DELETE' }),
      raw: (path: string, requestOptions?: RawRequestOptions) => this.rawRequest(path, requestOptions),
    }
    this.agentCores = new AgentCoreRegistryClient(transport)
    this.userRuntime = new UserRuntimeClient(transport)
    this.runtime = this.userRuntime
    this.runtimeHost = new RuntimeHostContractClient(transport)
    this.files = new RuntimeFilesClient(transport)
    this.workspaces = new WorkspaceClient(transport)
    this.sessions = new SessionClient(transport)
  }

  me(): Promise<CurrentUser> {
    return this.request('/api/me')
  }

  private async request<T>(
    path: string,
    options: {
      method?: string
      body?: unknown
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {}
    let body: string | undefined

    if (this.userId) {
      headers['x-user-id'] = this.userId
    }

    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body,
      credentials: 'include',
    })

    const payload = await response.json().catch(() => undefined)
    if (!response.ok) {
      throw new Error(payload?.error?.message || payload?.error || `Request failed: ${response.status}`)
    }
    return payload as T
  }

  private async rawRequest(
    path: string,
    options: RawRequestOptions = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
    }
    let body: string | undefined

    if (this.userId) {
      headers['x-user-id'] = this.userId
    }

    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }

    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body,
      credentials: 'include',
    })
  }
}

export function createAgentPlatformClient(
  options: AgentPlatformClientOptions = {},
): AgentPlatformClient {
  return new AgentPlatformClient(options)
}

export type AgentComputerClientOptions = AgentPlatformClientOptions
export { AgentPlatformClient as AgentComputerClient }
export const createAgentComputerClient = createAgentPlatformClient
