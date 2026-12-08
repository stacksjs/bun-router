/**
 * SQLite Embedded Caching
 *
 * High-performance embedded caching using Bun's SQLite integration
 */

import { Database } from 'bun:sqlite'
import { Buffer } from 'node:buffer'

export interface SQLiteCacheConfig {
  filename?: string
  memory?: boolean
  wal?: boolean
  synchronous?: 'OFF' | 'NORMAL' | 'FULL'
  journalMode?: 'DELETE' | 'TRUNCATE' | 'PERSIST' | 'MEMORY' | 'WAL' | 'OFF'
  cacheSize?: number
  pageSize?: number
  maxSize?: number
  defaultTTL?: number
  cleanupInterval?: number
  compression?: boolean
  /** Update access timestamp/hit counter on get() (set false for pure-read performance). Defaults to true. */
  touchOnGet?: boolean
}

export interface CacheEntry {
  key: string
  value: string
  expires: number
  created: number
  accessed: number
  hits: number
  size: number
  compressed: boolean
}

export interface CacheStats {
  totalEntries: number
  totalSize: number
  hitRate: number
  missRate: number
  evictions: number
  compressionRatio: number
  averageAccessTime: number
}

/**
 * High-performance SQLite-based cache
 */
const VALID_SYNCHRONOUS = new Set(['OFF', 'NORMAL', 'FULL'])
const VALID_JOURNAL_MODES = new Set(['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL', 'OFF'])

export class SQLiteCache {
  private db!: Database
  private config: Required<SQLiteCacheConfig>
  private stats: CacheStats
  private totalHits = 0
  private totalMisses = 0
  private estimatedSize = 0
  private cleanupTimer?: ReturnType<typeof setInterval>
  private preparedStatements!: {
    get: any
    set: any
    delete: any
    exists: any
    clear: any
    cleanup: any
    stats: any
    touch: any
  }

  constructor(config: SQLiteCacheConfig = {}) {
    const wal = config.wal ?? true
    this.config = {
      filename: config.filename || ':memory:',
      memory: config.memory ?? true,
      wal,
      synchronous: config.synchronous || 'NORMAL',
      journalMode: config.journalMode || (wal ? 'WAL' : 'DELETE'),
      cacheSize: config.cacheSize ?? 10000,
      pageSize: config.pageSize ?? 4096,
      maxSize: config.maxSize ?? 100 * 1024 * 1024, // 100MB
      defaultTTL: config.defaultTTL ?? 3600, // 1 hour
      cleanupInterval: config.cleanupInterval ?? 300, // 5 minutes
      compression: config.compression ?? true,
      touchOnGet: config.touchOnGet ?? true,
    }

    this.stats = {
      totalEntries: 0,
      totalSize: 0,
      hitRate: 0,
      missRate: 0,
      evictions: 0,
      compressionRatio: 0,
      averageAccessTime: 0,
    }

    this.initializeDatabase()
    this.prepareStatements()
    this.startCleanupTimer()
  }

  /**
   * Get value from cache
   */
  get<T = any>(key: string): T | null {
    const startTime = performance.now()

    try {
      const result = this.preparedStatements.get.get(key, Date.now()) as CacheEntry | null

      if (!result) {
        this.updateStats('miss', performance.now() - startTime)
        return null
      }

      // Update access statistics only when touchOnGet is enabled
      if (this.config.touchOnGet) {
        this.preparedStatements.touch.run(Date.now(), key)
      }

      let value = result.value
      if (result.compressed) {
        value = this.decompress(value)
      }

      this.updateStats('hit', performance.now() - startTime)
      return JSON.parse(value)
    }
    catch (error) {
      console.error('Cache get error:', error)
      this.updateStats('miss', performance.now() - startTime)
      return null
    }
  }

