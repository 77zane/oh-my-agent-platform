import { createAuthClient } from 'better-auth/client'

export interface SignUpInput {
  email: string
  password: string
  name: string
  callbackURL?: string
}

export interface SignInInput {
  email: string
  password: string
}

export interface AuthSession {
  session: {
    id: string
    userId: string
    expiresAt: string | Date
  }
  user: {
    id: string
    email: string
    name: string
    emailVerified: boolean
  }
}

export interface AuthClientOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
}

export class PlatformAuthClient {
  private readonly authClient: ReturnType<typeof createAuthClient>

  constructor(options: AuthClientOptions = {}) {
    this.authClient = createAuthClient({
      baseURL: options.baseUrl ?? '',
      ...(options.fetchImpl
        ? { fetchOptions: { customFetchImpl: options.fetchImpl } }
        : {}),
    })
  }

  async signUp(input: SignUpInput): Promise<unknown> {
    const { data, error } = await this.authClient.signUp.email(input)
    if (error) throw authError(error)
    return data
  }

  async signIn(input: SignInInput): Promise<unknown> {
    const { data, error } = await this.authClient.signIn.email(input)
    if (error) throw authError(error)
    return data
  }

  async signOut(): Promise<void> {
    const { error } = await this.authClient.signOut()
    if (error) throw authError(error)
  }

  async getSession(): Promise<AuthSession | null> {
    const { data, error } = await this.authClient.getSession()
    if (error) throw authError(error)
    return data as AuthSession | null
  }
}

function authError(error: { status?: number; message?: string; code?: string }): Error {
  const message = error.message || error.code || `Auth request failed: ${error.status ?? 500}`
  return new Error(message)
}
