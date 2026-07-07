import type { UserRuntimeInfo } from './types.js'
import type { Transport } from './transport.js'

export class UserRuntimeClient {
  constructor(private readonly transport: Transport) {}

  status(): Promise<UserRuntimeInfo> {
    return this.transport.get('/api/user-runtime/status')
  }

  start(): Promise<UserRuntimeInfo> {
    return this.transport.post('/api/user-runtime/start')
  }

  ensure(): Promise<UserRuntimeInfo> {
    return this.transport.post('/api/user-runtime/ensure')
  }

  stop(): Promise<UserRuntimeInfo> {
    return this.transport.post('/api/user-runtime/stop')
  }

  restart(): Promise<UserRuntimeInfo> {
    return this.transport.post('/api/user-runtime/restart')
  }
}
