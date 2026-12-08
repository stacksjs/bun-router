import type { EnhancedRequest } from '../types'
import { LRUCache } from '../cache/lru-cache'

/**
 * Route caching configuration
 */
export interface RouteCacheConfig {
  ttl?: number // Time to live in milliseconds
  maxSize?: number // Maximum number of cached responses
  maxBodySize?: number // Maximum response body size in bytes to cache (default 10MB)
  tags?: string[] // Cache tags for invalidation
  varyBy?: string[] // Headers to vary cache by
  excludeQuery?: string[] // Query parameters to exclude from cache key
  condition?: (req: EnhancedRequest) => boolean // Condition to determine if response should be cached
  manager?: RouteCacheManager // Optional custom cache manager
}

/**
 * Cached response metadata
 */
export interface CachedResponse {
  headers: Array<[string, string]> | Record<string, string>
  status: number
  statusText?: string
  body: string | Uint8Array
  timestamp: number
  ttl?: number
  tags: string[]
  etag?: string
}

const DEFAULT_MAX_BODY_SIZE = 10 * 1024 * 1024 // 10 MB

function matchesIfNoneMatch(clientETag: string, targetETag: string): boolean {
  const stripWeak = (t: string) => t.trim().replace(/^W\//i, '')
  const target = stripWeak(targetETag)
  const tags = clientETag.split(',').map(t => t.trim())
  return tags.includes('*') || tags.some(t => stripWeak(t) === target)
}

/**
 * Cache key generator for route responses
 */
export class RouteCacheKeyGenerator {
  /**
   * Generate structured, collision-free cache key from request
   */
  static generateKey(req: EnhancedRequest, config: RouteCacheConfig): string {
    const url = new URL(req.url)
    const method = req.method === 'HEAD' ? 'GET' : req.method
    const excludeQuery = config.excludeQuery || []

    const relevantQuery: Array<[string, string]> = []
    for (const [key, value] of url.searchParams.entries()) {
      if (!excludeQuery.includes(key)) {
        relevantQuery.push([key, value])
      }
    }
    relevantQuery.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)))

    const varyValues: Array<[string, string]> = []
    if (config.varyBy) {
      for (const header of config.varyBy) {
        const value = req.headers.get(header)
        if (value !== null) {
          const lower = header.toLowerCase()
          const safeVal = (lower === 'authorization' || lower === 'cookie' || lower === 'x-api-key')
            ? new Bun.CryptoHasher('sha256').update(value).digest('hex')
            : value
          varyValues.push([lower, safeVal])
        }
      }
      varyValues.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    }

    // Encode structured tuple with origin (scheme + host + port) so delimiters in values never collide
    return JSON.stringify([method, url.origin, url.pathname, relevantQuery, varyValues])
  }
}

/**
 * Route cache manager with tag-based invalidation
 */
export class RouteCacheManager {
  private cache: LRUCache<CachedResponse>
  private tagIndex: Map<string, Set<string>> = new Map() // tag -> cache keys
  private keyTags: Map<string, Set<string>> = new Map() // cache key -> tags

  constructor(maxSize: number = 1000) {
    this.cache = new LRUCache<CachedResponse>({
      maxSize,
      onEvict: (evictedKey) => {
        this.removeKeyTags(evictedKey)
      },
    })
  }

  private removeKeyTags(key: string): void {
    const tags = this.keyTags.get(key)
    if (tags) {
      for (const tag of tags) {
        const keys = this.tagIndex.get(tag)
        if (keys) {
          keys.delete(key)
          if (keys.size === 0)
            this.tagIndex.delete(tag)
        }
      }
      this.keyTags.delete(key)
    }
  }

  /**
   * Get cached response
   */
  async get(key: string): Promise<CachedResponse | null> {
    const cached = this.cache.get(key)
    if (!cached) {
      return null
    }

    // Check TTL
    if (cached.ttl && Date.now() - cached.timestamp > cached.ttl) {
      this.delete(key)
      return null
    }

    return cached
  }

  /**
   * Set cached response
   */
  async set(key: string, response: CachedResponse): Promise<void> {
    // Clean up any stale tag mappings before overwriting an existing key
    this.removeKeyTags(key)

    // Store in cache (forward per-entry TTL so LRUCache expiry/prune stay accurate)
    this.cache.set(key, response, response.ttl)

    // Update tag indexes
    this.keyTags.set(key, new Set(response.tags))

    for (const tag of response.tags) {
      if (!this.tagIndex.has(tag)) {
        this.tagIndex.set(tag, new Set())
      }
      this.tagIndex.get(tag)!.add(key)
    }
  }

  /**
   * Delete cached response
   */
  delete(key: string): boolean {
    const tags = this.keyTags.get(key)
    if (tags) {
      // Remove from tag indexes
      for (const tag of tags) {
        const tagKeys = this.tagIndex.get(tag)
        if (tagKeys) {
          tagKeys.delete(key)
          if (tagKeys.size === 0) {
            this.tagIndex.delete(tag)
          }
        }
      }
      this.keyTags.delete(key)
    }

    return this.cache.delete(key)
  }