  /**
   * Set value in cache
   */
  set<T = any>(key: string, value: T, ttl?: number): boolean {
    const startTime = performance.now()

    try {
      const serialized = value === undefined ? 'null' : JSON.stringify(value)
      if (serialized === undefined) {
        return false
      }
      const effectiveTtl = ttl ?? this.config.defaultTTL
      const now = Date.now()
      const expires = now + (effectiveTtl * 1000)

      let finalValue = serialized
      let compressed = false
      const uncompressedBytes = Buffer.byteLength(serialized, 'utf8')
      let size = uncompressedBytes

      // Compress if enabled and value is large enough
      if (this.config.compression && uncompressedBytes > 1024) {
        const compressedValue = this.compress(serialized)
        if (compressedValue) {
          const compressedBytes = Buffer.byteLength(compressedValue, 'utf8')
          if (compressedBytes < uncompressedBytes) {
            finalValue = compressedValue
            compressed = true
            size = compressedBytes
          }
        }
      }

      // Check if we need to evict entries (only hits SQLite when near maxSize)
      if (this.estimatedSize + size > this.config.maxSize) {
        this.evictIfNeeded(size)
      }

      this.preparedStatements.set.run(
        key,
        finalValue,
        expires,
        now,
        now, // accessed
        0, // hits
        size,
        compressed ? 1 : 0,
      )

      this.estimatedSize += size
      this.updateStats('set', performance.now() - startTime)
      return true
    }
    catch (error) {
      console.error('Cache set error:', error)
      return false
    }
  }

  /**
   * Delete value from cache
   */
  delete(key: string): boolean {
    try {
      const result = this.preparedStatements.delete.run(key)
      return result.changes > 0
    }
    catch (error) {
      console.error('Cache delete error:', error)
      return false
    }
  }

  /**
   * Check if key exists in cache
   */
  has(key: string): boolean {
    try {
      const result = this.preparedStatements.exists.get(key, Date.now())
      return result !== null
    }
    catch (error) {
      console.error('Cache exists error:', error)
      return false
    }
  }

  /**
   * Clear all cache entries
   */
  clear(): boolean {
    try {
      this.preparedStatements.clear.run()
      this.estimatedSize = 0
      this.stats.totalEntries = 0
      this.stats.totalSize = 0
      return true
    }
    catch (error) {
      console.error('Cache clear error:', error)
      return false
    }
  }

  /**
   * Get cache statistics
   */
  getStats(): CacheStats {
    this.updateCacheStats()
    return { ...this.stats }
  }

  /**
   * Get all keys matching pattern
   */
  keys(pattern?: string): string[] {
    try {
      const query = pattern
        ? this.db.query('SELECT key FROM cache WHERE key LIKE ? AND expires > ?')
        : this.db.query('SELECT key FROM cache WHERE expires > ?')

      const params = pattern ? [pattern, Date.now()] : [Date.now()]
      const results = query.all(...params) as Array<{ key: string }>

      return results.map(row => row.key)
    }
    catch (error) {
      console.error('Cache keys error:', error)
      return []
    }
  }

  /**
   * Get multiple values at once
   */
  mget<T = any>(keys: string[]): Record<string, T | null> {
    const result: Record<string, T | null> = {}

    for (const key of keys) {
      result[key] = this.get<T>(key)
    }

    return result
  }

