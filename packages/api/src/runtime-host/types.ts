export interface RuntimeCapabilities {
  streamingDeltas?: boolean
  reasoning?: boolean
  tools?: boolean
  toolApproval?: boolean
  alwaysApprove?: boolean
  followUpQueue?: boolean
  steer?: boolean
  compaction?: boolean
  rollback?: boolean
  sessionTree?: boolean
  skills?: boolean
  mcp?: boolean
  modelSwitch?: boolean
  providerSwitch?: boolean
  reconnect?: boolean
  attachments?: boolean
  [key: string]: boolean | undefined
}

export interface RuntimeDescriptor {
  type: string
  displayName: string
  version: string
  capabilities: RuntimeCapabilities
}

export interface RuntimeHostInfo {
  contractVersion: string
  host: {
    version: string
    features?: string[]
  }
  runtimes: RuntimeDescriptor[]
}

export interface RuntimeHostErrorBody {
  error: {
    code: string
    message: string
  }
}
