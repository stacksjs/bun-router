import type { MiddlewareSkipCondition } from '../middleware/pipeline'
import type { EnhancedRequest, MiddlewareHandler, Route } from '../types'
import type { Router } from './router'
import { JWT } from '../auth'
import { LRUCache } from '../cache/lru-cache'
import { matchesSkipPath, MiddlewarePipeline } from '../middleware/pipeline'
import { parseBearerToken } from '../request/bearer'
import { clientAddress } from '../request/client-address'

// Type helpers for skip conditions
export type SkipConditionFn = (_req: EnhancedRequest) => boolean
export type SkipConditionsList = MiddlewareSkipCondition[]

/**
 * Skip condition helpers (segment-boundary & traversal-safe)
 */
export const SkipConditions = {
  skipForPaths: (paths: string[]): MiddlewareSkipCondition => ({
    name: `skip_for_paths_${paths.join('_').replace(/\//g, '_')}`,
    condition: (context) => {
      const url = new URL(context.request.url, 'http://localhost')
      return matchesSkipPath(url.pathname, paths)
    },
  }),
  skipForMethods: (methods: string[]): MiddlewareSkipCondition => ({
    name: `skip_for_methods_${methods.join('_')}`,
    condition: context => methods.includes(context.request.method),
  }),
}

/**
 * Dependency helpers
 */
export const Dependencies = {
  cache: (config: { type: string, ttl: number }): { type: string, config: { type: string, ttl: number } } => ({
    type: 'cache',
    config,
  }),
  logger: (level: string): { type: string, config: { level: string } } => ({
    type: 'logger',
    config: { level },
  }),
}

const routerPipelines = new WeakMap<object, MiddlewarePipeline>()

function getRouterPipeline(router: object): MiddlewarePipeline {
  let pipeline = routerPipelines.get(router)
  if (!pipeline) {
    pipeline = new MiddlewarePipeline()
    routerPipelines.set(router, pipeline)
  }
  return pipeline
}

/**
 * Integration layer for middleware pipeline with the router.
 * Uses a lazy per-instance `MiddlewarePipeline` and preserves all `addRoute` overloads.
 */
export function registerMiddlewarePipeline(RouterClass: typeof Router): void {
  Object.defineProperty(RouterClass.prototype, '_middlewarePipeline', {
    get() {
      return getRouterPipeline(this)
    },
    enumerable: false,
    configurable: true,
  })

  // Preserve both the 6-arg `addRoute(method, path, handler, type, name, middleware)`
  // and 1-arg `addRoute(route)` calling conventions.
  const originalAddRoute = RouterClass.prototype.addRoute as (...args: any[]) => any
  RouterClass.prototype.addRoute = function (this: Router, ...args: any[]): any {
    const result = originalAddRoute.apply(this, args)
    const pipeline = getRouterPipeline(this)

    if (args.length === 1 && args[0] && typeof args[0] === 'object') {
      const route = args[0] as Route
      if (route.middleware && route.middleware.length > 0) {
        pipeline.compileMiddleware(`${route.method}:${route.path}`, route.middleware)
      }
    }
    else if (typeof args[0] === 'string' && typeof args[1] === 'string') {
      const method = args[0]
      const path = args[1]
      const middleware = args[5]
      if (Array.isArray(middleware) && middleware.length > 0) {
        pipeline.compileMiddleware(`${method}:${path}`, middleware)
      }
    }

    return result
  } as typeof RouterClass.prototype.addRoute
}

/**
 * Middleware factory for common use cases
 */
export class MiddlewareFactory {
  private pipeline: MiddlewarePipeline

  constructor(pipeline: MiddlewarePipeline = new MiddlewarePipeline()) {
    this.pipeline = pipeline
  }

