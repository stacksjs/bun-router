import type { SessionData, SessionStore } from '../types/core'

interface StoredSession {
  data: SessionData
  expiresAt: number
}

/**
 * In-memory session store.
 * Fast but data is lost on server restart.
 * Suitable for development or single-process deployments.
 */
export class MemorySessionStore implements SessionStore<SessionData> {
  private sessions = new Map<string, StoredSession>()
  private cleanupInterval: ReturnType<typeof setInterval> | null = null

  constructor(private defaultTtl: number = 86400, private maxSessions: number = 100_000) {
    // Run cleanup every 5 minutes (unref so it does not keep the process alive)
    this.cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000)
    this.cleanupInterval.unref?.()
  }

  async get(sid: string): Promise<SessionData | null> {
    const stored = this.sessions.get(sid)
    if (!stored) return null

    if (Date.now() > stored.expiresAt) {
      this.sessions.delete(sid)
      return null
    }

    // Refresh LRU ordering on access
    this.sessions.delete(sid)
    this.sessions.set(sid, stored)

    return structuredClone(stored.data)
  }

  async set(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const expiresAt = Date.now() + (ttl ?? this.defaultTtl) * 1000
    if (this.sessions.has(sid)) {
      this.sessions.delete(sid)
    }
    else if (this.sessions.size >= this.maxSessions) {
      this.cleanup()
      while (this.sessions.size >= this.maxSessions) {
        const oldestKey = this.sessions.keys().next().value
        if (oldestKey === undefined)
          break
        this.sessions.delete(oldestKey)
      }
    }
    this.sessions.set(sid, { data: structuredClone(session), expiresAt })
  }

  async destroy(sid: string): Promise<void> {
    this.sessions.delete(sid)
  }

  async touch(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const stored = this.sessions.get(sid)
    if (stored) {
      stored.expiresAt = Date.now() + (ttl ?? this.defaultTtl) * 1000
      stored.data = structuredClone(session)
    }
  }

  async all(): Promise<Record<string, SessionData>> {
    const result: Record<string, SessionData> = {}
    const now = Date.now()

    for (const [sid, stored] of this.sessions) {
      if (now <= stored.expiresAt) {
        result[sid] = structuredClone(stored.data)
      }
    }

    return result
  }

  async length(): Promise<number> {
    this.cleanup()
    return this.sessions.size
  }

  async clear(): Promise<void> {
    this.sessions.clear()
  }

  private cleanup(): void {
    const now = Date.now()
    for (const [sid, stored] of this.sessions) {
      if (now > stored.expiresAt) {
        this.sessions.delete(sid)
      }
    }
  }

  dispose(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }
    this.sessions.clear()
  }
}
