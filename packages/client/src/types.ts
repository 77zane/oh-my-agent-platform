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

export type RuntimeState = UserRuntimeState
export type RuntimeInfo = UserRuntimeInfo

export interface CurrentUser {
  userId: string
  email?: string
  name?: string
}
