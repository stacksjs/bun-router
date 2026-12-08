import type { RateLimiter as TsRateLimiter, StorageProvider } from 'ts-rate-limiter'
import type { EnhancedRequest, Middleware, MiddlewareHandler, NextFunction } from '../types'
import { getCurrentConfig } from '../config'

export interface RateLimitOptions {
  windowMs?: number
  maxRequests?: number
  standardHeaders?: boolean
  legacyHeaders?: boolean
  skipFailedRequests?: boolean
  keyGenerator?: (request: Request) => string | Promise<string>
  handler?: (request: Request, limit: { remaining: number, limit: number, resetTime: number }) => Response | Promise<Response>
  skip?: (request: Request) => boolean | Promise<boolean>
  /**
   * Custom storage backend (ts-rate-limiter `StorageProvider`), or the
   * string `'redis'` to use the built-in Redis store configured via
   * the `redis` option.
   */
  storage?: StorageProvider | 'redis'
  algorithm?: 'fixed-window' | 'sliding-window' | 'token-bucket'
  draftMode?: boolean
  redis?: {
    url?: string
    prefix?: string
  }
  tokenBucket?: {
    tokensPerInterval?: number
    interval?: number
    burst?: number
  }
}

// Factory function to create a callable middleware instance
function createRateLimitMiddleware(options: RateLimitOptions = {}): MiddlewareHandler {
  const instance = new RateLimit(options)
  const middlewareHandler = async (req: EnhancedRequest, next: NextFunction): Promise<Response> => {
    return instance.handle(req, next)
  }
  return middlewareHandler
}

export default class RateLimit implements Middleware {
  private limiterPromise?: Promise<TsRateLimiter>
  private options: RateLimitOptions

  constructor(options: RateLimitOptions = {}) {
    // Get rate limit config from server config if available
    const currentConfig = getCurrentConfig()
    const rateLimitConfig = currentConfig.server?.rateLimit || {}
    const securityRateLimitConfig = currentConfig.server?.security?.rateLimit || {}

    // Merge options with configuration (options take precedence)
    this.options = {
      // Basic settings
      windowMs: options.windowMs ?? rateLimitConfig.timeWindow ?? securityRateLimitConfig.timeWindow ?? 60 * 1000,
      maxRequests: options.maxRequests ?? rateLimitConfig.max ?? securityRateLimitConfig.max ?? 100,

      // Headers
      standardHeaders: options.standardHeaders ?? true,
      legacyHeaders: options.legacyHeaders ?? false,

      // Behavior options
      skipFailedRequests: options.skipFailedRequests
        ?? (rateLimitConfig.advanced?.skipFailedRequests)
        ?? (securityRateLimitConfig.advanced?.skipFailedRequests)
        ?? false,
      draftMode: options.draftMode ?? false,

      // Custom handlers
      keyGenerator: options.keyGenerator,

      // Custom handler — leave undefined when caller did not supply one so
      // `defaultHandler()` runs and emits Retry-After + RateLimit-* headers
      handler: options.handler,

      skip: options.skip,

      // Algorithm - advanced config can override
      algorithm: options.algorithm || 'fixed-window',

      // Storage configuration from config
      storage: options.storage,
    }

    // Enable storage from config if available
    if (!this.options.storage && rateLimitConfig.stores?.type === 'redis' && rateLimitConfig.stores.redis) {
      this.options.storage = 'redis'

      // Set up redis config if available
      if (rateLimitConfig.stores.redis) {
        this.options.redis = {
          url: rateLimitConfig.stores.redis.url,
          prefix: rateLimitConfig.stores.redis.prefix || 'ratelimit:',
        }
      }
    }

    // Advanced options from config
    if (rateLimitConfig.advanced) {
      if (rateLimitConfig.advanced.tokensPerInterval && this.options.algorithm === 'token-bucket') {
        this.options.tokenBucket = {
          tokensPerInterval: rateLimitConfig.advanced.tokensPerInterval,
          interval: rateLimitConfig.advanced.interval || this.options.windowMs,
          burst: rateLimitConfig.advanced.burst,
        }
      }
    }

  }

