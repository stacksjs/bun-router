import type { EnhancedRequest, MiddlewareHandler } from '../types'
import type { LRUCacheOptions } from './lru-cache'
import { clientAddress } from '../request/client-address'
import { LRUCache } from './lru-cache'

/**
 * Middleware result memoization for expensive operations
 * Caches middleware results based on request characteristics
 */

export interface MemoizationOptions extends Omit<LRUCacheOptions, 'maxSize'> {
  maxSize: number
  keyGenerator?: (req: EnhancedRequest) => string
  shouldMemoize?: (req: EnhancedRequest, result: any) => boolean
  resultSerializer?: (result: any) => any
  resultDeserializer?: (serialized: any) => any
}

export interface MemoizedResult<T = any> {
  value: T
  timestamp: number
  requestFingerprint: string
  executionTime: number
  hitCount: number
}

export interface MemoizationStats {
  totalRequests: number
  cacheHits: number
  cacheMisses: number
  hitRate: number
  averageExecutionTime: number
  totalTimeSaved: number
  memoryUsage: number
}

/**
 * Middleware memoization system for caching expensive operations
 */
export class MiddlewareMemoizer {
  private cache: LRUCache<MemoizedResult>
  private inFlight = new Map<string, Promise<any>>()
  private tagIndex = new Map<string, Set<string>>()
  private stats: MemoizationStats = {
    totalRequests: 0,
    cacheHits: 0,
    cacheMisses: 0,
    hitRate: 0,
    averageExecutionTime: 0,
    totalTimeSaved: 0,
    memoryUsage: 0,
  }

  constructor(private options: MemoizationOptions) {
    this.cache = new LRUCache<MemoizedResult>({
      maxSize: options.maxSize,
      ttl: options.ttl,
      onEvict: options.onEvict,
      allowStale: options.allowStale,
      updateAgeOnGet: options.updateAgeOnGet,
    })
  }

  /**
   * Create a memoized version of a middleware function
   */
  memoize<_T = any>(
    middleware: MiddlewareHandler,
    options: {
      name?: string
      keyGenerator?: (req: EnhancedRequest) => string
      shouldMemoize?: (req: EnhancedRequest, result: any) => boolean
      ttl?: number
      tags?: string[]
    } = {},
  ): MiddlewareHandler {
    const middlewareName = options.name || middleware.name || 'anonymous'

    return async (req: EnhancedRequest, next) => {
      this.stats.totalRequests++

      // Generate cache key
      const cacheKey = this.generateCacheKey(req, middlewareName, options.keyGenerator, options.tags)

      // Try to get cached result
      const cachedResult = this.cache.get(cacheKey)

      if (cachedResult) {
        this.stats.cacheHits++
        cachedResult.hitCount++
        this.stats.totalTimeSaved += cachedResult.executionTime
        this.updateHitRate()

        // Deserialize and return cached result
        const result = this.options.resultDeserializer
          ? this.options.resultDeserializer(cachedResult.value)
          : cachedResult.value

        // Clone Response objects to avoid "Body already used" errors
        if (result instanceof Response) {
          return result.clone()
        }

        return result
      }

      // Single-flight stampede deduplication for concurrent misses on the same key
      const existingInFlight = this.inFlight.get(cacheKey)
      if (existingInFlight) {
        this.stats.cacheHits++
        this.updateHitRate()
        const shared = await existingInFlight
        return shared instanceof Response ? shared.clone() : shared
      }

      // Cache miss - execute middleware
      this.stats.cacheMisses++
      const startTime = performance.now()

      const runPromise = (async () => {
        const result = await middleware(req, next)
        const executionTime = performance.now() - startTime

        // Average execution time across actual executions (cacheMisses), not totalRequests
        this.stats.averageExecutionTime
          = (this.stats.averageExecutionTime * (this.stats.cacheMisses - 1) + executionTime)
            / this.stats.cacheMisses

        // Check if result should be memoized
        const shouldMemoize = options.shouldMemoize || this.options.shouldMemoize
        let allowMemoize: boolean
        if (shouldMemoize) {
          allowMemoize = shouldMemoize(req, result)
        }
        else if (result instanceof Response) {
          const cc = (result.headers.get('cache-control') || '').toLowerCase()
          allowMemoize = (req.method === 'GET' || req.method === 'HEAD')
            && result.status >= 200
            && result.status < 400
            && !cc.includes('private')
            && !cc.includes('no-store')
            && !cc.includes('no-cache')
            && !result.headers.has('set-cookie')
        }
        else {
          allowMemoize = req.method === 'GET' || req.method === 'HEAD'
        }

        if (allowMemoize) {
          let serializedResult = this.options.resultSerializer
            ? this.options.resultSerializer(result)
            : result

          if (result instanceof Response && !this.options.resultSerializer) {
            serializedResult = result.clone()
          }

          const memoizedResult: MemoizedResult = {
            value: serializedResult,
            timestamp: Date.now(),
            requestFingerprint: this.generateRequestFingerprint(req),
            executionTime,
            hitCount: 0,
          }

          this.cache.set(cacheKey, memoizedResult, options.ttl)
          if (options.tags && options.tags.length > 0) {
            for (const tag of options.tags) {
              let set = this.tagIndex.get(tag)
              if (!set) {
                set = new Set()
                this.tagIndex.set(tag, set)
              }
              set.add(cacheKey)
            }
          }
        }

        this.updateHitRate()
        return result
      })()

      this.inFlight.set(cacheKey, runPromise)
      try {
        const result = await runPromise
        return result instanceof Response ? result.clone() : result
      }
      finally {
        this.inFlight.delete(cacheKey)
      }
    }
  }

