import type { SessionData, SessionStore } from '../types/core'

/**
 * Minimal database adapter interface for session storage.
 * Implement this with your ORM (Kysely, Drizzle, etc.).
 */
export interface SessionDatabaseAdapter {
  findSession(sid: string): Promise<{ payload: string, last_activity: number } | null>
  upsertSession(sid: string, payload: string, lastActivity: number): Promise<void>
  deleteSession(sid: string): Promise<void>
  getAllSessions(): Promise<Array<{ id: string, payload: string, last_activity: number }>>
  deleteExpiredSessions(maxAge: number): Promise<void>
  countSessions(): Promise<number>
  clearAllSessions(): Promise<void>
}

/**
 * Database-backed session store.
 * Persists sessions in a database table.
 *
 * Expected table schema:
 * ```sql
 * CREATE TABLE sessions (
 *   id VARCHAR(255) PRIMARY KEY,
 *   user_id INTEGER NULL,
 *   ip_address VARCHAR(45) NULL,
 *   user_agent TEXT NULL,
 *   payload TEXT NOT NULL,
 *   last_activity INTEGER NOT NULL
 * );
 * ```
 */
export class DatabaseSessionStore implements SessionStore<SessionData> {
  private cleanupInterval: ReturnType<typeof setInterval> | null = null

  constructor(
    private adapter: SessionDatabaseAdapter,
    private defaultTtl: number = 86400,
  ) {
    // Cleanup expired sessions every 30 minutes (unref so it does not block exit)
    this.cleanupInterval = setInterval(() => {
      const maxAge = Date.now() - this.defaultTtl * 1000
      void Promise.resolve(this.adapter.deleteExpiredSessions(maxAge)).catch(() => {})
    }, 30 * 60 * 1000)
    this.cleanupInterval.unref?.()
  }

  async get(sid: string): Promise<SessionData | null> {
    const record = await this.adapter.findSession(sid)
    if (!record) return null

    const now = Date.now()
    try {
      const parsed = JSON.parse(record.payload) as SessionData & { __expiresAt?: number }
      // Honor explicit per-session `__expiresAt` BEFORE `defaultTtl` so long-lived sessions
      // (e.g. remember-me sessions with ttl > defaultTtl) are not prematurely deleted.
      if (typeof parsed.__expiresAt === 'number') {
        if (now > parsed.__expiresAt) {
          await this.adapter.deleteSession(sid)
          return null
        }
        delete parsed.__expiresAt
        return parsed
      }

      const maxAge = now - this.defaultTtl * 1000
      if (record.last_activity < maxAge) {
        await this.adapter.deleteSession(sid)
        return null
      }
      return parsed
    }
    catch {
      return null
    }
  }

  async set(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const payload = ttl !== undefined
      ? { ...session, __expiresAt: Date.now() + ttl * 1000 }
      : session
    await this.adapter.upsertSession(sid, JSON.stringify(payload), Date.now())
  }

  async destroy(sid: string): Promise<void> {
    await this.adapter.deleteSession(sid)
  }

  async touch(sid: string, session: SessionData, ttl?: number): Promise<void> {
    await this.set(sid, session, ttl)
  }

  async all(): Promise<Record<string, SessionData>> {
    const records = await this.adapter.getAllSessions()
    const result: Record<string, SessionData> = {}
    const now = Date.now()
    const maxAge = now - this.defaultTtl * 1000

    for (const record of records) {
      try {
        const parsed = JSON.parse(record.payload) as SessionData & { __expiresAt?: number }
        if (typeof parsed.__expiresAt === 'number') {
          if (now > parsed.__expiresAt) {
            continue
          }
          delete parsed.__expiresAt
          result[record.id] = parsed
          continue
        }
        if (record.last_activity >= maxAge) {
          result[record.id] = parsed
        }
      }
      catch { /* skip invalid data */ }
    }

    return result
  }

  async length(): Promise<number> {
    return this.adapter.countSessions()
  }

  async clear(): Promise<void> {
    await this.adapter.clearAllSessions()
  }

  dispose(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }
  }
}