  /**
   * Set multiple values at once atomically (rolls back the entire transaction on any failure)
   */
  mset<T = any>(entries: Record<string, T>, ttl?: number): boolean {
    const transaction = this.db.transaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        const ok = this.set(key, value, ttl)
        if (!ok) {
          throw new Error(`Failed to set cache entry for key "${key}"`)
        }
      }
    })

    try {
      transaction()
      return true
    }
    catch (error) {
      console.error('Cache mset error:', error)
      return false
    }
  }

  /**
   * Increment numeric value atomically (preserves existing window expiry when key is still live)
   */
  increment(key: string, delta: number = 1, ttl?: number): number | null {
    const tx = this.db.transaction((): number | null => {
      const now = Date.now()
      const existing = this.preparedStatements.get.get(key, now) as CacheEntry | null
      let current = 0
      let remainingTtlSec = ttl

      if (existing) {
        let raw = existing.value
        if (existing.compressed) {
          raw = this.decompress(raw)
        }
        const parsed = JSON.parse(raw)
        if (typeof parsed === 'number' && Number.isFinite(parsed)) {
          current = parsed
        }
        // Preserve remaining TTL when caller passed a fixed window
        if (ttl !== undefined) {
          remainingTtlSec = Math.max(0.001, (existing.expires - now) / 1000)
        }
      }

      const newValue = current + delta
      return this.set(key, newValue, remainingTtlSec) ? newValue : null
    })
    return tx()
  }

  /**
   * Decrement numeric value atomically
   */
  decrement(key: string, delta: number = 1, ttl?: number): number | null {
    return this.increment(key, -delta, ttl)
  }

  /**
   * Set value only if key doesn't exist (atomic)
   */
  setnx<T = any>(key: string, value: T, ttl?: number): boolean {
    const tx = this.db.transaction((): boolean => {
      if (this.has(key)) {
        return false
      }
      return this.set(key, value, ttl)
    })
    return tx()
  }

  /**
   * Get and delete value atomically
   */
  getdel<T = any>(key: string): T | null {
    const tx = this.db.transaction((): T | null => {
      const value = this.get<T>(key)
      if (value !== null) {
        this.delete(key)
      }
      return value
    })
    return tx()
  }

  /**
   * Update TTL for existing key
   */
  expire(key: string, ttl: number): boolean {
    try {
      const expires = Date.now() + (ttl * 1000)
      const result = this.db.query('UPDATE cache SET expires = ? WHERE key = ? AND expires > ?')
        .run(expires, key, Date.now())

      return result.changes > 0
    }
    catch (error) {
      console.error('Cache expire error:', error)
      return false
    }
  }

  /**
   * Get TTL for key
   */
  ttl(key: string): number {
    try {
      const result = this.db.query('SELECT expires FROM cache WHERE key = ? AND expires > ?')
        .get(key, Date.now()) as { expires: number } | null

      if (!result)
        return -1

      return Math.floor((result.expires - Date.now()) / 1000)
    }
    catch (error) {
      console.error('Cache TTL error:', error)
      return -1
    }
  }

  /**
   * Cleanup expired entries
   */
  cleanup(): number {
    try {
      const result = this.preparedStatements.cleanup.run(Date.now())
      this.updateCacheStats()
      return result.changes
    }
    catch (error) {
      console.error('Cache cleanup error:', error)
      return 0
    }
  }

  /**
   * Close database connection
   */
  close(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
    }
    this.db.close()
  }

  /**
   * Initialize SQLite database
   */
  private initializeDatabase(): void {
    this.db = new Database(this.config.filename)

    // Strictly allowlist PRAGMA values to prevent SQL PRAGMA injection
    const syncMode = VALID_SYNCHRONOUS.has(this.config.synchronous) ? this.config.synchronous : 'NORMAL'
    const journalMode = VALID_JOURNAL_MODES.has(this.config.journalMode) ? this.config.journalMode : 'WAL'
    const cacheSize = Number.isInteger(this.config.cacheSize) ? Math.max(-1000000, Math.min(1000000, this.config.cacheSize)) : 10000
    const pageSize = Number.isInteger(this.config.pageSize) && [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536].includes(this.config.pageSize)
      ? this.config.pageSize
      : 4096

    // PRAGMA page_size MUST run before journal_mode / schema creation to take effect
    this.db.exec(`PRAGMA page_size = ${pageSize}`)
    this.db.exec(`PRAGMA synchronous = ${syncMode}`)
    this.db.exec(`PRAGMA journal_mode = ${journalMode}`)
    this.db.exec(`PRAGMA cache_size = ${cacheSize}`)
    this.db.exec('PRAGMA temp_store = MEMORY')
    this.db.exec('PRAGMA mmap_size = 268435456') // 256MB

    // Create cache table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cache (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires INTEGER NOT NULL,
        created INTEGER NOT NULL,
        accessed INTEGER NOT NULL,
        hits INTEGER DEFAULT 0,
        size INTEGER NOT NULL,
        compressed INTEGER DEFAULT 0
      )
    `)

    // Create indexes
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_expires ON cache(expires)')
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_accessed ON cache(accessed)')
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_size ON cache(size)')
  }

  /**
   * Prepare SQL statements
   */
  private prepareStatements(): void {
    this.preparedStatements = {
      get: this.db.query(`
        SELECT key, value, expires, created, accessed, hits, size, compressed
        FROM cache
        WHERE key = ? AND expires > ?
      `),

      set: this.db.query(`
        INSERT OR REPLACE INTO cache
        (key, value, expires, created, accessed, hits, size, compressed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),

      delete: this.db.query('DELETE FROM cache WHERE key = ?'),

      exists: this.db.query('SELECT 1 FROM cache WHERE key = ? AND expires > ?'),

      clear: this.db.query('DELETE FROM cache'),

      cleanup: this.db.query('DELETE FROM cache WHERE expires <= ?'),

      stats: this.db.query(`
        SELECT
          COUNT(*) as total_entries,
          SUM(size) as total_size,
          AVG(hits) as avg_hits,
          SUM(CASE WHEN compressed = 1 THEN size ELSE 0 END) as compressed_size
        FROM cache
        WHERE expires > ?
      `),

      touch: this.db.query(`
        UPDATE cache
        SET accessed = ?, hits = hits + 1
        WHERE key = ?
      `),
    }
  }

  /**
   * Start cleanup timer
   */
  private startCleanupTimer(): void {
    this.cleanupTimer = setInterval(() => {
      const cleaned = this.cleanup()
      if (cleaned > 0) {
        console.warn(`SQLite cache cleanup: removed ${cleaned} expired entries`)
      }
    }, this.config.cleanupInterval * 1000)
    this.cleanupTimer.unref?.()
  }

  /**
   * Evict expired entries first, then LRU live entries until projected size fits within maxSize
   */
  private evictIfNeeded(newEntrySize: number): void {
    const nowInit = Date.now()
    // Reclaim expired entries before evicting any live data
    this.preparedStatements.cleanup.run(nowInit)

    const evictQuery = this.db.query(`
      DELETE FROM cache
      WHERE key IN (
        SELECT key FROM cache
        WHERE expires > ?
        ORDER BY accessed ASC
        LIMIT ?
      )
    `)

    for (let round = 0; round < 10; round++) {
      const now = Date.now()
      const currentStats = this.preparedStatements.stats.get(now) as {
        total_entries: number
        total_size: number
      } | null

      const actualSize = currentStats?.total_size || 0
      this.estimatedSize = actualSize

      if (!currentStats || !currentStats.total_entries)
        return

      const projectedSize = actualSize + newEntrySize
      if (projectedSize <= this.config.maxSize)
        return

      const toEvict = Math.max(1, Math.ceil(currentStats.total_entries * 0.1))
      const result = evictQuery.run(now, toEvict)
      this.stats.evictions += result.changes
      if (result.changes === 0)
        return
    }
  }

  /**
   * Update cache statistics
   */
  private updateCacheStats(): void {
    try {
      const result = this.preparedStatements.stats.get(Date.now()) as {
        total_entries: number
        total_size: number
        avg_hits: number
        compressed_size: number
      } | null

      if (result) {
        this.stats.totalEntries = result.total_entries || 0
        this.stats.totalSize = result.total_size || 0
        this.stats.compressionRatio = result.total_size > 0
          ? (result.compressed_size / result.total_size) * 100
          : 0
      }
    }
    catch (error) {
      console.error('Error updating cache stats:', error)
    }
  }

  /**
   * Update operation statistics
   */
  private updateStats(operation: 'hit' | 'miss' | 'set', responseTime: number): void {
    if (operation === 'hit') {
      this.totalHits++
    }
    else if (operation === 'miss') {
      this.totalMisses++
    }

    const totalLookups = this.totalHits + this.totalMisses
    if (totalLookups > 0) {
      this.stats.hitRate = this.totalHits / totalLookups
      this.stats.missRate = this.totalMisses / totalLookups
    }

    this.stats.averageAccessTime = this.stats.averageAccessTime === 0
      ? responseTime
      : (this.stats.averageAccessTime + responseTime) / 2
  }

  /**
   * Compress string value
   */
  private compress(value: string): string | null {
    try {
      const compressed = Bun.gzipSync(value)
      return Buffer.from(compressed).toString('base64')
    }
    catch (error) {
      console.error('Compression error:', error)
      return null
    }
  }

  /**
   * Decompress string value
   */
  private decompress(value: string): string {
    try {
      const buffer = Buffer.from(value, 'base64')
      const decompressed = Bun.gunzipSync(buffer)
      return new TextDecoder().decode(decompressed)
    }
    catch (error) {
      console.error('Decompression error:', error)
      return value
    }
  }
}

