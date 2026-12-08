import type { EnhancedRequest, MiddlewareHandler, NextFunction } from '../types'
import process from 'node:process'
import { JWT } from '../auth'
import { parseBearerToken } from '../request/bearer'
import { clientAddress } from '../request/client-address'

/**
 * Middleware pipeline with composition caching, conditional execution,
 * dependency injection, and short-circuiting capabilities
 */

/**
 * Metadata symbol for declaring explicit middleware dependencies (replaces fragile `Function.toString()` parsing)
 */
export const MIDDLEWARE_DEPENDENCIES: unique symbol = Symbol('bun-router.middlewareDependencies')

export interface MiddlewareContext {
  request: EnhancedRequest
  route?: any
  skipConditions?: MiddlewareSkipCondition[]
  dependencies?: Map<string, any>
  metadata?: Record<string, any>
}

export interface MiddlewareSkipCondition {
  name: string
  condition: (context: MiddlewareContext) => boolean | Promise<boolean>
  /** Optional middleware name(s) this skip condition applies to; omit for global/route-wide scope */
  target?: string | string[]
}

export interface MiddlewareDependency {
  name: string
  factory: (context: MiddlewareContext) => any | Promise<any>
  singleton?: boolean
  dependencies?: string[]
}

export interface CompiledMiddleware {
  handler: MiddlewareHandler
  name: string
  skipConditions: MiddlewareSkipCondition[]
  dependencies: string[]
  priority: number
}

export interface MiddlewarePipelineStats {
  totalExecutions: number
  cacheHits: number
  cacheMisses: number
  shortCircuits: number
  skippedMiddleware: number
  averageExecutionTime: number
  dependencyResolutions: number
}

/**
 * Attach explicit dependency names to a middleware handler so `MiddlewarePipeline`
 * resolves only declared dependencies instead of parsing function source text.
 */
export function withMiddlewareDependencies<T extends MiddlewareHandler>(
  handler: T,
  dependencies: string[],
): T {
  Reflect.set(handler, MIDDLEWARE_DEPENDENCIES, [...dependencies])
  return handler
}

/**
 * Middleware pipeline with advanced optimization features
 */
export class MiddlewarePipeline {
  private compiledPipelines = new Map<string, CompiledMiddleware[]>()
  private dependencyRegistry = new Map<string, MiddlewareDependency>()
  private singletonInstances = new Map<string, any>()
  private pendingSingletons = new Map<string, Promise<any>>()
  private middlewareSkipConditions = new WeakMap<MiddlewareHandler, MiddlewareSkipCondition[]>()
  private stats: MiddlewarePipelineStats = {
    totalExecutions: 0,
    cacheHits: 0,
    cacheMisses: 0,
    shortCircuits: 0,
    skippedMiddleware: 0,
    averageExecutionTime: 0,
    dependencyResolutions: 0,
  }

  /**
   * Register a dependency for injection into middleware
   */
  registerDependency(dependency: MiddlewareDependency): void
  registerDependency(name: string, dependency: MiddlewareDependency | { factory?: (context: MiddlewareContext) => any, [key: string]: any }): void
  registerDependency(
    nameOrDep: string | MiddlewareDependency,
    maybeDep?: MiddlewareDependency | { factory?: (context: MiddlewareContext) => any, [key: string]: any },
  ): void {
    if (typeof nameOrDep === 'string') {
      if (maybeDep && typeof maybeDep.factory === 'function') {
        this.dependencyRegistry.set(nameOrDep, {
          ...(maybeDep as MiddlewareDependency),
          name: nameOrDep,
        })
      }
      else {
        this.dependencyRegistry.set(nameOrDep, {
          name: nameOrDep,
          factory: () => maybeDep,
          singleton: true,
        })
      }
      return
    }
    this.dependencyRegistry.set(nameOrDep.name, nameOrDep)
  }

  /**
   * Attach skip conditions scoped strictly to a specific middleware handler
   */
  registerSkipConditions(handler: MiddlewareHandler, conditions: MiddlewareSkipCondition[]): void {
    const existing = this.middlewareSkipConditions.get(handler) ?? []
    this.middlewareSkipConditions.set(handler, [...existing, ...conditions])
  }

