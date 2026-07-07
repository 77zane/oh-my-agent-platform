import type { RuntimeDescriptor, RuntimeHostInfo } from './runtime-contract.js'
import type { Transport } from './transport.js'

export type AgentCoreDescriptor = RuntimeDescriptor

export class AgentCoreRegistryClient {
  constructor(private readonly transport: Transport) {}

  /** 可用 runtime 清单：直接来自契约 /info（经通配 proxy），后端无专用路由 */
  async list(): Promise<AgentCoreDescriptor[]> {
    const payload = await this.transport.get<RuntimeHostInfo>('/api/runtime/info')
    return payload.runtimes
  }
}