  private getLimiter(): Promise<TsRateLimiter> {
    if (!this.limiterPromise) {
      this.limiterPromise = this.initLimiter().catch((err) => {
        this.limiterPromise = undefined
        throw err
      })
    }
    return this.limiterPromise
  }

  private async initLimiter(): Promise<TsRateLimiter> {
    // Create a copy of the options to avoid modifying the original
    const limiterOptions: any = { ...this.options }

    // Assign specific properties for the rate limiter
    limiterOptions.windowMs = this.options.windowMs as number
    limiterOptions.maxRequests = this.options.maxRequests as number
    limiterOptions.standardHeaders = this.options.standardHeaders
    limiterOptions.legacyHeaders = this.options.legacyHeaders
    limiterOptions.skipFailedRequests = this.options.skipFailedRequests
    limiterOptions.keyGenerator = this.options.keyGenerator
    limiterOptions.skip = this.options.skip
    limiterOptions.algorithm = this.options.algorithm
    limiterOptions.draftMode = this.options.draftMode

    // Set up custom handler
    limiterOptions.handler = this.options.handler
      ? async (req: Request, result: any) => {
        return this.options.handler?.(req, {
          remaining: result.remaining,
          limit: result.limit,
          resetTime: result.resetTime,
        }) || this.defaultHandler(req, result)
      }
      : undefined

    const { createRateLimiter } = await import('ts-rate-limiter')
    return await createRateLimiter(limiterOptions)
  }

  private defaultHandler(_req: Request, result: any): Response {
    const headers: Record<string, string> = {}
    const retryAfterSec = Math.max(1, Math.ceil((result.resetTime - Date.now()) / 1000))

    headers['Retry-After'] = String(retryAfterSec)

    if (this.options.standardHeaders) {
      headers['RateLimit-Limit'] = String(result.limit)
      headers['RateLimit-Remaining'] = String(Math.max(0, result.limit - result.current))
      headers['RateLimit-Reset'] = String(Math.ceil(result.resetTime / 1000))
    }

    if (this.options.legacyHeaders) {
      headers['X-RateLimit-Limit'] = String(result.limit)
      headers['X-RateLimit-Remaining'] = String(Math.max(0, result.limit - result.current))
      headers['X-RateLimit-Reset'] = String(Math.ceil(result.resetTime / 1000))
    }

    const message = getCurrentConfig().server?.rateLimit?.message || 'Too Many Requests'

    return new Response(message, {
      status: 429,
      headers,
    })
  }

  // The middleware interface implementation
  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    // If rate limiting is disabled in config, skip it
    if (getCurrentConfig().server?.rateLimit?.enabled === false) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    let result: any = null
    try {
      const limiter = await this.getLimiter()
      result = await limiter.check(req)
    }
    catch (error) {
      console.error('[RateLimit] Error during rate limiting:', error)
      // Proceed to next middleware ONCE if limiter backend fails
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    if (!result.allowed) {
      return this.options.handler
        ? await this.options.handler(req, {
            remaining: result.remaining,
            limit: result.limit,
            resetTime: result.resetTime,
          })
        : this.defaultHandler(req, result)
    }

    // Run downstream handler OUTSIDE rate-limit try/catch so handler errors
    // propagate normally and next() is NEVER invoked twice!
    const response = await next()

    if (!response) {
      return new Response('Not Found', { status: 404 })
    }

    // Add rate limit headers to response
    const headers = new Headers(response.headers)

    if (this.options.standardHeaders) {
      headers.set('RateLimit-Limit', String(result.limit))
      headers.set('RateLimit-Remaining', String(Math.max(0, result.limit - result.current)))
      headers.set('RateLimit-Reset', String(Math.ceil(result.resetTime / 1000)))
    }

    if (this.options.legacyHeaders) {
      headers.set('X-RateLimit-Limit', String(result.limit))
      headers.set('X-RateLimit-Remaining', String(Math.max(0, result.limit - result.current)))
      headers.set('X-RateLimit-Reset', String(Math.ceil(result.resetTime / 1000)))
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

// Export a factory function to create middleware handlers
export function rateLimit(options: RateLimitOptions = {}): MiddlewareHandler {
  return createRateLimitMiddleware(options)
}