  /**
   * Compile middleware chain for a specific route
   */
  compileMiddleware(
    routeKey: string,
    middleware: MiddlewareHandler[],
    skipConditions: MiddlewareSkipCondition[] = [],
  ): void {
    const compiled: CompiledMiddleware[] = []

    for (let i = 0; i < middleware.length; i++) {
      const handler = middleware[i]
      const name = handler.name || `middleware_${i}`

      // Combine handler-scoped skip conditions with matching route-level conditions
      const scoped = this.middlewareSkipConditions.get(handler) ?? []
      const matchingRouteConditions = skipConditions.filter((condition) => {
        if (condition.target !== undefined) {
          return Array.isArray(condition.target)
            ? condition.target.includes(name)
            : condition.target === name
        }
        return condition.name === 'global' || condition.name.startsWith('skip_for_') || condition.name === name
      })

      compiled.push({
        handler,
        name,
        skipConditions: [...scoped, ...matchingRouteConditions],
        dependencies: this.extractDependencies(handler),
        priority: i,
      })
    }

    this.compiledPipelines.set(routeKey, compiled)
  }

  /**
   * Execute compiled middleware pipeline
   */
  async execute(
    routeKey: string,
    request: EnhancedRequest,
    finalHandler: () => Promise<Response>,
  ): Promise<Response> {
    const startTime = performance.now()
    this.stats.totalExecutions++

    const pipeline = this.compiledPipelines.get(routeKey)
    if (!pipeline) {
      this.stats.cacheMisses++
      return await finalHandler()
    }

    this.stats.cacheHits++

    const context: MiddlewareContext = {
      request,
      dependencies: new Map(),
      metadata: {},
    }

    // Resolve dependencies and attach to request so middleware can access them
    await this.resolveDependencies(context, pipeline)
    Reflect.set(request, 'dependencies', context.dependencies)

    const dispatch = async (index: number): Promise<Response | null> => {
      if (index >= pipeline.length) {
        return await finalHandler()
      }

      const middleware = pipeline[index]

      // Check skip conditions
      if (await this.shouldSkip(middleware, context)) {
        this.stats.skippedMiddleware++
        return await dispatch(index + 1)
      }

      // Per-frame double-next guard + real short-circuit detection
      let nextCalled = false
      const frameNext: NextFunction = async (): Promise<Response | null> => {
        if (nextCalled) {
          throw new Error(`Middleware "${middleware.name}" called next() multiple times`)
        }
        nextCalled = true
        return await dispatch(index + 1)
      }

      const result = await middleware.handler(request, frameNext)

      if (result instanceof Response && !nextCalled) {
        this.stats.shortCircuits++
      }

      return result
    }

    const result = await dispatch(0)
    const executionTime = performance.now() - startTime
    this.updateAverageExecutionTime(executionTime)

    return result || new Response('Internal Server Error', { status: 500 })
  }

  /**
   * Check if middleware should be skipped
   */
  private async shouldSkip(
    middleware: CompiledMiddleware,
    context: MiddlewareContext,
  ): Promise<boolean> {
    for (const skipCondition of middleware.skipConditions) {
      if (await skipCondition.condition(context)) {
        return true
      }
    }
    return false
  }

  /**
   * Resolve a single dependency with in-flight singleton deduplication and cycle protection
   */
  private async resolveSingleDependency(
    depName: string,
    context: MiddlewareContext,
    resolving: Set<string>,
  ): Promise<void> {
    if (context.dependencies!.has(depName)) {
      return
    }

    const dependency = this.dependencyRegistry.get(depName)
    if (!dependency) {
      return
    }

    if (resolving.has(depName)) {
      throw new Error(`Circular middleware dependency detected: ${depName}`)
    }
    resolving.add(depName)

    try {
      // Resolve transitive dependencies first
      if (dependency.dependencies) {
        for (const subDep of dependency.dependencies) {
          await this.resolveSingleDependency(subDep, context, resolving)
        }
      }

      this.stats.dependencyResolutions++

      if (dependency.singleton) {
        if (this.singletonInstances.has(depName)) {
          context.dependencies!.set(depName, this.singletonInstances.get(depName))
          return
        }
        let pending = this.pendingSingletons.get(depName)
        if (!pending) {
          pending = Promise.resolve(dependency.factory(context))
            .then((instance) => {
              this.singletonInstances.set(depName, instance)
              this.pendingSingletons.delete(depName)
              return instance
            })
            .catch((err) => {
              this.pendingSingletons.delete(depName)
              throw err
            })
          this.pendingSingletons.set(depName, pending)
        }
        context.dependencies!.set(depName, await pending)
      }
      else {
        const instance = await dependency.factory(context)
        context.dependencies!.set(depName, instance)
      }
    }
    finally {
      resolving.delete(depName)
    }
  }