/**
 * SQLite cache factory
 */
export class SQLiteCacheFactory {
  /**
   * Create in-memory cache
   */
  static createMemoryCache(config?: Partial<SQLiteCacheConfig>): SQLiteCache {
    return new SQLiteCache({
      filename: ':memory:',
      memory: true,
      wal: false,
      synchronous: 'OFF',
      ...config,
    })
  }

  /**
   * Create persistent cache
   */
  static createPersistentCache(filename: string, config?: Partial<SQLiteCacheConfig>): SQLiteCache {
    return new SQLiteCache({
      filename,
      memory: false,
      wal: true,
      synchronous: 'NORMAL',
      ...config,
    })
  }

  /**
   * Create high-performance cache
   */
  static createHighPerformanceCache(config?: Partial<SQLiteCacheConfig>): SQLiteCache {
    return new SQLiteCache({
      filename: ':memory:',
      memory: true,
      wal: false,
      synchronous: 'OFF',
      cacheSize: 50000,
      pageSize: 8192,
      maxSize: 500 * 1024 * 1024, // 500MB
      compression: true,
      cleanupInterval: 60,
      ...config,
    })
  }

  /**
   * Create development cache with debugging
   */
  static createDevelopmentCache(config?: Partial<SQLiteCacheConfig>): SQLiteCache {
    return new SQLiteCache({
      filename: 'dev-cache.db',
      memory: false,
      wal: true,
      synchronous: 'FULL',
      maxSize: 50 * 1024 * 1024, // 50MB
      compression: false,
      cleanupInterval: 30,
      ...config,
    })
  }
}

