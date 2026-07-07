import type { Workspace } from './runtime-contract.js'
import type { Transport } from './transport.js'

export interface CreateWorkspaceInput {
  name: string
  runtimeType: string
}

export class WorkspaceClient {
  constructor(private readonly transport: Transport) {}

  async list(params: { runtimeType?: string } = {}): Promise<Workspace[]> {
    const search = new URLSearchParams()
    if (params.runtimeType) search.set('runtimeType', params.runtimeType)
    const suffix = search.size ? `?${search.toString()}` : ''
    const payload = await this.transport.get<{ workspaces: Workspace[] }>(`/api/runtime/workspaces${suffix}`)
    return payload.workspaces
  }

  create(input: CreateWorkspaceInput): Promise<Workspace> {
    return this.transport.post('/api/runtime/workspaces', input)
  }

  get(workspaceId: string): Promise<Workspace> {
    return this.transport.get(`/api/runtime/workspaces/${workspaceId}`)
  }

  remove(workspaceId: string, options: { force?: boolean } = {}): Promise<{ deleted: boolean }> {
    const suffix = options.force ? '?force=true' : ''
    return this.transport.delete(`/api/runtime/workspaces/${workspaceId}${suffix}`)
  }
}