  /**
   * Resolve dependencies for middleware
   */
  private async resolveDependencies(
    context: MiddlewareContext,
    pipeline: CompiledMiddleware[],
  ): Promise<void> {
    const allDependencies = new Set<string>()

    for (const middleware of pipeline) {
      for (const dep of middleware.dependencies) {
        allDependencies.add(dep)
      }
    }

    const resolving = new Set<string>()
    for (const depName of allDependencies) {
      await this.resolveSingleDependency(depName, context, resolving)
    }
  }

  /**
   * Extract explicit dependency names declared via `withMiddlewareDependencies()` or metadata property
   */
  private extractDependencies(handler: MiddlewareHandler): string[] {
    const declared = (handler as unknown as Record<symbol | string, unknown>)[MIDDLEWARE_DEPENDENCIES]
    if (Array.isArray(declared)) {
      return declared.filter((d): d is string => typeof d === 'string')
    }
    const propDeps = (handler as unknown as { dependencies?: unknown }).dependencies
    if (Array.isArray(propDeps)) {
      return propDeps.filter((d): d is string => typeof d === 'string')
    }
    return []
  }

  /**
   * Update average execution time
   */
  private updateAverageExecutionTime(executionTime: number): void {
    const totalTime = this.stats.averageExecutionTime * (this.stats.totalExecutions - 1)
    this.stats.averageExecutionTime = (totalTime + executionTime) / this.stats.totalExecutions
  }

  /**
   * Get pipeline statistics
   */
  getStats(): MiddlewarePipelineStats {
    return { ...this.stats }
  }

  /**
   * Clear compiled pipelines and reset stats
   */
  clear(): void {
    this.compiledPipelines.clear()
    this.singletonInstances.clear()
    this.pendingSingletons.clear()
    this.stats = {
      totalExecutions: 0,
      cacheHits: 0,
      cacheMisses: 0,
      shortCircuits: 0,
      skippedMiddleware: 0,
      averageExecutionTime: 0,
      dependencyResolutions: 0,
    }
  }
}

/**
 * Skip condition path matching with iterative percent-decoding and traversal rejection
 */
export function matchesSkipPath(rawPathname: string, skipPaths: string[]): boolean {
  if (skipPaths.length === 0)
    return false

  // Iteratively decode (up to 3 rounds) to catch double/triple-encoded traversal like `%252e%252e`
  let decoded = rawPathname
  for (let pass = 0; pass < 3; pass++) {
    let nextDecoded: string
    try {
      nextDecoded = decodeURIComponent(decoded)
    }
    catch {
      return false
    }
    if (nextDecoded.includes('..') || nextDecoded.includes('\\') || nextDecoded.includes('\0')) {
      return false
    }
    if (nextDecoded === decoded)
      break
    decoded = nextDecoded
  }

  // Reject residual encoded traversal/separators after 3 passes
  if (/%2e|%2f|%5c|%00/i.test(decoded)) {
    return false
  }

  const normalized = decoded.replace(/\/+/g, '/')
  return skipPaths.some((rawPrefix) => {
    const trimmed = rawPrefix.trim()
    if (!trimmed)
      return false
    const prefix = trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
    return normalized === prefix || normalized.startsWith(prefix === '/' ? '/' : `${prefix}/`)
  })
}

export const SkipConditions = {
  skipForMethods: (methods: string[]): MiddlewareSkipCondition => ({
    name: `skip_for_methods_${methods.join('_')}`,
    condition: context => methods.includes(context.request.method),
  }),

  skipForPaths: (paths: string[]): MiddlewareSkipCondition => ({
    name: `skip_for_paths_${paths.join('_').replace(/\//g, '_')}`,
    condition: (context) => {
      const url = new URL(context.request.url)
      return matchesSkipPath(url.pathname, paths)
    },
  }),

  skipForHeaders: (headers: Record<string, string>): MiddlewareSkipCondition => ({
    name: `skip_for_headers_${Object.keys(headers).join('_')}`,
    condition: (context) => {
      return Object.entries(headers).some(([key, value]) =>
        context.request.headers.get(key) === value,
      )
    },
  }),

  skipForRoles: (roles: string[]): MiddlewareSkipCondition => ({
    name: `skip_for_roles_${roles.join('_')}`,
    condition: (context) => {
      const userRoles = context.request.user?.roles || []
      return roles.some(role => userRoles.includes(role))
    },
  }),

  skipForEnvironment: (environments: string[]): MiddlewareSkipCondition => ({
    name: `skip_for_env_${environments.join('_')}`,
    condition: () => {
      const env = process.env.NODE_ENV || 'development'
      return environments.includes(env)
    },
  }),
}

