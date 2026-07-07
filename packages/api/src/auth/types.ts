export interface AuthSession {
  userId: string
  email?: string
  name?: string
}

export interface AuthPort {
  getSession(request: Request): Promise<AuthSession | null>
  handler(request: Request): Promise<Response>
}
