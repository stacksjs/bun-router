import type { SessionData, SessionStore } from '../types/core'

/**
 * Minimal Redis client interface.
 * Compatible with ioredis, node-redis, or any client implementing these methods.
 */
export interface RedisClient {
  get(key: string): Promise<string | null>
  mget?(...keys: any[]): Promise<Array<string | null>>
  set(key: string, value: string, ...args: any[]): Promise<any>
  del(key: string | string[]): Promise<number>
  expire(key: string, seconds: number): Promise<number>
  keys(pattern: string): Promise<string[]>
  scan?(cursor: string | number, ...args: any[]): Promise<[string, string[]] | { cursor: string | number, keys: string[] }>
}

type RedisSetDialect = 'ex-args' | 'ex-obj' | 'set-expire'

/**
 * Redis-backed session store.
 * Ideal for distributed/multi-server deployments.
 * Requires a Redis client to be passed in.
 */
export class RedisSessionStore implements SessionStore<SessionData> {
  private prefix: string
  private detectedDialect?: RedisSetDialect

  constructor(
    private client: RedisClient,
    private defaultTtl: number = 86400,
    prefix: string = 'sess:',
  ) {
    this.prefix = prefix
  }

  private key(sid: string): string {
    return `${this.prefix}${sid}`
  }

  async get(sid: string): Promise<SessionData | null> {
    const data = await this.client.get(this.key(sid))
    if (!data) return null

    try {
      return JSON.parse(data) as SessionData
    }
    catch {
      return null
    }
  }

  private async scanKeys(): Promise<string[]> {
    const pattern = `${this.prefix}*`
    if (typeof this.client.scan === 'function') {
      const collected: string[] = []
      let cursor: string | number = '0'
      do {
        const res = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', 100)
        if (Array.isArray(res)) {
          cursor = String(res[0])
          collected.push(...res[1])
        }
        else {
          cursor = String(res.cursor)
          collected.push(...res.keys)
        }
      } while (cursor !== '0')
      return collected
    }
    return await this.client.keys(pattern)
  }

  private async executeSetWithDialect(dialect: RedisSetDialect, key: string, payload: string, seconds: number): Promise<void> {
    if (dialect === 'ex-args') {
      await this.client.set(key, payload, 'EX', seconds)
    }
    else if (dialect === 'ex-obj') {
      await this.client.set(key, payload, { EX: seconds })
    }
    else {
      await this.client.set(key, payload)
      await this.client.expire(key, seconds)
    }
  }

  async set(sid: string, session: SessionData, ttl?: number): Promise<void> {
    const key = this.key(sid)
    const seconds = ttl ?? this.defaultTtl
    const payload = JSON.stringify(session)

    if (this.detectedDialect) {
      await this.executeSetWithDialect(this.detectedDialect, key, payload, seconds)
      return
    }

    const candidates: RedisSetDialect[] = ['ex-args', 'ex-obj', 'set-expire']
    let lastError: unknown
    for (const dialect of candidates) {
      try {
        await this.executeSetWithDialect(dialect, key, payload, seconds)
        this.detectedDialect = dialect
        return
      }
      catch (err) {
        lastError = err
      }
    }
    throw lastError
  }

  async destroy(sid: string): Promise<void> {
    await this.client.del(this.key(sid))
  }

  async touch(sid: string, session: SessionData, ttl?: number): Promise<void> {
    await this.set(sid, session, ttl)
  }

  async all(): Promise<Record<string, SessionData>> {
    const keys = await this.scanKeys()
    const result: Record<string, SessionData> = {}
    const batchSize = 100

    for (let i = 0; i < keys.length; i += batchSize) {
      const batch = keys.slice(i, i + batchSize)
      let values: Array<string | null>
      if (typeof this.client.mget === 'function') {
        values = await this.client.mget(batch)
      }
      else {
        values = await Promise.all(batch.map(k => this.client.get(k)))
      }

      for (let j = 0; j < batch.length; j++) {
        const data = values[j]
        if (data) {
          try {
            const sid = batch[j]!.slice(this.prefix.length)
            result[sid] = JSON.parse(data)
          }
          catch { /* skip invalid data */ }
        }
      }
    }

    return result
  }

  async length(): Promise<number> {
    const keys = await this.scanKeys()
    return keys.length
  }

  async clear(): Promise<void> {
    const keys = await this.scanKeys()
    const batchSize = 500
    for (let i = 0; i < keys.length; i += batchSize) {
      const batch = keys.slice(i, i + batchSize)
      if (batch.length > 0) {
        await this.client.del(batch)
      }
    }
  }
}