/**
 * Dependency factory functions
 */
export const Dependencies = {
  database: (connectionString?: string): MiddlewareDependency => ({
    name: 'database',
    factory: async () => {
      // Mock database connection
      return {
        query: async (_sql: string) => ({ rows: [] }),
        close: async () => {},
        connectionString: connectionString || 'mock://database',
      }
    },
    singleton: true,
  }),

  logger: (level: string = 'info'): MiddlewareDependency => ({
    name: 'logger',
    factory: () => ({
      info: (msg: string) => console.log(`[INFO] ${msg}`),
      error: (msg: string) => console.error(`[ERROR] ${msg}`),
      warn: (msg: string) => console.warn(`[WARN] ${msg}`),
      debug: (msg: string) => console.debug(`[DEBUG] ${msg}`),
      level,
    }),
    singleton: true,
  }),

  cache: (maxSize: number = 1000): MiddlewareDependency => {
    if (!Number.isFinite(maxSize) || maxSize <= 0) {
      throw new Error(`Invalid cache maxSize: ${maxSize}`)
    }
    return {
      name: 'cache',
      factory: () => {
        const cache = new Map<string, any>()
        return {
          get: (key: string) => {
            if (!cache.has(key))
              return undefined
            const value = cache.get(key)
            // Refresh LRU order
            cache.delete(key)
            cache.set(key, value)
            return value
          },
          set: (key: string, value: any) => {
            if (cache.has(key)) {
              // Update in place without evicting another key
              cache.delete(key)
              cache.set(key, value)
              return
            }
            if (cache.size >= maxSize) {
              const firstKey = cache.keys().next().value
              if (firstKey !== undefined)
                cache.delete(firstKey)
            }
            cache.set(key, value)
          },
          delete: (key: string) => cache.delete(key),
          clear: () => cache.clear(),
          size: () => cache.size,
        }
      },
      singleton: true,
    }
  },

  httpClient: (baseURL?: string): MiddlewareDependency => ({
    name: 'httpClient',
    factory: () => ({
      get: async (url: string) => fetch(baseURL ? `${baseURL}${url}` : url),
      post: async (url: string, _data: any) =>
        fetch(baseURL ? `${baseURL}${url}` : url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(_data),
        }),
      put: async (url: string, _data: any) =>
        fetch(baseURL ? `${baseURL}${url}` : url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(_data),
        }),
      delete: async (url: string) =>
        fetch(baseURL ? `${baseURL}${url}` : url, { method: 'DELETE' }),
    }),
    singleton: true,
  }),
}

/**
 * Middleware factory functions
 */