  /**
   * Create a memoized async function (not middleware) with single-flight deduplication
   */
  memoizeFunction<TArgs extends any[], TResult>(
    fn: (...args: TArgs) => Promise<TResult>,
    options: {
      name?: string
      keyGenerator?: (...args: TArgs) => string
      shouldMemoize?: (result: TResult, ...args: TArgs) => boolean
      ttl?: number
      tags?: string[]
    } = {},
  ): (...args: TArgs) => Promise<TResult> {
    const functionName = options.name || fn.name || 'anonymous'

    return async (...args: TArgs): Promise<TResult> => {
      this.stats.totalRequests++

      const cacheKey = options.keyGenerator
        ? `${functionName}:${options.keyGenerator(...args)}`
        : `${functionName}:${JSON.stringify(args)}`

      const cachedResult = this.cache.get(cacheKey)

      if (cachedResult) {
        this.stats.cacheHits++
        cachedResult.hitCount++
        this.stats.totalTimeSaved += cachedResult.executionTime
        this.updateHitRate()

        return this.options.resultDeserializer
          ? this.options.resultDeserializer(cachedResult.value)
          : cachedResult.value
      }

      const existingInFlight = this.inFlight.get(cacheKey)
      if (existingInFlight) {
        this.stats.cacheHits++
        this.updateHitRate()
        return await existingInFlight
      }

      // Cache miss - execute function
      this.stats.cacheMisses++
      const startTime = performance.now()

      const runPromise = (async () => {
        const result = await fn(...args)
        const executionTime = performance.now() - startTime

        this.stats.averageExecutionTime
          = (this.stats.averageExecutionTime * (this.stats.cacheMisses - 1) + executionTime)
            / this.stats.cacheMisses

        if (!options.shouldMemoize || options.shouldMemoize(result, ...args)) {
          const serializedResult = this.options.resultSerializer
            ? this.options.resultSerializer(result)
            : result

          const memoizedResult: MemoizedResult = {
            value: serializedResult,
            timestamp: Date.now(),
            requestFingerprint: JSON.stringify(args),
            executionTime,
            hitCount: 0,
          }

          this.cache.set(cacheKey, memoizedResult, options.ttl)
          if (options.tags && options.tags.length > 0) {
            for (const tag of options.tags) {
              let set = this.tagIndex.get(tag)
              if (!set) {
                set = new Set()
                this.tagIndex.set(tag, set)
              }
              set.add(cacheKey)
            }
          }
        }

        this.updateHitRate()
        return result
      })()

      this.inFlight.set(cacheKey, runPromise)
      try {
        return await runPromise
      }
      finally {
        this.inFlight.delete(cacheKey)
      }
    }
  }

  /**
   * Invalidate cached results by pattern
   */
  invalidate(pattern: string | RegExp): number {
    let invalidatedCount = 0
    const keys = this.cache.keys()

    for (const key of keys) {
      if (typeof pattern === 'string') {
        if (key.includes(pattern)) {
          this.cache.delete(key)
          invalidatedCount++
        }
      }
      else if (pattern instanceof RegExp) {
        if (pattern.test(key)) {
          this.cache.delete(key)
          invalidatedCount++
        }
      }
    }

    return invalidatedCount
  }

  /**
   * Invalidate cached results for specific user
   */
  invalidateForUser(userId: string): number {
    return this.invalidate(`user:${userId}`)
  }

  /**
   * Invalidate cached results by tag (matches both indexed tags and `tag:<tag>` key segments)
   */
  invalidateByTag(tag: string): number {
    let invalidatedCount = 0
    const indexed = this.tagIndex.get(tag)
    if (indexed) {
      for (const key of indexed) {
        if (this.cache.delete(key)) {
          invalidatedCount++
        }
      }
      this.tagIndex.delete(tag)
    }
    invalidatedCount += this.invalidate(`tag:${tag}`)
    return invalidatedCount
  }