/**
 * Cache middleware factory
 */
export function createSQLiteCacheMiddleware(cache: SQLiteCache, options: {
  keyGenerator?: (request: Request) => string
  ttl?: number
  skipMethods?: string[]
  skipPaths?: string[]
  skipHeaders?: string[]
} = {}) {
  const {
    keyGenerator = (req) => {
      const u = new URL(req.url)
      return `${req.method}:${u.host}${u.pathname}${u.search}`
    },
    ttl = 300, // 5 minutes
    skipMethods = ['POST', 'PUT', 'PATCH', 'DELETE'],
    skipPaths = [],
    skipHeaders = ['authorization', 'cookie'],
  } = options

  return async (request: Request, next: () => Promise<Response>): Promise<Response> => {
    // Skip caching for certain methods
    if (skipMethods.includes(request.method)) {
      return await next()
    }

    // Skip caching for certain paths
    const url = new URL(request.url)
    if (skipPaths.some(path => url.pathname.startsWith(path))) {
      return await next()
    }

    // Skip caching if certain headers are present
    if (skipHeaders.some(header => request.headers.has(header))) {
      return await next()
    }

    const cacheKey = keyGenerator(request)

    // Try to get from cache
    const cached = cache.get<{
      status: number
      headers: Record<string, string>
      body: string | null
      isBinary?: boolean
    }>(cacheKey)

    if (cached) {
      const isNullBodyStatus = cached.status === 204 || cached.status === 205 || cached.status === 304
      const restoredBody = isNullBodyStatus || cached.body === null
        ? null
        : cached.isBinary
          ? new Uint8Array(Buffer.from(cached.body, 'base64'))
          : cached.body

      return new Response(restoredBody, {
        status: cached.status,
        headers: {
          ...cached.headers,
          'X-Cache': 'HIT',
        },
      })
    }

    // Get response and cache it
    const response = await next()

    // Respect Cache-Control: private|no-store|no-cache, Vary: *, and Set-Cookie
    const cc = (response.headers.get('cache-control') || '').toLowerCase()
    const vary = (response.headers.get('vary') || '').trim()
    const uncacheable = cc.includes('private')
      || cc.includes('no-store')
      || cc.includes('no-cache')
      || vary === '*'
      || response.headers.has('set-cookie')

    // Only cache safe successful responses
    if (response.status >= 200 && response.status < 300 && !uncacheable) {
      const headers = Object.fromEntries(response.headers.entries())
      const isNullBodyStatus = response.status === 204 || response.status === 205
      const ct = (response.headers.get('content-type') || '').toLowerCase()
      const isBinary = !isNullBodyStatus && (
        ct.includes('application/octet-stream')
        || ct.startsWith('image/')
        || ct.startsWith('audio/')
        || ct.startsWith('video/')
        || ct.includes('application/pdf')
        || ct.includes('application/zip')
        || ct.startsWith('font/')
      )

      if (isNullBodyStatus) {
        cache.set(cacheKey, { status: response.status, headers, body: null }, ttl)
        return new Response(null, {
          status: response.status,
          headers: { ...headers, 'X-Cache': 'MISS' },
        })
      }

      if (isBinary) {
        const bytes = new Uint8Array(await response.arrayBuffer())
        cache.set(cacheKey, {
          status: response.status,
          headers,
          body: Buffer.from(bytes).toString('base64'),
          isBinary: true,
        }, ttl)
        return new Response(bytes, {
          status: response.status,
          headers: { ...headers, 'X-Cache': 'MISS' },
        })
      }

      const body = await response.text()
      cache.set(cacheKey, {
        status: response.status,
        headers,
        body,
      }, ttl)

      return new Response(body, {
        status: response.status,
        headers: {
          ...headers,
          'X-Cache': 'MISS',
        },
      })
    }

    return response
  }
}