export const MiddlewareFactory = {
  auth: (options: {
    secret?: string
    skipPaths?: string[]
    verify?: (token: string, req: EnhancedRequest) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
  } = {}): MiddlewareHandler => {
    const jwt = options.secret ? new JWT(options.secret) : null

    return async (req, next) => {
      const url = new URL(req.url)
      if (options.skipPaths && matchesSkipPath(url.pathname, options.skipPaths)) {
        return await next()
      }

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

        Reflect.set(req, 'user', user)
        return await next()
      }
      catch {
        return new Response('Invalid token', { status: 401 })
      }
    }
  },

  rateLimit: (options: { maxRequests: number, windowMs: number, maxTrackedKeys?: number }): MiddlewareHandler => {
    if (!Number.isFinite(options.maxRequests) || options.maxRequests <= 0) {
      throw new Error(`Invalid rateLimit maxRequests: ${options.maxRequests}`)
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new Error(`Invalid rateLimit windowMs: ${options.windowMs}`)
    }
    const requests = new Map<string, number[]>()
    const maxTrackedKeys = options.maxTrackedKeys ?? 50_000

    return async (req, next) => {
      const ip = clientAddress(req) ?? 'unknown'
      const now = Date.now()
      const windowStart = now - options.windowMs

      const existing = requests.get(ip)
      const recentRequests = existing ? existing.filter(time => time > windowStart) : []

      if (recentRequests.length >= options.maxRequests) {
        // Refresh LRU recency so active attackers stay tracked instead of being evicted
        requests.delete(ip)
        requests.set(ip, recentRequests)
        const oldestInWindow = recentRequests[0] ?? now
        const retryAfterSec = Math.max(1, Math.ceil((oldestInWindow + options.windowMs - now) / 1000))
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': retryAfterSec.toString() },
        })
      }

      if (!existing && requests.size >= maxTrackedKeys) {
        for (const [k, times] of requests) {
          if (times.length === 0 || times[times.length - 1] <= windowStart) {
            requests.delete(k)
          }
          if (requests.size < maxTrackedKeys)
            break
        }
        if (requests.size >= maxTrackedKeys) {
          const oldest = requests.keys().next().value
          if (oldest !== undefined)
            requests.delete(oldest)
        }
      }

      recentRequests.push(now)
      // Delete + set maintains true LRU ordering in JS Map
      requests.delete(ip)
      requests.set(ip, recentRequests)

      return await next()
    }
  },

  cors: (options: {
    origin?: string | string[]
    methods?: string[]
    allowedHeaders?: string[]
    credentials?: boolean
  } = {}): MiddlewareHandler => {
    const allowedMethods = options.methods?.join(', ') || 'GET, POST, PUT, DELETE, PATCH, OPTIONS'
    const allowedHeaders = options.allowedHeaders?.join(', ') || 'Content-Type, Authorization'
    const credentials = Boolean(options.credentials)

    const resolveOrigin = (reqOrigin: string | null): string | null => {
      const configured = options.origin ?? '*'
      if (Array.isArray(configured)) {
        return reqOrigin && configured.includes(reqOrigin) ? reqOrigin : null
      }
      if (configured === '*') {
        // CORS spec forbids '*' with credentials: true
        return credentials ? null : '*'
      }
      return reqOrigin === configured ? configured : null
    }

    return async (req, next) => {
      const reqOrigin = req.headers.get('Origin')
      const resolvedOrigin = resolveOrigin(reqOrigin)

      // Handle CORS preflight OPTIONS requests (pass through non-CORS OPTIONS)
      if (req.method === 'OPTIONS' && reqOrigin && req.headers.get('Access-Control-Request-Method')) {
        const headers = new Headers()
        if (resolvedOrigin) {
          headers.set('Access-Control-Allow-Origin', resolvedOrigin)
          if (resolvedOrigin !== '*') {
            headers.append('Vary', 'Origin')
          }
          if (credentials) {
            headers.set('Access-Control-Allow-Credentials', 'true')
          }
        }
        headers.set('Access-Control-Allow-Methods', allowedMethods)
        headers.set('Access-Control-Allow-Headers', allowedHeaders)
        return new Response(null, { status: 204, headers })
      }

      const response = await next()
      if (response && resolvedOrigin) {
        const headers = new Headers(response.headers)
        headers.set('Access-Control-Allow-Origin', resolvedOrigin)
        if (resolvedOrigin !== '*') {
          const existingVary = headers.get('Vary')
          if (!existingVary || !existingVary.toLowerCase().includes('origin')) {
            headers.append('Vary', 'Origin')
          }
        }
        if (credentials) {
          headers.set('Access-Control-Allow-Credentials', 'true')
        }
        headers.set('Access-Control-Allow-Methods', allowedMethods)
        headers.set('Access-Control-Allow-Headers', allowedHeaders)

        const body = response.status === 204 || response.status === 304 ? null : response.body
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      }

      return response
    }
  },

  logging: (_options: { level?: string } = {}): MiddlewareHandler => {
    return async (req, next) => {
      const start = performance.now()
      const url = new URL(req.url)

      console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname}`)

      const response = await next()
      const duration = performance.now() - start

      if (response) {
        console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname} - ${response.status} (${duration.toFixed(2)}ms)`)
      }

      return response
    }
  },
}

/**
 * Global middleware pipeline instance
 */
export const globalMiddlewarePipeline: MiddlewarePipeline = new MiddlewarePipeline()