  /**
   * Get most frequently used cached results
   */
  getPopularResults(limit: number = 10): Array<{
    key: string
    hitCount: number
    executionTime: number
    timeSaved: number
  }> {
    const results: Array<{
      key: string
      hitCount: number
      executionTime: number
      timeSaved: number
    }> = []

    for (const key of this.cache.keys()) {
      // Use peek() so inspecting stats never mutates LRU ordering or hit counts
      const result = this.cache.peek(key)
      if (result) {
        results.push({
          key,
          hitCount: result.hitCount,
          executionTime: result.executionTime,
          timeSaved: result.hitCount * result.executionTime,
        })
      }
    }

    return results
      .sort((a, b) => b.timeSaved - a.timeSaved)
      .slice(0, limit)
  }

  /**
   * Get memoization statistics
   */
  getStats(): MemoizationStats {
    return {
      ...this.stats,
      memoryUsage: this.cache.getStats().memoryUsage,
    }
  }

  /**
   * Clear cache and reset statistics
   */
  clear(): void {
    this.cache.clear()
    this.tagIndex.clear()
    this.inFlight.clear()
    this.stats = {
      totalRequests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      hitRate: 0,
      averageExecutionTime: 0,
      totalTimeSaved: 0,
      memoryUsage: 0,
    }
  }

  /**
   * Prune expired entries
   */
  prune(): number {
    return this.cache.prune()
  }

  /**
   * Generate cache key for middleware
   */
  private generateCacheKey(
    req: EnhancedRequest,
    middlewareName: string,
    customKeyGenerator?: (req: EnhancedRequest) => string,
    tags?: string[],
  ): string {
    const tagSuffix = tags && tags.length > 0 ? `:${tags.map(t => `tag:${t}`).join(':')}` : ''

    if (customKeyGenerator) {
      return `${middlewareName}:${customKeyGenerator(req)}${tagSuffix}`
    }

    if (this.options.keyGenerator) {
      return `${middlewareName}:${this.options.keyGenerator(req)}${tagSuffix}`
    }

    // Default key generation — includes `user:<id>` prefix so `invalidateForUser(id)` matches
    const url = new URL(req.url)
    const keyParts = [
      middlewareName,
      req.method,
      url.pathname,
      url.search,
      `user:${req.user?.id || 'anonymous'}`,
    ]

    return `${keyParts.join(':')}${tagSuffix}`
  }

  /**
   * Generate request fingerprint for cache validation
   */
  private generateRequestFingerprint(req: EnhancedRequest): string {
    const fingerprint = {
      method: req.method,
      url: req.url,
      userAgent: req.headers.get('user-agent'),
      userId: req.user?.id,
      timestamp: Math.floor(Date.now() / 60000), // Round to minute
    }

    return JSON.stringify(fingerprint)
  }

  /**
   * Update hit rate statistics
   */
  private updateHitRate(): void {
    const totalRequests = this.stats.cacheHits + this.stats.cacheMisses
    this.stats.hitRate = totalRequests > 0 ? this.stats.cacheHits / totalRequests : 0
  }
}

/**
 * Common memoization patterns and utilities
 */
export class MemoizationPatterns {
  /**
   * Memoize database queries
   */
  static createDatabaseMemoizer(options: MemoizationOptions = { maxSize: 1000 }): MiddlewareMemoizer {
    return new MiddlewareMemoizer({
      ...options,
      keyGenerator: (req) => {
        // Include user context and query parameters in key
        const url = new URL(req.url)
        return `db:${req.user?.id || 'anon'}:${url.pathname}:${url.search}`
      },
      shouldMemoize: (req, result) => {
        // Only memoize successful results
        return result && !result.error
      },
      ttl: 5 * 60 * 1000, // 5 minutes
    })
  }

  /**
   * Memoize API calls (scoped by caller identity & hashed auth header, skips private/Set-Cookie)
   */
  static createApiMemoizer(options: MemoizationOptions = { maxSize: 500 }): MiddlewareMemoizer {
    return new MiddlewareMemoizer({
      ...options,
      keyGenerator: (req) => {
        const url = new URL(req.url)
        const auth = req.headers.get('authorization')
        const authScope = req.user?.id
          ? `u:${req.user.id}`
          : (auth ? `h:${Bun.hash(auth).toString(16)}` : 'anon')
        return `api:${req.method}:${authScope}:${url.pathname}:${url.search}`
      },
      shouldMemoize: (req, result) => {
        if (req.method !== 'GET' || !result || result.status >= 400)
          return false
        if (result instanceof Response) {
          const cc = (result.headers.get('cache-control') || '').toLowerCase()
          if (cc.includes('private') || cc.includes('no-store') || cc.includes('no-cache') || result.headers.has('set-cookie')) {
            return false
          }
        }
        return true
      },
      ttl: 2 * 60 * 1000, // 2 minutes
    })
  }