  /**
   * Create authentication middleware with segment-boundary safe `skipPaths`
   */
  createAuthMiddleware(options: {
    skipPaths?: string[]
    skipMethods?: string[]
    requireRoles?: string[]
    jwtSecret?: string
    verify?: (token: string, req: EnhancedRequest) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
  } = {}): MiddlewareHandler {
    const jwt = options.jwtSecret ? new JWT(options.jwtSecret) : null

    const middleware: MiddlewareHandler = async (req, next) => {
      // Skip authentication only for segment-boundary matching public paths
      if (options.skipPaths && options.skipPaths.length > 0) {
        const url = new URL(req.url, 'http://localhost')
        if (matchesSkipPath(url.pathname, options.skipPaths)) {
          return next()
        }
      }

      if (options.skipMethods && options.skipMethods.includes(req.method)) {
        return next()
      }

      // Extract Bearer token
      const token = parseBearerToken(req.headers.get('Authorization'))
      if (!token) {
        return new Response('Unauthorized', { status: 401 })
      }

      try {
        let user: Record<string, unknown> | null = null
        if (options.verify) {
          user = await options.verify(token, req)
        }
        else if (jwt) {
          user = jwt.verify(token) as Record<string, unknown> | null
        }

        if (!user) {
          return new Response('Unauthorized', { status: 401 })
        }

        // Check required roles
        if (options.requireRoles && options.requireRoles.length > 0) {
          const userRoles = Array.isArray(user.roles) ? user.roles : []
          const hasRequiredRole = options.requireRoles.some(role =>
            userRoles.includes(role),
          )
          if (!hasRequiredRole) {
            return new Response('Forbidden', { status: 403 })
          }
        }

        req.user = user as EnhancedRequest['user']
        return next()
      }
      catch {
        return new Response('Invalid token', { status: 401 })
      }
    }

    Object.defineProperty(middleware, 'name', { value: 'auth' })

    const skipConditions: MiddlewareSkipCondition[] = []
    if (options.skipPaths) {
      skipConditions.push(SkipConditions.skipForPaths(options.skipPaths))
    }
    if (options.skipMethods) {
      skipConditions.push(SkipConditions.skipForMethods(options.skipMethods))
    }
    if (skipConditions.length > 0) {
      this.pipeline.registerSkipConditions(middleware, skipConditions)
    }

    return middleware
  }

  /**
   * Create rate limiting middleware backed by a real bounded `LRUCache` (never fails open)
   */
  createRateLimitMiddleware(options: {
    maxRequests: number
    windowMs: number
    skipPaths?: string[]
    maxTrackedKeys?: number
  }): MiddlewareHandler {
    if (!Number.isFinite(options.maxRequests) || options.maxRequests <= 0) {
      throw new Error(`Invalid rate limit maxRequests: ${options.maxRequests}`)
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new Error(`Invalid rate limit windowMs: ${options.windowMs}`)
    }

    interface RateLimitEntry {
      count: number
      resetTime: number
    }

    const fallbackStore = new LRUCache<RateLimitEntry>({
      maxSize: options.maxTrackedKeys ?? 10_000,
      ttl: options.windowMs * 2,
    })

    this.pipeline.registerDependency('cache', Dependencies.cache({
      type: 'memory',
      ttl: Math.ceil(options.windowMs / 1000),
    }))

    const middleware: MiddlewareHandler = async (req, next) => {
      if (options.skipPaths && options.skipPaths.length > 0) {
        const url = new URL(req.url, 'http://localhost')
        if (matchesSkipPath(url.pathname, options.skipPaths)) {
          return next()
        }
      }

      const externalCache = req.context?.cache
      const clientId = clientAddress(req) ?? 'unknown'
      const key = `rate_limit:${clientId}`
      const now = Date.now()

      const existing = externalCache
        ? externalCache.get<RateLimitEntry>(key)
        : fallbackStore.get(key)

      let entry: RateLimitEntry
      let isNewOrReset = false
      if (!existing || now >= existing.resetTime) {
        entry = { count: 0, resetTime: now + options.windowMs }
        isNewOrReset = true
      }
      else {
        entry = existing
      }

      if (entry.count >= options.maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((entry.resetTime - now) / 1000))
        return new Response('Too Many Requests', {
          status: 429,
          headers: {
            'Retry-After': retryAfterSec.toString(),
          },
        })
      }

      entry.count++
      if (externalCache) {
        externalCache.set(key, entry)
      }
      else if (isNewOrReset) {
        fallbackStore.set(key, entry, options.windowMs * 2)
      }

      return next()
    }

    Object.defineProperty(middleware, 'name', { value: 'rateLimit' })

    if (options.skipPaths) {
      this.pipeline.registerSkipConditions(middleware, [
        SkipConditions.skipForPaths(options.skipPaths),
      ])
    }

