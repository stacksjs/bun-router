import type { EnhancedRequest, Middleware, NextFunction } from '../types'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { getNodeCrypto } from '../crypto'

export interface CacheEntry {
  key: string
  response: {
    status: number
    statusText: string
    headers: Record<string, string>
    // In-memory entries hold the raw bytes; entries round-tripped through
    // the JSON file cache come back as a plain number array
    body: Uint8Array | number[]
    contentType: string
  }
  createdAt: number
  expiresAt: number
  etag?: string
  lastModified?: string
  size: number
  /** Snapshot of request header values named in response `Vary` for RFC 9111 §4.1 validation */
  varySnapshot?: Record<string, string | null>
}

export interface ResponseCacheOptions {
  enabled?: boolean
  storage?: {
    type: 'memory' | 'file' | 'hybrid'
    directory?: string
    maxSize?: number
    maxEntries?: number
  }
  ttl?: {
    default: number
    routes?: Record<string, number>
    methods?: Record<string, number>
  }
  keyGenerator?: (req: EnhancedRequest) => string
  shouldCache?: (req: EnhancedRequest, res: Response) => boolean
  varyHeaders?: string[]
  compression?: {
    enabled: boolean
    threshold: number
    algorithms: ('gzip' | 'deflate' | 'br')[]
  }
  invalidation?: {
    patterns?: string[]
    methods?: string[]
    headers?: string[]
  }
  etag?: {
    enabled: boolean
    weak: boolean
  }
  staleWhileRevalidate?: {
    enabled: boolean
    maxAge: number
  }
}

interface MemoryCacheEntry extends CacheEntry {
  accessCount: number
  lastAccessed: number
}

export class ResponseCache implements Middleware {
  private options: Required<ResponseCacheOptions>
  private memoryCache = new Map<string, MemoryCacheEntry>()
  private cacheStats = {
    hits: 0,
    misses: 0,
    sets: 0,
    deletes: 0,
    size: 0,
    memoryUsage: 0,
  }

  private cleanupInterval?: ReturnType<typeof setInterval>
  private compiledInvalidationPatterns: RegExp[] = []

  constructor(options: ResponseCacheOptions = {}) {
    this.options = {
      enabled: options.enabled ?? true,
      storage: {
        type: options.storage?.type ?? 'hybrid',
        directory: options.storage?.directory ?? '.cache/responses',
        maxSize: options.storage?.maxSize ?? 100 * 1024 * 1024, // 100MB
        maxEntries: options.storage?.maxEntries ?? 10000,
        ...options.storage,
      },
      ttl: {
        default: options.ttl?.default ?? 300000, // 5 minutes
        routes: options.ttl?.routes ?? {},
        methods: options.ttl?.methods ?? {},
        ...options.ttl,
      },
      keyGenerator: options.keyGenerator ?? this.defaultKeyGenerator.bind(this),
      shouldCache: options.shouldCache ?? this.defaultShouldCache.bind(this),
      varyHeaders: options.varyHeaders ?? ['Accept', 'Accept-Encoding', 'Authorization'],
      compression: {
        enabled: options.compression?.enabled ?? true,
        threshold: options.compression?.threshold ?? 1024,
        algorithms: options.compression?.algorithms ?? ['gzip', 'deflate'],
        ...options.compression,
      },
      invalidation: {
        patterns: options.invalidation?.patterns ?? [],
        methods: options.invalidation?.methods ?? ['POST', 'PUT', 'PATCH', 'DELETE'],
        headers: options.invalidation?.headers ?? ['Cache-Control'],
        ...options.invalidation,
      },
      etag: {
        enabled: options.etag?.enabled ?? true,
        weak: options.etag?.weak ?? true,
        ...options.etag,
      },
      staleWhileRevalidate: {
        enabled: options.staleWhileRevalidate?.enabled ?? false,
        maxAge: options.staleWhileRevalidate?.maxAge ?? 60000,
        ...options.staleWhileRevalidate,
      },
    } as Required<ResponseCacheOptions>

    // Compile invalidation patterns once — matching per request with
    // `new RegExp(pattern)` recompiled the regex on every invalidation check
    this.compiledInvalidationPatterns = (this.options.invalidation.patterns ?? [])
      .map((pattern) => {
        try {
          return new RegExp(pattern)
        }
        catch {
          console.warn(`[ResponseCache] Invalid invalidation pattern: ${pattern}`)
          return null
        }
      })
      .filter((re): re is RegExp => re !== null)

    this.initializeStorage()
    this.startCleanupInterval()
  }

