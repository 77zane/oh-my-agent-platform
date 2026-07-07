import type { RuntimeHostInfo } from './runtime-contract.js'
import type { Transport } from './transport.js'

export class RuntimeHostContractClient {
  constructor(private readonly transport: Transport) {}

  info(): Promise<RuntimeHostInfo> {
    return this.transport.get('/api/runtime/info')
  }
}
