import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { betterAuth, type BetterAuthOptions } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import Database from 'better-sqlite3'
import type { AppConfig } from '../config.js'
import type { AuthPort, AuthSession } from './types.js'

type BetterAuthInstance = ReturnType<typeof betterAuth>

export async function createBetterAuthPort(config: AppConfig): Promise<AuthPort> {
  const databasePath = resolve(config.authDatabasePath)
  mkdirSync(dirname(databasePath), { recursive: true })

  const database = new Database(databasePath)
  database.pragma('journal_mode = WAL')

  const options = createBetterAuthOptions(database, config)
  await (await getMigrations(options)).runMigrations()

  return new BetterAuthPort(betterAuth(options))
}

function createBetterAuthOptions(
  database: Database.Database,
  config: AppConfig,
): BetterAuthOptions {
  return {
    database,
    secret: config.authSecret,
    baseURL: config.authBaseUrl,
    trustedOrigins: config.authTrustedOrigins,
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: config.requireEmailVerification,
    },
  }
}

class BetterAuthPort implements AuthPort {
  constructor(private readonly auth: BetterAuthInstance) {}

  async getSession(request: Request): Promise<AuthSession | null> {
    const result = await this.auth.api.getSession({
      headers: request.headers,
    })

    if (!result) return null
    return {
      userId: result.user.id,
      email: result.user.email,
      name: result.user.name,
    }
  }

  handler(request: Request): Promise<Response> {
    return this.auth.handler(request)
  }
}