  /**
   * Invalidate cache by tags
   */
  invalidateByTags(tags: string[]): number {
    const keysToDelete = new Set<string>()

    for (const tag of tags) {
      const tagKeys = this.tagIndex.get(tag)
      if (tagKeys) {
        for (const key of tagKeys) {
          keysToDelete.add(key)
        }
      }
    }

    for (const key of keysToDelete) {
      this.delete(key)
    }

    return keysToDelete.size
  }

  /**
   * Clear all cache
   */
  clear(): void {
    this.cache.clear()
    this.tagIndex.clear()
    this.keyTags.clear()
  }

  /**
   * Get cache statistics
   */
  getStats(): ReturnType<LRUCache<CachedResponse>['getStats']> & { totalTags: number, totalKeyTagMappings: number } {
    return {
      ...this.cache.getStats(),
      totalTags: this.tagIndex.size,
      totalKeyTagMappings: this.keyTags.size,
    }
  }
}

/**
 * Global route cache manager instance
 */
export const routeCacheManager: RouteCacheManager = new RouteCacheManager()

const taggedManagers = new Set<WeakRef<RouteCacheManager>>()

function invalidateAllManagersByTags(tags: string[]): number {
  let count = routeCacheManager.invalidateByTags(tags)
  for (const ref of taggedManagers) {
    const mgr = ref.deref()
    if (!mgr) {
      taggedManagers.delete(ref)
      continue
    }
    count += mgr.invalidateByTags(tags)
  }
  return count
}

/**
 * Create route caching middleware
 */
export function createRouteCacheMiddleware(config: RouteCacheConfig) {
  const manager = config.manager
    ?? (config.maxSize !== undefined && config.maxSize > 0
      ? new RouteCacheManager(config.maxSize)
      : routeCacheManager)

  if (manager !== routeCacheManager && config.tags && config.tags.length > 0) {
    taggedManagers.add(new WeakRef(manager))
  }

  const maxBodySize = config.maxBodySize ?? DEFAULT_MAX_BODY_SIZE

  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    // Check if caching condition is met
    if (config.condition && !config.condition(req)) {
      return await next()
    }

    // Only cache GET and HEAD requests by default
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return await next()
    }

    const isHead = req.method === 'HEAD'

    // Respect request Cache-Control bypass directives
    const reqCC = req.headers.get('Cache-Control')?.toLowerCase() ?? ''
    const bypassLookup = reqCC.includes('no-cache')
      || reqCC.includes('no-store')
      || /\bmax-age\s*=\s*0\b/.test(reqCC)

    // Generate cache key
    const cacheKey = RouteCacheKeyGenerator.generateKey(req, config)

    // Try to get from cache unless bypassed
    const cached = bypassLookup ? null : await manager.get(cacheKey)
    if (cached) {
      // Return cached response (preserving multi-value headers)
      const headers = new Headers(cached.headers)

      // Add opaque cache headers (NEVER emit raw cacheKey which could expose vary headers)
      headers.set('X-Cache', 'HIT')

      if (cached.etag) {
        headers.set('ETag', cached.etag)

        // Check if client has matching ETag (supports weak comparison, comma-lists, and '*')
        const clientETag = req.headers.get('If-None-Match')
        if (clientETag && matchesIfNoneMatch(clientETag, cached.etag)) {
          return new Response(null, { status: 304, headers })
        }
      }

      const body = isHead || cached.status === 204 || cached.status === 304 ? null : (cached.body as any)
      return new Response(body, {
        status: cached.status,
        statusText: cached.statusText,
        headers,
      })
    }

    // Execute route handler
    const response = await next()

    // Respect Cache-Control: private|no-store|no-cache, Vary: *, Set-Cookie, and unkeyed auth headers
    const resCC = response.headers.get('Cache-Control')?.toLowerCase() ?? ''
    const isPrivateOrNoStore = reqCC.includes('no-store')
      || resCC.includes('private')
      || resCC.includes('no-store')
      || resCC.includes('no-cache')
    const hasSetCookie = Boolean(response.headers.get('Set-Cookie'))
    const resVary = response.headers.get('Vary')
    const hasVaryStar = Boolean(resVary && resVary.split(',').some(v => v.trim() === '*'))
    const varyLower = (config.varyBy ?? []).map(h => h.toLowerCase())
    const isPublic = resCC.includes('public')
    const hasUnkeyedAuth = !isPublic && (
      (Boolean(req.headers.get('Authorization')) && !varyLower.includes('authorization'))
      || (Boolean(req.headers.get('Cookie')) && !varyLower.includes('cookie'))
      || (Boolean(req.headers.get('X-Api-Key')) && !varyLower.includes('x-api-key'))
    )

    // Respect response s-maxage / max-age if present
    let effectiveTtl = config.ttl
    const sMax = resCC.match(/\bs-maxage\s*=\s*(\d+)/)
    const maxA = resCC.match(/\bmax-age\s*=\s*(\d+)/)
    if (sMax) {
      effectiveTtl = Number.parseInt(sMax[1], 10) * 1000
    }
    else if (maxA) {
      effectiveTtl = Number.parseInt(maxA[1], 10) * 1000
    }
    const zeroTtl = effectiveTtl !== undefined && effectiveTtl <= 0

    // Pre-check Content-Length against maxBodySize to avoid buffering huge bodies
    const clHeader = response.headers.get('Content-Length')?.trim()
    const declaredTooLarge = Boolean(
      clHeader && /^\d+$/.test(clHeader) && Number(clHeader) > maxBodySize,
    )

    // Only cache safe successful GET responses (never cache empty HEAD responses under GET key)
    if (
      !isHead
      && response.status >= 200
      && response.status < 300
      && !isPrivateOrNoStore
      && !hasSetCookie
      && !hasVaryStar
      && !hasUnkeyedAuth
      && !zeroTtl
      && !declaredTooLarge
    ) {
      try {
        // Read body once from a clone only if we're under maxBodySize
        const responseClone = response.clone()
        const bodyBuf = await responseClone.arrayBuffer()
        if (bodyBuf.byteLength > maxBodySize) {
          return response
        }

        const bodyBytes = new Uint8Array(bodyBuf)
        // Preserve upstream ETag if present; otherwise compute fast native Bun.hash ETag
        const upstreamETag = responseClone.headers.get('ETag')
        const etag = upstreamETag || `"${Bun.hash(bodyBytes).toString(16)}"`

        // Preserve multi-value headers as entries array
        const headers: Array<[string, string]> = Array.from(responseClone.headers.entries())

        const cachedResponse: CachedResponse = {
          headers,
          status: response.status,
          statusText: response.statusText,
          body: bodyBytes,
          timestamp: Date.now(),
          ttl: effectiveTtl,
          tags: config.tags || [],
          etag,
        }

        await manager.set(cacheKey, cachedResponse)

        // Add cache headers to original response (never leak raw cacheKey)
        const originalHeaders = new Headers(response.headers)
        originalHeaders.set('X-Cache', 'MISS')
        originalHeaders.set('ETag', etag)

        // Honor If-None-Match even on MISS
        const clientETag = req.headers.get('If-None-Match')
        if (clientETag && matchesIfNoneMatch(clientETag, etag)) {
          void response.body?.cancel?.().catch(() => {})
          return new Response(null, { status: 304, headers: originalHeaders })
        }

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: originalHeaders,
        })
      }
      catch (error) {
        console.error('Error caching response:', error)
        return response
      }
    }

    return response
  }
}