  private async initializeStorage(): Promise<void> {
    if (this.options.storage.type === 'file' || this.options.storage.type === 'hybrid') {
      try {
        if (this.options.storage?.directory) {
          await mkdir(this.options.storage.directory, { recursive: true })
        }
      }
      catch (error) {
        console.warn(`[ResponseCache] Failed to create cache directory: ${error}`)
      }
    }
  }

  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      void this.cleanup()
    }, 60000) // Cleanup every minute
    // Background housekeeping must not keep the process alive
    this.cleanupInterval.unref?.()
  }

  public async cleanup(): Promise<void> {
    const now = Date.now()

    // Clean memory cache - check expiration properly
    const keysToDelete: string[] = []
    for (const [key, entry] of this.memoryCache.entries()) {
      if (entry.expiresAt <= now) {
        keysToDelete.push(key)
      }
    }

    // Delete expired keys
    for (const key of keysToDelete) {
      this.memoryCache.delete(key)
      this.cacheStats.deletes++
    }

    // Clean file cache if using file storage
    if (this.options.storage.type === 'file' || this.options.storage.type === 'hybrid') {
      await this.cleanupFileCache()
    }

    // Update cache stats after cleanup
    this.updateCacheStats()
  }

  private async cleanupFileCache(): Promise<void> {
    if (!this.options.storage.directory)
      return

    try {
      const { readdir } = await import('node:fs/promises')
      const files = await readdir(this.options.storage.directory)

      for (const file of files) {
        if (file.endsWith('.cache')) {
          const filePath = join(this.options.storage.directory, file)
          const bunFile = Bun.file(filePath)

          if (await bunFile.exists()) {
            try {
              const content = await bunFile.text()
              const entry: CacheEntry = JSON.parse(content)

              if (entry.expiresAt < Date.now()) {
                await bunFile.delete()
                this.cacheStats.deletes++
              }
            }
            catch {
              // Invalid cache file, delete it
              await bunFile.delete()
            }
          }
        }
      }
    }
    catch (error) {
      console.warn(`[ResponseCache] File cache cleanup failed: ${error}`)
    }
  }

  private defaultKeyGenerator(req: EnhancedRequest): string {
    const url = new URL(req.url)
    const varyParts: string[] = []

    // Include vary headers in key
    for (const header of this.options.varyHeaders) {
      const value = req.headers.get(header)
      if (value) {
        varyParts.push(`${header}:${value}`)
      }
    }

    const keyData = [
      req.method,
      url.pathname,
      url.search,
      ...varyParts,
    ].join('|')

    return getNodeCrypto().createHash('sha256').update(keyData).digest('hex')
  }

  private safeFileKey(key: string): string {
    return /^[a-f0-9]{64}$/i.test(key)
      ? key
      : getNodeCrypto().createHash('sha256').update(key).digest('hex')
  }

  private withHeader(res: Response, name: string, value: string): Response {
    const headers = new Headers(res.headers)
    headers.set(name, value)
    const body = res.status === 204 || res.status === 304 ? null : res.body
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  private defaultShouldCache(req: EnhancedRequest, res: Response): boolean {
    // Don't cache if disabled
    if (!this.options.enabled)
      return false

    // Don't cache non-GET/HEAD requests by default
    if (!['GET', 'HEAD'].includes(req.method.toUpperCase()))
      return false

    // Respect request Cache-Control: no-store
    const reqCacheControl = req.headers.get('Cache-Control')?.toLowerCase() ?? ''
    if (reqCacheControl.includes('no-store')) {
      return false
    }

    // Respect response Cache-Control: private, no-cache, no-store (case-insensitive)
    const resCacheControl = res.headers.get('Cache-Control')?.toLowerCase() ?? ''
    if (resCacheControl.includes('private') || resCacheControl.includes('no-cache') || resCacheControl.includes('no-store')) {
      return false
    }

    // RFC 9111: responses with Vary: * are never cacheable
    const vary = res.headers.get('Vary')
    if (vary && vary.split(',').some(v => v.trim() === '*')) {
      return false
    }

    // Don't cache error responses (4xx, 5xx)
    if (res.status >= 400)
      return false

    // Don't cache responses setting cookies
    if (res.headers.get('Set-Cookie'))
      return false

    // RFC 9111 §3.5: shared caches must NOT cache Authorization or Cookie requests
    // unless the origin explicitly marks the response `Cache-Control: public`
    const isPublic = resCacheControl.includes('public')
    if ((req.headers.get('Cookie') || req.headers.get('Authorization')) && !isPublic) {
      return false
    }

    // Honor explicit max-age=0 / s-maxage=0 on the response
    const directiveTtl = this.parseResponseMaxAgeMs(resCacheControl)
    if (directiveTtl !== null && directiveTtl <= 0) {
      return false
    }

    return true
  }

  private parseResponseMaxAgeMs(cacheControl: string): number | null {
    if (!cacheControl)
      return null
    // Shared cache prioritizes s-maxage over max-age per RFC 9111 §5.2.2.10
    const sMaxMatch = cacheControl.match(/\bs-maxage\s*=\s*(\d+)/i)
    if (sMaxMatch) {
      return Number.parseInt(sMaxMatch[1], 10) * 1000
    }
    const maxMatch = cacheControl.match(/\bmax-age\s*=\s*(\d+)/i)
    if (maxMatch) {
      return Number.parseInt(maxMatch[1], 10) * 1000
    }
    return null
  }

  private getTTL(req: EnhancedRequest, res?: Response): number {
    // Respect response Cache-Control s-maxage / max-age when present
    if (res) {
      const resCC = res.headers.get('Cache-Control')?.toLowerCase() ?? ''
      const headerTtl = this.parseResponseMaxAgeMs(resCC)
      if (headerTtl !== null && headerTtl > 0) {
        return headerTtl
      }
    }

    const upper = req.method.toUpperCase()
    const lower = req.method.toLowerCase()
    const url = new URL(req.url)
    const pathname = url.pathname

    // Check for route-specific TTL
    if (this.options.ttl?.routes) {
      for (const [pattern, ttl] of Object.entries(this.options.ttl.routes)) {
        if (pathname.includes(pattern)) {
          return ttl
        }
      }
    }

    // Check for method-specific TTL (case-insensitive)
    const methodTtl = this.options.ttl?.methods?.[upper] ?? this.options.ttl?.methods?.[lower]
    if (methodTtl !== undefined) {
      return methodTtl
    }

    // Return default TTL
    return this.options.ttl?.default ?? 300000 // 5 minutes default
  }

  private generateETag(content: string | Uint8Array): string {
    const hash = getNodeCrypto().createHash('sha1')
    hash.update(content)
    const etag = hash.digest('hex').substring(0, 16)
    return this.options.etag.weak ? `W/"${etag}"` : `"${etag}"`
  }

  private async getFromMemoryCache(key: string): Promise<CacheEntry | null> {
    const entry = this.memoryCache.get(key)
    if (!entry)
      return null

    // Check if entry is expired
    const now = Date.now()
    if (entry.expiresAt <= now) {
      this.memoryCache.delete(key)
      this.cacheStats.deletes++
      return null
    }

    // Update access time for LRU
    entry.lastAccessed = Date.now()
    entry.accessCount++

    // Re-insert to update the entry in the map
    this.memoryCache.set(key, entry)
    return entry
  }

  private async getFromFileCache(key: string): Promise<CacheEntry | null> {
    if (!this.options.storage.directory)
      return null

    try {
      const filePath = join(this.options.storage.directory, `${this.safeFileKey(key)}.cache`)
      const file = Bun.file(filePath)

      if (!(await file.exists())) {
        return null
      }

      const data = await file.json() as CacheEntry

      // Check if entry is expired
      const now = Date.now()
      if (data.expiresAt <= now) {
        // Delete expired file
        try {
          const { unlink } = await import('node:fs/promises')
          await unlink(filePath)
        }
        catch (deleteError) {
          console.warn(`[ResponseCache] Error deleting expired file cache:`, deleteError)
        }
        return null
      }

      return data
    }
    catch (error) {
      console.warn(`[ResponseCache] Error reading file cache for key ${key}:`, error)
      return null
    }
  }

  private async setMemoryCache(key: string, entry: CacheEntry): Promise<void> {
    // Replace existing key if present (preserve LRU ordering)
    if (this.memoryCache.has(key)) {
      this.memoryCache.delete(key)
    }

    const maxEntries = this.options.storage.maxEntries || 100
    const maxSize = this.options.storage.maxSize || 100 * 1024 * 1024

    // Evict until entry count AND byte size fit within configured limits
    let currentBytes = 0
    for (const existing of this.memoryCache.values()) {
      currentBytes += existing.size
    }
    while ((this.memoryCache.size >= maxEntries || currentBytes + entry.size > maxSize) && this.memoryCache.size > 0) {
      const oldestKey = this.memoryCache.keys().next().value
      if (oldestKey === undefined)
        break
      const oldest = this.memoryCache.get(oldestKey)
      if (oldest)
        currentBytes -= oldest.size
      this.memoryCache.delete(oldestKey)
      this.cacheStats.deletes++
    }

    const now = Date.now()
    const memoryEntry: MemoryCacheEntry = {
      ...entry,
      accessCount: 1,
      lastAccessed: now,
    }

    this.memoryCache.set(key, memoryEntry)
    this.updateCacheStats()
  }

  private async setFileCache(key: string, entry: CacheEntry): Promise<void> {
    if (!this.options.storage.directory)
      return

    try {
      const filePath = join(this.options.storage.directory, `${this.safeFileKey(key)}.cache`)
      // Uint8Array doesn't JSON-serialize as an array — convert at the
      // file boundary only (memory entries keep the compact byte view)
      const serializable = entry.response.body instanceof Uint8Array
        ? { ...entry, response: { ...entry.response, body: Array.from(entry.response.body) } }
        : entry
      const content = JSON.stringify(serializable)
      await Bun.write(filePath, content)
    }
    catch (error) {
      console.warn(`[ResponseCache] Failed to write file cache: ${error}`)
    }
  }

  private evictLRU(): void {
    if (this.memoryCache.size === 0)
      return

    // Find the entry with the oldest lastAccessed time
    let oldestKey: string | null = null
    let oldestTime = Number.MAX_SAFE_INTEGER

    for (const [key, entry] of this.memoryCache.entries()) {
      if (entry.lastAccessed < oldestTime) {
        oldestTime = entry.lastAccessed
        oldestKey = key
      }
    }

    if (oldestKey) {
      this.memoryCache.delete(oldestKey)
      this.cacheStats.deletes++
    }
  }

  private updateCacheStats(): void {
    this.cacheStats.size = this.memoryCache.size
    this.cacheStats.memoryUsage = Array.from(this.memoryCache.values())
      .reduce((total, entry) => total + entry.size, 0)
  }

  private generateCacheKey(req: EnhancedRequest): string {
    return this.options.keyGenerator(req)
  }

  private async getCachedResponse(key: string): Promise<CacheEntry | null> {
    // Try memory cache first
    if (this.options.storage.type === 'memory' || this.options.storage.type === 'hybrid') {
      const memoryEntry = await this.getFromMemoryCache(key)
      if (memoryEntry) {
        return memoryEntry
      }
    }

    // Try file cache
    if (this.options.storage.type === 'file' || this.options.storage.type === 'hybrid') {
      const fileEntry = await this.getFromFileCache(key)
      if (fileEntry) {
        // Store in memory cache for faster access
        if (this.options.storage.type === 'hybrid') {
          await this.setMemoryCache(key, fileEntry)
        }
        return fileEntry
      }
    }

    return null
  }

  private async setCachedResponse(key: string, entry: CacheEntry): Promise<void> {
    // Only increment sets if this is a new entry
    const isNewEntry = !this.memoryCache.has(key)

    // Store in memory cache
    if (this.options.storage.type === 'memory' || this.options.storage.type === 'hybrid') {
      await this.setMemoryCache(key, entry)
    }

    // Store in file cache
    if (this.options.storage.type === 'file' || this.options.storage.type === 'hybrid') {
      await this.setFileCache(key, entry)
    }

    if (isNewEntry) {
      this.cacheStats.sets++
    }
    this.updateCacheStats()
  }

  private handleConditionalRequest(req: EnhancedRequest, entry: CacheEntry): Response | null {
    const ifNoneMatch = req.headers.get('If-None-Match')
    const ifModifiedSince = req.headers.get('If-Modified-Since')

    const condHeaders = new Headers()
    if (entry.etag)
      condHeaders.set('ETag', entry.etag)
    if (entry.lastModified)
      condHeaders.set('Last-Modified', entry.lastModified)
    // RFC 9110 §15.4.5: 304 MUST retain Cache-Control, Vary, and Expires from the representation
    for (const [k, v] of Object.entries(entry.response.headers)) {
      const lower = k.toLowerCase()
      if (lower === 'cache-control' || lower === 'vary' || lower === 'expires') {
        condHeaders.set(k, v)
      }
    }

    // RFC 9110 §13.1.3: When If-None-Match is present, ignore If-Modified-Since
    if (ifNoneMatch !== null) {
      if (entry.etag) {
        const stripWeak = (t: string) => t.trim().replace(/^W\//i, '')
        const target = stripWeak(entry.etag)
        const tags = ifNoneMatch.split(',').map(t => t.trim())
        if (tags.includes('*') || tags.some(t => stripWeak(t) === target)) {
          return new Response(null, { status: 304, headers: condHeaders })
        }
      }
      return null
    }

    // Check Last-Modified
    if (ifModifiedSince && entry.lastModified) {
      const modifiedSince = new Date(ifModifiedSince)
      const lastModified = new Date(entry.lastModified)

      if (!Number.isNaN(modifiedSince.getTime()) && lastModified <= modifiedSince) {
        return new Response(null, { status: 304, headers: condHeaders })
      }
    }

    return null
  }

  private matchesVarySnapshot(req: EnhancedRequest, entry: CacheEntry): boolean {
    if (!entry.varySnapshot)
      return true
    for (const [headerName, cachedValue] of Object.entries(entry.varySnapshot)) {
      if ((req.headers.get(headerName) ?? null) !== cachedValue) {
        return false
      }
    }
    return true
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    if (!this.options.enabled) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    const cacheKey = this.generateCacheKey(req)

    // Check if this is an invalidating request — only invalidate on successful 2xx/3xx responses (RFC 9111 §4.4)
    if (this.options.invalidation.methods?.includes(req.method)) {
      const response = await next()
      if (response) {
        if (response.status >= 200 && response.status < 400) {
          await this.invalidateCache(req)
        }
        return this.withHeader(response, 'X-Cache', 'MISS')
      }
      return new Response('Internal Server Error', { status: 500 })
    }

    // Respect request Cache-Control bypass directives (RFC 9111 §5.2.1)
    const reqCC = req.headers.get('Cache-Control')?.toLowerCase() ?? ''
    const bypassLookup = reqCC.includes('no-cache')
      || reqCC.includes('no-store')
      || /\bmax-age\s*=\s*0\b/.test(reqCC)

    // Try to get cached response unless client requested revalidation/bypass
    let cachedEntry = bypassLookup ? null : await this.getCachedResponse(cacheKey)

    // Check if cached entry is expired or fails response Vary matching
    if (cachedEntry && cachedEntry.expiresAt <= Date.now()) {
      await this.deleteCachedResponse(cacheKey)
      cachedEntry = null
    }
    if (cachedEntry && !this.matchesVarySnapshot(req, cachedEntry)) {
      cachedEntry = null
    }

    if (cachedEntry) {
      // Track cache hit
      this.cacheStats.hits++

      // Handle conditional requests
      const conditionalResponse = this.handleConditionalRequest(req, cachedEntry)
      if (conditionalResponse) {
        return this.withHeader(conditionalResponse, 'X-Cache', 'HIT')
      }

      // Return cached response
      const response = this.createResponseFromEntry(cachedEntry)
      if (response) {
        return this.withHeader(response, 'X-Cache', 'HIT')
      }
    }

    // Track cache miss
    this.cacheStats.misses++

    // Cache miss - get response from next middleware
    const response = await next()

    if (!response) {
      return new Response('Internal Server Error', { status: 500 })
    }

    // Clone headers safely instead of mutating potentially immutable Response.headers
    const missResponse = this.withHeader(response, 'X-Cache', 'MISS')

    // Check if response should be cached
    if (this.options.shouldCache(req, missResponse)) {
      try {
        const { entry, response: updatedResponse } = await this.createCacheEntry(req, missResponse)
        await this.setCachedResponse(cacheKey, entry)
        return updatedResponse
      }
      catch (error) {
        console.warn(`[ResponseCache] Failed to cache response: ${error}`)
      }
    }

    return missResponse
  }

  private async deleteCachedResponse(key: string): Promise<void> {
    // Remove from memory cache
    if (this.memoryCache.has(key)) {
      this.memoryCache.delete(key)
      this.cacheStats.deletes++
    }

    // Remove from file cache
    if (this.options.storage.type === 'file' || this.options.storage.type === 'hybrid') {
      try {
        const filePath = join(this.options.storage.directory || '.cache/responses', `${this.safeFileKey(key)}.cache`)
        const bunFile = Bun.file(filePath)
        if (await bunFile.exists()) {
          await bunFile.delete()
          this.cacheStats.deletes++
        }
      }
      catch (error) {
        console.warn(`[ResponseCache] Failed to delete file cache: ${error}`)
      }
    }

    this.updateCacheStats()
  }

  private async createCacheEntry(req: EnhancedRequest, res: Response): Promise<{ entry: CacheEntry, response: Response }> {
    // Read the body once and rebuild the outgoing response from the same
    // bytes — cheaper than clone(), which tees the stream and buffers it
    // twice. Bytes are kept as a Uint8Array (the old number[] conversion
    // boxed every byte into a JS number array element).
    const body = await res.arrayBuffer()
    const bodyBytes = new Uint8Array(body)
    const ttl = this.getTTL(req, res)
    const now = Date.now()

    // Snapshot any request headers named in response `Vary` for RFC 9111 §4.1 validation
    const resVary = res.headers.get('Vary')
    let varySnapshot: Record<string, string | null> | undefined
    if (resVary) {
      varySnapshot = {}
      for (const name of resVary.split(',')) {
        const trimmed = name.trim().toLowerCase()
        if (trimmed && trimmed !== '*') {
          varySnapshot[trimmed] = req.headers.get(trimmed) ?? null
        }
      }
    }

    const entry: CacheEntry = {
      key: this.generateCacheKey(req),
      response: {
        status: res.status,
        statusText: res.statusText,
        headers: Object.fromEntries(res.headers.entries()),
        body: bodyBytes,
        contentType: res.headers.get('Content-Type') || 'text/plain',
      },
      createdAt: now,
      expiresAt: now + ttl,
      size: bodyBytes.length,
      ...(varySnapshot ? { varySnapshot } : {}),
    }

    const outHeaders = new Headers(res.headers)

    // Generate ETag if enabled
    if (this.options.etag && this.options.etag.enabled) {
      entry.etag = this.generateETag(bodyBytes)
      if (entry.etag) {
        entry.response.headers.ETag = entry.etag
        outHeaders.set('ETag', entry.etag)
      }
    }

    // Set Last-Modified
    entry.lastModified = new Date(now).toUTCString()
    entry.response.headers['Last-Modified'] = entry.lastModified
    outHeaders.set('Last-Modified', entry.lastModified)

    const outBody = res.status === 204 || res.status === 304 ? null : bodyBytes
    return {
      entry,
      response: new Response(outBody, {
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
      }),
    }
  }

  private createResponseFromEntry(entry: CacheEntry): Response {
    const headers = new Headers(entry.response.headers)

    // Add cache headers
    headers.set('Age', Math.floor((Date.now() - entry.createdAt) / 1000).toString())

    // Convert body back to Uint8Array if it's an array (null for 204/304)
    const rawBody = Array.isArray(entry.response.body)
      ? new Uint8Array(entry.response.body)
      : entry.response.body
    const body = entry.response.status === 204 || entry.response.status === 304 ? null : rawBody

    return new Response(body, {
      status: entry.response.status,
      statusText: entry.response.statusText,
      headers,
    })
  }

  private async backgroundRevalidate(cacheKey: string, req: EnhancedRequest, next: NextFunction): Promise<void> {
    try {
      const response = await next()
      if (response && this.options.shouldCache(req, response)) {
        const { entry } = await this.createCacheEntry(req, response)
        await this.setCachedResponse(cacheKey, entry)
      }
    }
    catch (error) {
      console.warn(`[ResponseCache] Background revalidation failed: ${error}`)
    }
  }

  async invalidateCache(req?: EnhancedRequest): Promise<void> {
    if (req) {
      if (this.compiledInvalidationPatterns.length > 0) {
        // Invalidate specific patterns
        const url = new URL(req.url)

        for (const pattern of this.compiledInvalidationPatterns) {
          if (pattern.test(url.pathname)) {
            await this.clearCache()
            return
          }
        }
      }
      else {
        // No specific patterns, clear all cache for invalidating methods
        await this.clearCache()
      }
    }
    else {
      // Clear all cache
      await this.clearCache()
    }
  }

  async clearCache(): Promise<void> {
    // Get current cache size before clearing
    const currentSize = this.memoryCache.size

    // Clear memory cache
    this.memoryCache.clear()
    this.cacheStats.deletes += currentSize

    // Clear file cache if using file storage
    if (this.options.storage.type === 'file' || this.options.storage.type === 'hybrid') {
      try {
        const { readdir, unlink } = await import('node:fs/promises')
        const files = await readdir(this.options.storage.directory || '.cache/responses')

        for (const file of files) {
          if (file.endsWith('.cache')) {
            const filePath = `${this.options.storage.directory || '.cache/responses'}/${file}`
            await unlink(filePath)
          }
        }
      }
      catch (error) {
        console.warn(`[ResponseCache] Failed to clear file cache: ${error}`)
      }
    }
    this.updateCacheStats()
  }

  getStats(): { hits: number, misses: number, sets: number, deletes: number, size: number, memoryUsage: number, hitRate: number } {
    return {
      hits: this.cacheStats.hits,
      misses: this.cacheStats.misses,
      sets: this.cacheStats.sets,
      deletes: this.cacheStats.deletes,
      size: this.cacheStats.size,
      memoryUsage: this.cacheStats.memoryUsage,
      hitRate: this.cacheStats.hits / (this.cacheStats.hits + this.cacheStats.misses) || 0,
    }
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
    }
    this.memoryCache.clear()
  }
}

// Factory functions
export function responseCache(options?: ResponseCacheOptions): ResponseCache {
  return new ResponseCache(options)
}

export function memoryCache(options?: Omit<ResponseCacheOptions, 'storage'>): ResponseCache {
  return new ResponseCache({
    ...options,
    storage: { type: 'memory' },
  })
}

export function fileCache(directory?: string, options?: Omit<ResponseCacheOptions, 'storage'>): ResponseCache {
  return new ResponseCache({
    ...options,
    storage: { type: 'file', directory },
  })
}

export function hybridCache(options?: ResponseCacheOptions): ResponseCache {
  return new ResponseCache({
    ...options,
    storage: { type: 'hybrid' },
  })
}