    return middleware
  }

  /**
   * Create logging middleware with dependency injection
   */
  createLoggingMiddleware(options: {
    level?: string
    skipPaths?: string[]
    includeBody?: boolean
  } = {}): MiddlewareHandler {
    this.pipeline.registerDependency('logger', Dependencies.logger(options.level || 'info'))

    const middleware: MiddlewareHandler = async (req, next) => {
      if (options.skipPaths && options.skipPaths.length > 0) {
        const url = new URL(req.url, 'http://localhost')
        if (matchesSkipPath(url.pathname, options.skipPaths)) {
          return next()
        }
      }

      const logger = req.context?.logger as { log?: (m: string) => void, info?: (m: string) => void, error?: (m: string) => void } | undefined
      const logFn = logger?.log?.bind(logger) ?? logger?.info?.bind(logger)
      const startTime = performance.now()

      const requestId = req.requestId || crypto.randomUUID()
      req.requestId = requestId

      if (logFn) {
        logFn(`[${requestId}] ${req.method} ${req.url} - Started`)
      }

      try {
        const response = await next()
        const duration = (performance.now() - startTime).toFixed(2)

        if (logFn && response) {
          logFn(`[${requestId}] ${req.method} ${req.url} - ${response.status} (${duration}ms)`)
        }

        return response
      }
      catch (error) {
        const duration = (performance.now() - startTime).toFixed(2)
        if (logger?.error) {
          logger.error(`[${requestId}] ${req.method} ${req.url} - Error: ${error} (${duration}ms)`)
        }
        throw error
      }
    }

    Object.defineProperty(middleware, 'name', { value: 'logging' })

    if (options.skipPaths) {
      this.pipeline.registerSkipConditions(middleware, [
        SkipConditions.skipForPaths(options.skipPaths),
      ])
    }

    return middleware
  }

  /**
   * Create CORS middleware enforcing Fetch/CORS spec rules
   */
  createCorsMiddleware(options: {
    origin?: string | string[]
    methods?: string[]
    allowedHeaders?: string[]
    credentials?: boolean
  } = {}): MiddlewareHandler {
    const credentials = Boolean(options.credentials)

    const resolveAllowedOrigin = (reqOrigin: string | null): string | null => {
      if (!options.origin)
        return null
      if (Array.isArray(options.origin)) {
        return reqOrigin && options.origin.includes(reqOrigin) ? reqOrigin : null
      }
      if (options.origin === '*') {
        // Fetch spec forbids '*' combined with Access-Control-Allow-Credentials: true
        return credentials ? null : '*'
      }
      return reqOrigin && options.origin === reqOrigin ? options.origin : null
    }

    const middleware: MiddlewareHandler = async (req, next) => {
      const origin = req.headers.get('Origin')
      const method = req.method
      const allowedOrigin = resolveAllowedOrigin(origin)

      // Only intercept actual CORS preflight requests (Origin + Access-Control-Request-Method)
      if (method === 'OPTIONS' && origin && req.headers.get('Access-Control-Request-Method')) {
        const headers = new Headers()

        if (allowedOrigin) {
          headers.set('Access-Control-Allow-Origin', allowedOrigin)
          if (allowedOrigin !== '*') {
            headers.append('Vary', 'Origin')
          }
          if (credentials) {
            headers.set('Access-Control-Allow-Credentials', 'true')
          }
        }

        if (options.methods) {
          headers.set('Access-Control-Allow-Methods', options.methods.join(', '))
        }

        if (options.allowedHeaders) {
          headers.set('Access-Control-Allow-Headers', options.allowedHeaders.join(', '))
        }

        return new Response(null, { status: 204, headers })
      }

      // Handle actual requests
      const response = await next()
      if (response && allowedOrigin) {
        const newHeaders = new Headers(response.headers)
        newHeaders.set('Access-Control-Allow-Origin', allowedOrigin)

        if (allowedOrigin !== '*') {
          const existingVary = newHeaders.get('Vary')
          if (!existingVary || !existingVary.toLowerCase().includes('origin')) {
            newHeaders.append('Vary', 'Origin')
          }
        }

        if (credentials) {
          newHeaders.set('Access-Control-Allow-Credentials', 'true')
        }

        const body = response.status === 204 || response.status === 304 ? null : response.body
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: newHeaders,
        })
      }

      return response
    }

    Object.defineProperty(middleware, 'name', { value: 'cors' })
    return middleware
  }
}

/**
 * Helper function to setup common middleware stack
 */
export function setupMiddlewareStack(router: any, options: {
  auth?: {
    jwtSecret: string
    skipPaths?: string[]
    requireRoles?: string[]
  }
  rateLimit?: {
    maxRequests: number
    windowMs: number
    skipPaths?: string[]
  }
  cors?: {
    origin?: string | string[]
    methods?: string[]
    allowedHeaders?: string[]
    credentials?: boolean
  }
  logging?: {
    level?: string
    skipPaths?: string[]
  }
} = {}): MiddlewareHandler[] {
  const factory = new MiddlewareFactory(router?._middlewarePipeline)
  const middleware: MiddlewareHandler[] = []

  // Add CORS middleware first
  if (options.cors) {
    middleware.push(factory.createCorsMiddleware(options.cors))
  }

  // Add logging middleware
  if (options.logging !== undefined) {
    middleware.push(factory.createLoggingMiddleware(options.logging))
  }

  // Add rate limiting middleware
  if (options.rateLimit) {
    middleware.push(factory.createRateLimitMiddleware(options.rateLimit))
  }

  // Add authentication middleware
  if (options.auth) {
    middleware.push(factory.createAuthMiddleware(options.auth))
  }

  return middleware
}
