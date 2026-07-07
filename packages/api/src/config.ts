export interface AppConfig {
  host: string
  port: number
  devUserId: string
  authBaseUrl: string
  authDatabasePath: string
  authSecret: string
  authTrustedOrigins: string[]
  requireEmailVerification: boolean
  userRuntimeImage: string
  userRuntimePort: number
  userRuntimeNetwork: string
}

export function loadConfig(): AppConfig {
  const host = process.env.HOST || '127.0.0.1'
  const port = Number.parseInt(process.env.PORT || '4000', 10)
  const authBaseUrl = process.env.BETTER_AUTH_URL || 'http://127.0.0.1:5173'

  return {
    host,
    port,
    devUserId: process.env.DEV_USER_ID || process.env.DEMO_USER_ID || 'dev-user',
    authBaseUrl,
    authDatabasePath: process.env.AUTH_DATABASE_PATH || '.data/auth.sqlite',
    authSecret:
      process.env.BETTER_AUTH_SECRET ||
      'local-dev-secret-change-me-local-dev-secret',
    authTrustedOrigins: parseTrustedOrigins(process.env.TRUSTED_ORIGINS, [
      authBaseUrl,
      `http://${host}:${port}`,
      'http://127.0.0.1:5173',
    ]),
    requireEmailVerification: process.env.REQUIRE_EMAIL_VERIFICATION === 'true',
    userRuntimeImage:
      process.env.USER_RUNTIME_IMAGE || process.env.AGENT_CORE_IMAGE || 'agent-core:dev',
    userRuntimePort: Number.parseInt(
      process.env.USER_RUNTIME_PORT || process.env.AGENT_CORE_PORT || '7070',
      10,
    ),
    userRuntimeNetwork: process.env.USER_RUNTIME_NETWORK || 'agent-core-net',
  }
}

function parseTrustedOrigins(raw: string | undefined, fallback: string[]): string[] {
  const origins = (raw ? raw.split(',') : fallback)
    .map((origin) => origin.trim())
    .filter(Boolean)
  return [...new Set(origins)]
}