  /**
   * Memoize authentication checks (hashes Bearer tokens so raw secrets are never stored in cache keys)
   */
  static createAuthMemoizer(options: MemoizationOptions = { maxSize: 2000 }): MiddlewareMemoizer {
    return new MiddlewareMemoizer({
      ...options,
      keyGenerator: (req) => {
        const auth = req.headers.get('authorization')
        if (!auth)
          return 'auth:anonymous'
        return `auth:${Bun.hash(auth).toString(16)}`
      },
      shouldMemoize: (_req, result) => {
        // Memoize successful auth results
        return Boolean(result && result.user)
      },
      ttl: 10 * 60 * 1000, // 10 minutes
    })
  }

  /**
   * Memoize rate limiting checks (scoped by client IP and request path)
   */
  static createRateLimitMemoizer(options: MemoizationOptions = { maxSize: 5000 }): MiddlewareMemoizer {
    return new MiddlewareMemoizer({
      ...options,
      keyGenerator: (req) => {
        const clientId = clientAddress(req) ?? 'unknown'
        const pathname = new URL(req.url).pathname
        return `ratelimit:${clientId}:${pathname}`
      },
      shouldMemoize: (_req, _result) => {
        // Always memoize rate limit results
        return true
      },
      ttl: 60 * 1000, // 1 minute
    })
  }

  /**
   * Memoize expensive computations
   */
  static createComputationMemoizer(options: MemoizationOptions = { maxSize: 200 }): MiddlewareMemoizer {
    return new MiddlewareMemoizer({
      ...options,
      keyGenerator: (req) => {
        // Include request body hash for POST requests
        const url = new URL(req.url)
        let key = `compute:${req.method}:${url.pathname}:${url.search}`

        if (req.jsonBody) {
          key += `:${JSON.stringify(req.jsonBody)}`
        }

        return key
      },
      shouldMemoize: (req, result) => {
        // Memoize successful computations
        return result && !result.error
      },
      ttl: 30 * 60 * 1000, // 30 minutes
    })
  }
}

/**
 * Decorator for memoizing class methods (per-instance cache isolation,
 * supports both TC39 stage-3 and legacy experimental decorators).
 */
export function Memoize(options?: {
  memoizer?: MiddlewareMemoizer
  keyGenerator?: (...args: any[]) => string
  ttl?: number
}): any {
  const sharedMemoizer = options?.memoizer
  let instanceCounter = 0

  const wrapMethod = (originalMethod: (...args: any[]) => any, methodLabel: string) => {
    const perInstance = new WeakMap<object, (...args: any[]) => Promise<any>>()

    return function (this: any, ...args: any[]) {
      const owner = (this && typeof this === 'object') ? this : globalThis
      let memoizedMethod = perInstance.get(owner)
      if (!memoizedMethod) {
        const instanceId = ++instanceCounter
        const memoizer = sharedMemoizer ?? new MiddlewareMemoizer({ maxSize: 100 })
        memoizedMethod = memoizer.memoizeFunction(
          originalMethod.bind(this),
          {
            name: `${methodLabel}#${instanceId}`,
            keyGenerator: options?.keyGenerator,
            ttl: options?.ttl,
          },
        )
        perInstance.set(owner, memoizedMethod)
      }
      return memoizedMethod(...args)
    }
  }

  return function (targetOrMethod: any, propertyKeyOrContext: any, descriptor?: PropertyDescriptor): any {
    if (typeof targetOrMethod === 'function' && descriptor === undefined) {
      const name = typeof propertyKeyOrContext?.name === 'string' ? propertyKeyOrContext.name : (targetOrMethod.name || 'method')
      return wrapMethod(targetOrMethod, name)
    }

    const desc = descriptor ?? Object.getOwnPropertyDescriptor(targetOrMethod, propertyKeyOrContext)
    if (!desc || typeof desc.value !== 'function') {
      throw new TypeError('@Memoize can only decorate methods')
    }

    const label = `${targetOrMethod?.constructor?.name || 'Class'}.${String(propertyKeyOrContext)}`
    desc.value = wrapMethod(desc.value, label)
    return desc
  }
}

/**
 * Factory functions for creating memoizers
 */
export const createMemoizer = {
  /**
   * Create memoizer for development
   */
  development: (): MiddlewareMemoizer =>
    new MiddlewareMemoizer({
      maxSize: 100,
      ttl: 60 * 1000, // 1 minute
      updateAgeOnGet: true,
    }),

  /**
   * Create memoizer for production
   */
  production: (): MiddlewareMemoizer =>
    new MiddlewareMemoizer({
      maxSize: 10000,
      ttl: 15 * 60 * 1000, // 15 minutes
      updateAgeOnGet: true,
    }),

  /**
   * Create custom memoizer
   */
  custom: (options: MemoizationOptions): MiddlewareMemoizer =>
    new MiddlewareMemoizer(options),
}