/**
 * Factory functions for common cache configurations
 */
export const RouteCacheFactory = {
  /**
   * Short-term cache (5 minutes)
   */
  short: (tags: string[] = []): RouteCacheConfig => ({
    ttl: 5 * 60 * 1000, // 5 minutes
    maxSize: 500,
    tags,
  }),

  /**
   * Medium-term cache (1 hour)
   */
  medium: (tags: string[] = []): RouteCacheConfig => ({
    ttl: 60 * 60 * 1000, // 1 hour
    maxSize: 1000,
    tags,
  }),

  /**
   * Long-term cache (24 hours)
   */
  long: (tags: string[] = []): RouteCacheConfig => ({
    ttl: 24 * 60 * 60 * 1000, // 24 hours
    maxSize: 2000,
    tags,
  }),

  /**
   * API response cache with common settings
   */
  api: (tags: string[] = []): RouteCacheConfig => ({
    ttl: 15 * 60 * 1000, // 15 minutes
    maxSize: 1000,
    tags,
    varyBy: ['Authorization', 'Accept', 'Accept-Language'],
    excludeQuery: ['_t', 'timestamp', 'cache_bust'],
  }),

  /**
   * Static content cache
   */
  static: (tags: string[] = []): RouteCacheConfig => ({
    ttl: 7 * 24 * 60 * 60 * 1000, // 7 days
    maxSize: 5000,
    tags,
    varyBy: ['Accept-Encoding'],
  }),

  /**
   * User-specific cache
   */
  user: (tags: string[] = []): RouteCacheConfig => ({
    ttl: 30 * 60 * 1000, // 30 minutes
    maxSize: 2000,
    tags,
    varyBy: ['Authorization'],
    condition: req => !!req.headers.get('Authorization'),
  }),
}

/**
 * Cache invalidation utilities
 */
export const CacheInvalidation = {
  /**
   * Invalidate by tags
   */
  byTags: (tags: string[]): number => {
    return invalidateAllManagersByTags(tags)
  },

  /**
   * Invalidate all user-related cache
   */
  forUser: (userId: string): number => {
    return invalidateAllManagersByTags([`user:${userId}`])
  },

  /**
   * Invalidate model-related cache
   */
  forModel: (modelName: string, id?: string): number => {
    const tags = id ? [`${modelName}:${id}`, modelName] : [modelName]
    return invalidateAllManagersByTags(tags)
  },

  /**
   * Clear all cache
   */
  all: (): void => {
    routeCacheManager.clear()
    for (const ref of taggedManagers) {
      const mgr = ref.deref()
      if (!mgr) {
        taggedManagers.delete(ref)
        continue
      }
      mgr.clear()
    }
  },
}