/**
 * SQLite cache helpers
 */
export const SQLiteCacheHelpers = {
  /**
   * Create session cache
   */
  createSessionCache: (cache: SQLiteCache): {
    get: (sessionId: string) => any
    set: (sessionId: string, data: any, ttl?: number) => void
    delete: (sessionId: string) => boolean
    touch: (sessionId: string, ttl?: number) => boolean
  } => ({
    get: (sessionId: string): any => cache.get(`session:${sessionId}`),
    set: (sessionId: string, data: any, ttl = 3600): void => { cache.set(`session:${sessionId}`, data, ttl) },
    delete: (sessionId: string): boolean => cache.delete(`session:${sessionId}`),
    touch: (sessionId: string, ttl = 3600): boolean => cache.expire(`session:${sessionId}`, ttl),
  }),

  /**
   * Create rate limiting cache
   */
  createRateLimitCache: (cache: SQLiteCache): {
    increment: (key: string, window?: number) => number
    get: (key: string) => number
    reset: (key: string) => boolean
  } => ({
    increment: (key: string, window = 60): number => {
      return cache.increment(`rate:${key}`, 1, window) ?? 1
    },

    get: (key: string): number => cache.get<number>(`rate:${key}`) || 0,

    reset: (key: string): boolean => cache.delete(`rate:${key}`),
  }),

  /**
   * Create query result cache
   */
  createQueryCache: (cache: SQLiteCache): {
    get: (query: string, params: any[]) => any
    set: (query: string, params: any[], result: any, ttl?: number) => void
    invalidate: (pattern: string) => void
  } => ({
    get: (query: string, params: any[]): any => {
      const key = `query:${Bun.hash(query + JSON.stringify(params))}`
      return cache.get(key)
    },

    set: (query: string, params: any[], result: any, ttl = 300): void => {
      const key = `query:${Bun.hash(query + JSON.stringify(params))}`
      cache.set(key, result, ttl)
    },

    invalidate: (pattern: string): void => {
      const keys = cache.keys(`query:*${pattern}*`)
      keys.forEach(key => cache.delete(key))
    },
  }),
}
