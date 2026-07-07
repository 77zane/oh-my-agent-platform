export type UserRuntimeState = 'missing' | 'stopped' | 'starting' | 'running' | 'error'

export interface UserRuntimeInfo {
  userId: string
  containerName: string
  volumeName: string
  image: string
  status: UserRuntimeState
  endpoint?: string
  message?: string
  createdAt?: string
  startedAt?: string
}

export interface UserRuntimeProvider {
  ensure(userId: string): Promise<UserRuntimeInfo>
  start(userId: string): Promise<UserRuntimeInfo>
  stop(userId: string): Promise<UserRuntimeInfo>
  restart(userId: string): Promise<UserRuntimeInfo>
  status(userId: string): Promise<UserRuntimeInfo>
  delete(userId: string): Promise<void>
}

export type RuntimeState = UserRuntimeState
export type RuntimeInfo = UserRuntimeInfo
export type RuntimeProvider = UserRuntimeProvider
