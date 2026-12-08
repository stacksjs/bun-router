import type { BunQueryBuilderModel } from '../model-binding'
import type { RouteCacheConfig } from '../routing/route-caching'
import type { ThrottleConfig } from '../routing/route-throttling'
import type { EnhancedRequest, MiddlewareHandler, NextFunction, RouteHandler, ThrottlePattern } from '../types'
import { JWT } from '../auth'
import { createModelBindingMiddleware } from '../model-binding'
import { parseBearerToken } from '../request/bearer'
import { createRouteCacheMiddleware, RouteCacheFactory } from '../routing/route-caching'
import { createRateLimitMiddleware, parseThrottleString, ThrottleFactory } from '../routing/route-throttling'
import { DomainGroup, DomainMatcher, SubdomainRouter } from '../routing/subdomain-routing'
import { getNamedRoutePath, registerNamedRoute } from '../url'
import { joinPaths, matchPath } from '../utils'
import { wrapResponse } from './handler-resolver'

/**
 * A route registered on a {@link FluentRouter}
 */
export interface RegisteredFluentRoute {
  method: string
  path: string
  handler: RouteHandler
  middleware: MiddlewareHandler[]
  name?: string
}

/**
 * Laravel-style resource controller shape accepted by
 * {@link FluentRouter.resource}. Every action is optional — only the
 * actions present (and allowed by `only`/`except`) are registered.
 */
export interface FluentResourceController {
  index?: RouteHandler
  create?: RouteHandler
  store?: RouteHandler
  show?: RouteHandler
  edit?: RouteHandler
  update?: RouteHandler
  destroy?: RouteHandler
}

/**
 * Fluent route builder with chainable API
 */
export class FluentRouteBuilder {
  private middleware: MiddlewareHandler[] = []
  private cacheConfig?: RouteCacheConfig
  private throttleConfig?: ThrottleConfig
  private throttleName?: string
  private routeName?: string
  private modelBindings: Record<string, BunQueryBuilderModel> = {}

  constructor(
    private method: string,
    private path: string,
    private handler: RouteHandler,
  ) {}

  /**
   * Add middleware to route
   */
  addMiddleware(middleware: MiddlewareHandler | MiddlewareHandler[]): this {
    if (Array.isArray(middleware)) {
      this.middleware.push(...middleware)
    }
    else {
      this.middleware.push(middleware)
    }
    return this
  }

  /**
   * Add route caching with tags
   */
  cached(tags: string[] = [], config?: Partial<RouteCacheConfig>): this {
    this.cacheConfig = {
      ...RouteCacheFactory.api(tags),
      ...config,
    }
    return this
  }

  /**
   * Add route throttling with narrow type checking
   */
  throttle(limit: ThrottlePattern | ThrottleConfig, name?: string): this {
    if (typeof limit === 'string') {
      const parsed = parseThrottleString(limit)
      this.throttleConfig = {
        maxAttempts: parsed.maxAttempts ?? 60,
        windowMs: parsed.windowMs,
      }
    }
    else {
      this.throttleConfig = limit
    }
    this.throttleName = name
    return this
  }

  /**
   * Set route name
   */
  name(name: string): this {
    this.routeName = name
    return this
  }

  /**
   * Bind models to route parameters
   */
  model(parameter: string, model: BunQueryBuilderModel): this {
    this.modelBindings[parameter] = model
    return this
  }

  /**
   * Build the final route configuration
   */
  build(): {
    method: string
    path: string
    handler: RouteHandler
    middleware: MiddlewareHandler[]
    name?: string
  } {
    const finalMiddleware: MiddlewareHandler[] = []

    // 1. Throttling runs first so abusive traffic is rejected before auth/cache/DB work
    if (this.throttleConfig) {
      const throttleMiddleware = createRateLimitMiddleware(this.throttleConfig, this.throttleName)
      finalMiddleware.push(throttleMiddleware as MiddlewareHandler)
    }

    // 2. Custom middleware (auth, authorization, headers) runs before caching & model binding
    finalMiddleware.push(...this.middleware)

    // 3. Response caching runs after auth/throttle so private endpoints aren't bypassed
    if (this.cacheConfig) {
      const cacheMiddleware = createRouteCacheMiddleware(this.cacheConfig)
      finalMiddleware.push(cacheMiddleware as MiddlewareHandler)
    }

    // 4. Model binding runs last so unauthenticated/rate-limited/cached requests never hit the DB
    if (Object.keys(this.modelBindings).length > 0) {
      const parameters = Object.keys(this.modelBindings).map(name => ({ name }))
      const modelBindingMiddleware = createModelBindingMiddleware(parameters, this.modelBindings)
      finalMiddleware.push(modelBindingMiddleware as unknown as MiddlewareHandler)
    }

    return {
      method: this.method,
      path: this.path,
      handler: this.handler,
      middleware: finalMiddleware,
      name: this.routeName,
    }
  }
}

/**
 * Middleware condition function type
 */
export type MiddlewareCondition = (_request: EnhancedRequest) => boolean | Promise<boolean>

/**
 * Conditional middleware wrapper
 */
export interface ConditionalMiddleware {
  condition: MiddlewareCondition
  middleware: MiddlewareHandler[]
}

/**
 * Builder for conditional middleware
 */
export class FluentConditionalBuilder {
  constructor(
    private router: FluentRouter,
    private condition: MiddlewareCondition,
  ) {}

  middleware(middlewareName: string): this {
    const colonIdx = middlewareName.indexOf(':')
    const name = colonIdx === -1 ? middlewareName : middlewareName.slice(0, colonIdx)
    const params = colonIdx === -1 ? undefined : middlewareName.slice(colonIdx + 1)
    const middlewareFactory = this.router.resolveNamedMiddleware(name)

    if (!middlewareFactory) {
      throw new Error(`Unknown middleware: ${name}`)
    }

    this.router.addConditionalMiddleware({
      condition: this.condition,
      middleware: [middlewareFactory(params)],
    })

    return this
  }
}

/**
 * Builder for middleware with parameters
 */
export class FluentMiddlewareBuilder {
  constructor(
    private router: FluentRouter,
    private middleware: MiddlewareHandler[],
  ) {}

  get(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('GET', path, handler).addMiddleware(this.middleware)
  }

  post(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('POST', path, handler).addMiddleware(this.middleware)
  }

  put(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('PUT', path, handler).addMiddleware(this.middleware)
  }

  delete(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('DELETE', path, handler).addMiddleware(this.middleware)
  }

  patch(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('PATCH', path, handler).addMiddleware(this.middleware)
  }
}

/**
 * Builder for route groups with middleware
 */
export class FluentRouteGroupBuilder {
  constructor(
    private router: FluentRouter,
    private groupMiddleware: MiddlewareHandler[],
  ) {}

  get(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('GET', path, handler).addMiddleware(this.groupMiddleware)
  }

  post(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('POST', path, handler).addMiddleware(this.groupMiddleware)
  }

  put(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('PUT', path, handler).addMiddleware(this.groupMiddleware)
  }

  delete(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('DELETE', path, handler).addMiddleware(this.groupMiddleware)
  }

  patch(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('PATCH', path, handler).addMiddleware(this.groupMiddleware)
  }
}

/**
 * Fluent router with chainable API and advanced features
 */
export class FluentRouter {
  private routes: RegisteredFluentRoute[] = []

  private globalMiddleware: MiddlewareHandler[] = []
  private subdomainRouter = new SubdomainRouter()
  private routeGroups: Array<{
    prefix?: string
    middleware?: MiddlewareHandler[]
    name?: string
    domain?: string
  }> = []

  // Middleware groups registry
  private middlewareGroups = new Map<string, MiddlewareHandler[]>()

  // Named middleware registry with parameter support
  private namedMiddleware = new Map<string, (params?: string) => MiddlewareHandler>()

  // Conditional middleware
  private conditionalMiddleware: ConditionalMiddleware[] = []

  constructor() {
    this.setupDefaultMiddleware()
  }

  /**
   * Setup default named middleware with parameter support
   */
  private setupDefaultMiddleware(): void {
    // Throttle middleware with parameters
    this.namedMiddleware.set('throttle', (params?: string) => {
      const parsed = params ? parseThrottleString(params as ThrottlePattern) : { maxAttempts: 60, windowMs: 60000 }
      const handler = createRateLimitMiddleware({
        maxAttempts: parsed.maxAttempts,
        windowMs: parsed.windowMs,
      })

      const adapted: MiddlewareHandler = async (req: EnhancedRequest, next: NextFunction) => {
        const adaptedNext = async () => {
          const res = await next()
          return res ?? new Response(null)
        }
        return await handler(req, adaptedNext)
      }

      return adapted
    })

    // Auth middleware — fails closed until application registers a real verifier
    this.namedMiddleware.set('auth', () => {
      return async (_req: EnhancedRequest, _next: NextFunction) => {
        return new Response('Unauthorized: auth middleware is not configured', { status: 401 })
      }
    })

    // CORS middleware (handles OPTIONS preflight + PATCH/OPTIONS methods)
    this.namedMiddleware.set('cors', () => {
      return async (req: EnhancedRequest, next: NextFunction) => {
        if (req.method === 'OPTIONS') {
          return new Response(null, {
            status: 204,
            headers: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            },
          })
        }
        const response = await next()
        if (response) {
          const headers = new Headers(response.headers)
          headers.set('Access-Control-Allow-Origin', '*')
          headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
          headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization')
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          })
        }
        return response
      }
    })
  }

  /**
   * Register a middleware group
   */
  middlewareGroup(name: string, middlewareNames: string[]): this {
    const middlewareHandlers: MiddlewareHandler[] = []

    for (const middlewareName of middlewareNames) {
      const colonIdx = middlewareName.indexOf(':')
      const mwName = colonIdx === -1 ? middlewareName : middlewareName.slice(0, colonIdx)
      const params = colonIdx === -1 ? undefined : middlewareName.slice(colonIdx + 1)
      const middlewareFactory = this.namedMiddleware.get(mwName)
      if (!middlewareFactory) {
        throw new Error(`Unknown middleware: ${mwName}`)
      }
      middlewareHandlers.push(middlewareFactory(params))
    }

    this.middlewareGroups.set(name, middlewareHandlers)
    return this
  }

  /**
   * Apply middleware group to routes
   */
  middlewareGroupRoutes(name: string): FluentRouteGroupBuilder {
    const middlewareHandlers = this.middlewareGroups.get(name) || []
    return new FluentRouteGroupBuilder(this, middlewareHandlers)
  }

  /**
   * Conditional middleware execution
   */
  when(condition: MiddlewareCondition): FluentConditionalBuilder {
    return new FluentConditionalBuilder(this, condition)
  }

  /**
   * Look up a named middleware factory.
   * @internal Used by the fluent builders — avoids `as any` reach-ins.
   */
  resolveNamedMiddleware(name: string): ((params?: string) => MiddlewareHandler) | undefined {
    return this.namedMiddleware.get(name)
  }

  /**
   * Register conditional middleware, evaluated per request in {@link handle}.
   * @internal Used by the fluent builders.
   */
  addConditionalMiddleware(conditional: ConditionalMiddleware): void {
    this.conditionalMiddleware.push(conditional)
  }

  /**
   * Apply middleware with parameters
   */
  middleware(middlewareName: string): FluentMiddlewareBuilder {
    const colonIdx = middlewareName.indexOf(':')
    const name = colonIdx === -1 ? middlewareName : middlewareName.slice(0, colonIdx)
    const params = colonIdx === -1 ? undefined : middlewareName.slice(colonIdx + 1)
    const middlewareFactory = this.namedMiddleware.get(name)

    if (!middlewareFactory) {
      throw new Error(`Unknown middleware: ${name}`)
    }

    const middlewareHandler = middlewareFactory(params)
    return new FluentMiddlewareBuilder(this, [middlewareHandler])
  }

  /**
   * Add global middleware
   */
  use(middleware: MiddlewareHandler): this {
    this.globalMiddleware.push(middleware)
    return this
  }

  /**
   * Create a GET route
   */
  get(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('GET', path, handler)
  }

  /**
   * Create a POST route
   */
  post(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('POST', path, handler)
  }

  /**
   * Create a PUT route
   */
  put(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('PUT', path, handler)
  }

  /**
   * Create a DELETE route
   */
  delete(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('DELETE', path, handler)
  }

  /**
   * Create a PATCH route
   */
  patch(path: string, handler: RouteHandler): FluentRouteBuilder {
    return new FluentRouteBuilder('PATCH', path, handler)
  }

  /**
   * Register a built route
   */
  register(builder: FluentRouteBuilder): this {
    const route = builder.build()
    if (this.routeGroups.length > 0) {
      let path = route.path
      let name = route.name
      const inheritedMiddleware: MiddlewareHandler[] = []
      let domain: string | undefined

      for (const grp of this.routeGroups) {
        if (grp.prefix) {
          path = joinPaths(grp.prefix, path)
        }
        if (grp.middleware) {
          inheritedMiddleware.push(...grp.middleware)
        }
        if (grp.name && name) {
          name = `${grp.name}.${name}`
        }
        if (grp.domain) {
          domain = grp.domain
        }
      }

      const finalRoute: RegisteredFluentRoute = {
        ...route,
        path,
        middleware: [...inheritedMiddleware, ...route.middleware],
        name,
      }

      if (domain) {
        const domainGroup = new DomainGroup(DomainMatcher.parseDomainPattern(domain), { domain })
        domainGroup.addRoute(finalRoute.method, finalRoute.path, finalRoute.handler, finalRoute.middleware, finalRoute.name)
        this.subdomainRouter.addDomainGroup(domainGroup)
      }
      else {
        this.routes.push(finalRoute)
      }
      if (finalRoute.name)
        registerNamedRoute(finalRoute.name, finalRoute.path)
      return this
    }

    this.routes.push(route)
    if (route.name)
      registerNamedRoute(route.name, route.path)
    return this
  }

  /**
   * Create a cached route
   */
  cached(tags: string[] = [], config?: Partial<RouteCacheConfig>): {
    get: (path: string, handler: RouteHandler) => FluentRouteBuilder
    post: (path: string, handler: RouteHandler) => FluentRouteBuilder
    put: (path: string, handler: RouteHandler) => FluentRouteBuilder
    delete: (path: string, handler: RouteHandler) => FluentRouteBuilder
    patch: (path: string, handler: RouteHandler) => FluentRouteBuilder
  } {
    return {
      get: (path: string, handler: RouteHandler) =>
        this.get(path, handler).cached(tags, config),
      post: (path: string, handler: RouteHandler) =>
        this.post(path, handler).cached(tags, config),
      put: (path: string, handler: RouteHandler) =>
        this.put(path, handler).cached(tags, config),
      delete: (path: string, handler: RouteHandler) =>
        this.delete(path, handler).cached(tags, config),
      patch: (path: string, handler: RouteHandler) =>
        this.patch(path, handler).cached(tags, config),
    }
  }

  /**
   * Create a throttled route
   */
  throttled(limit: ThrottlePattern | ThrottleConfig): {
    get: (path: string, handler: RouteHandler) => FluentRouteBuilder
    post: (path: string, handler: RouteHandler) => FluentRouteBuilder
    put: (path: string, handler: RouteHandler) => FluentRouteBuilder
    delete: (path: string, handler: RouteHandler) => FluentRouteBuilder
    patch: (path: string, handler: RouteHandler) => FluentRouteBuilder
  } {
    return {
      get: (path: string, handler: RouteHandler) =>
        this.get(path, handler).throttle(limit),
      post: (path: string, handler: RouteHandler) =>
        this.post(path, handler).throttle(limit),
      put: (path: string, handler: RouteHandler) =>
        this.put(path, handler).throttle(limit),
      delete: (path: string, handler: RouteHandler) =>
        this.delete(path, handler).throttle(limit),
      patch: (path: string, handler: RouteHandler) =>
        this.patch(path, handler).throttle(limit),
    }
  }

  /**
   * Create route group with shared attributes
   */
  group(
    config: {
      prefix?: string
      middleware?: MiddlewareHandler[]
      name?: string
      domain?: string
    },
    callback: (router: FluentRouter) => void,
  ): this {
    this.routeGroups.push(config)
    try {
      callback(this)
    }
    finally {
      this.routeGroups.pop()
    }
    return this
  }

  /**
   * Create subdomain routing group
   */
  domain(pattern: string): {
    routes: (callback: (router: FluentRouter) => void) => FluentRouter
  } {
    return {
      routes: (callback: (router: FluentRouter) => void): FluentRouter => {
        return this.group({ domain: pattern }, callback)
      },
    }
  }

  /**
   * Create resource routes (Laravel-style)
   */
  resource(name: string, controller: FluentResourceController, options: {
    only?: string[]
    except?: string[]
    model?: BunQueryBuilderModel
  } = {}): this {
    const cleanName = name.replace(/^\/+|\/+$/g, '')
    const paramName = cleanName.endsWith('ies') && cleanName.length > 3
      ? `${cleanName.slice(0, -3)}y`
      : (cleanName.endsWith('s') && cleanName.length > 1 ? cleanName.slice(0, -1) : cleanName)
    const actions = ['index', 'create', 'store', 'show', 'edit', 'update', 'destroy']
    let allowedActions = options.only ? actions.filter(a => options.only!.includes(a)) : actions
    if (options.except && options.except.length > 0) {
      allowedActions = allowedActions.filter(a => !options.except!.includes(a))
    }

    const routes = [
      { action: 'index', method: 'GET', path: `/${cleanName}`, handler: controller.index },
      { action: 'create', method: 'GET', path: `/${cleanName}/create`, handler: controller.create },
      { action: 'store', method: 'POST', path: `/${cleanName}`, handler: controller.store },
      { action: 'show', method: 'GET', path: `/${cleanName}/{${paramName}}`, handler: controller.show },
      { action: 'edit', method: 'GET', path: `/${cleanName}/{${paramName}}/edit`, handler: controller.edit },
      { action: 'update', method: 'PUT', path: `/${cleanName}/{${paramName}}`, handler: controller.update },
      { action: 'update', method: 'PATCH', path: `/${cleanName}/{${paramName}}`, handler: controller.update },
      { action: 'destroy', method: 'DELETE', path: `/${cleanName}/{${paramName}}`, handler: controller.destroy },
    ]

    for (const route of routes) {
      if (allowedActions.includes(route.action) && route.handler) {
        const builder = new FluentRouteBuilder(route.method, route.path, route.handler)
          .name(`${cleanName}.${route.action}`)

        if (options.model && ['show', 'edit', 'update', 'destroy'].includes(route.action)) {
          builder.model(paramName, options.model)
        }

        this.register(builder)
      }
    }

    return this
  }

  /**
   * Get all registered routes
   */
  getRoutes(): RegisteredFluentRoute[] {
    return [...this.routes, ...this.subdomainRouter.getAllRoutes()]
  }

  /**
   * Handle incoming request (checks all matching domain groups + global routes + HEAD fallback)
   */
  async handle(request: EnhancedRequest): Promise<Response | null> {
    const url = new URL(request.url)
    const domain = url.hostname
    const isHead = request.method === 'HEAD'

    const stripIfHead = (res: Response): Response => {
      if (!isHead || res.body === null)
        return res
      void res.body.cancel?.().catch(() => {})
      return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers })
    }

    const tryMatchMethod = async (method: string): Promise<Response | null> => {
      // Try ALL matching subdomain groups in registration order
      const domainMatches = this.subdomainRouter.findDomainGroups(domain)
      for (const match of domainMatches) {
        const enhancedReq = request as EnhancedRequest & { domainParams?: Record<string, string> }
        enhancedReq.domainParams = match.parameters
        for (const route of match.group.getRoutes()) {
          const params = this.matchRouteParams(route, method, url.pathname)
          if (params) {
            return stripIfHead(await this.executeRoute(route, enhancedReq, params))
          }
        }
      }

      // Global routes
      for (const route of this.routes) {
        const params = this.matchRouteParams(route, method, url.pathname)
        if (params) {
          return stripIfHead(await this.executeRoute(route, request, params))
        }
      }

      return null
    }

    const direct = await tryMatchMethod(request.method)
    if (direct)
      return direct
    if (isHead)
      return tryMatchMethod('GET')
    return null
  }

  /**
   * Match a route against the request, extracting path parameters.
   *
   * Delegates to the same `matchPath` used by the main `Router`, so the
   * fluent API has identical semantics for `{param}`, optional `{param?}`,
   * and wildcard segments (the previous ad-hoc regex neither escaped
   * static text nor extracted params at all).
   *
   * @returns the extracted params, or `null` when the route doesn't match
   */
  private matchRouteParams(
    route: RegisteredFluentRoute,
    method: string,
    pathname: string,
  ): Record<string, string> | null {
    if (route.method !== method) {
      return null
    }

    const params: Record<string, string> = {}
    return matchPath(route.path, pathname, params) ? params : null
  }

  /**
   * Execute route with middleware (global → conditional → route-specific)
   */
  private async executeRoute(
    route: RegisteredFluentRoute,
    request: EnhancedRequest,
    params: Record<string, string>,
  ): Promise<Response> {
    // Expose extracted path parameters to middleware and the handler
    Reflect.set(request, 'params', params)

    const allMiddleware = [...this.globalMiddleware]

    // Conditional middleware (registered via `when(...)`) runs when its
    // condition holds for this request — previously it was collected but
    // never consulted
    for (const conditional of this.conditionalMiddleware) {
      if (await conditional.condition(request)) {
        allMiddleware.push(...conditional.middleware)
      }
    }

    allMiddleware.push(...route.middleware)

    let index = 0
    const next = async (): Promise<Response> => {
      if (index < allMiddleware.length) {
        const middleware = allMiddleware[index++]
        const result = await middleware(request, next)
        return result ?? new Response(null)
      }
      // The same wrapping every other dispatch path applies. Without it a
      // handler that returns a plain value - the documented idiom - reached
      // Bun as a bare object on this path only.
      return wrapResponse(await route.handler(request))
    }

    return await next()
  }
}

/** API route options */
export interface ApiRouteOptions {
  method?: string
  cache?: string[]
  throttle?: string
}

/** Protected route options */
export interface ProtectedRouteOptions {
  method?: string
  roles?: string[]
  /** JWT secret used to verify Bearer tokens when `verify` is not supplied */
  jwtSecret?: string
  /** Custom token verifier returning user payload (with optional `roles: string[]`) or null/false */
  verify?: (token: string, req: EnhancedRequest) => Promise<Record<string, unknown> | null | false> | Record<string, unknown> | null | false
}

/** Upload route options */
export interface UploadRouteOptions {
  maxSize?: number
  allowedTypes?: string[]
}

/**
 * Factory functions for common route patterns
 */
export const RouteFactory: {
  api: (path: string, handler: RouteHandler, options?: ApiRouteOptions) => FluentRouteBuilder
  protected: (path: string, handler: RouteHandler, options?: ProtectedRouteOptions) => FluentRouteBuilder
  upload: (path: string, handler: RouteHandler, options?: UploadRouteOptions) => FluentRouteBuilder
} = {
  /**
   * API route with caching and throttling
   */
  api: (path: string, handler: RouteHandler, options: ApiRouteOptions = {}): FluentRouteBuilder => {
    const method = options.method || 'GET'
    const builder = new FluentRouteBuilder(method, path, handler)

    if (options.cache) {
      builder.cached(options.cache)
    }

    if (options.throttle) {
      builder.throttle(options.throttle as ThrottlePattern)
    }

    return builder
  },

  /**
   * Protected route with real Bearer token verification and optional role enforcement.
   * Fails closed (401) if neither `verify` nor `jwtSecret` is configured.
   */
  protected: (path: string, handler: RouteHandler, options: ProtectedRouteOptions = {}): FluentRouteBuilder => {
    const method = options.method || 'GET'
    const builder = new FluentRouteBuilder(method, path, handler)
    const jwtVerifier = options.jwtSecret ? new JWT(options.jwtSecret) : null

    builder.addMiddleware(async (req: EnhancedRequest, next: NextFunction) => {
      const token = parseBearerToken(req.headers.get('Authorization'))
      if (!token) {
        return new Response('Unauthorized', { status: 401 })
      }

      let user: Record<string, unknown> | null | false = null
      try {
        if (options.verify) {
          user = await options.verify(token, req)
        }
        else if (jwtVerifier) {
          user = await jwtVerifier.verify(token) as Record<string, unknown>
        }
        else {
          return new Response('Unauthorized: auth verifier not configured', { status: 401 })
        }
      }
      catch {
        return new Response('Unauthorized', { status: 401 })
      }

      if (!user) {
        return new Response('Unauthorized', { status: 401 })
      }

      if (options.roles && options.roles.length > 0) {
        const userRoles = Array.isArray(user.roles)
          ? user.roles.map(String)
          : (typeof user.role === 'string' ? [user.role] : [])
        const hasRole = options.roles.some(role => userRoles.includes(role))
        if (!hasRole) {
          return new Response('Forbidden', { status: 403 })
        }
      }

      Reflect.set(req, 'user', user)
      return await next()
    })

    return builder
  },

  /**
   * File upload route enforcing optional `maxSize` (413) and `allowedTypes` (415)
   */
  upload: (path: string, handler: RouteHandler, options: UploadRouteOptions = {}): FluentRouteBuilder => {
    const builder = new FluentRouteBuilder('POST', path, handler)

    builder.addMiddleware(async (req: EnhancedRequest, next: NextFunction) => {
      if (options.maxSize !== undefined && Number.isFinite(options.maxSize) && options.maxSize >= 0) {
        const clHeader = req.headers.get('content-length')?.trim()
        if (clHeader && /^\d+$/.test(clHeader) && Number(clHeader) > options.maxSize) {
          return new Response('Payload Too Large', { status: 413 })
        }
        if (req.files && req.files.some(f => f.size > options.maxSize!)) {
          return new Response('Payload Too Large', { status: 413 })
        }
      }

      if (options.allowedTypes && options.allowedTypes.length > 0) {
        const normalizedAllowed = options.allowedTypes.map(t => t.toLowerCase())
        const matchesMime = (mime: string): boolean => {
          const essence = mime.split(';')[0]!.trim().toLowerCase()
          return normalizedAllowed.some(allowed =>
            allowed === essence
            || (allowed.endsWith('/*') && essence.startsWith(allowed.slice(0, -1))),
          )
        }
        if (req.files && req.files.length > 0) {
          if (req.files.some(f => !matchesMime(f.mimetype || (f as { type?: string }).type || ''))) {
            return new Response('Unsupported Media Type', { status: 415 })
          }
        }
        else {
          const ct = req.headers.get('content-type') || ''
          if (!ct.toLowerCase().startsWith('multipart/form-data') && !matchesMime(ct)) {
            return new Response('Unsupported Media Type', { status: 415 })
          }
        }
      }

      return await next()
    })

    return builder
  },
}

/**
 * Utility functions
 */
export const RouterUtils = {
  /**
   * Generate a URL for a named route. Resolves the path from the shared
   * named-route registry (the same one `router.route()`/`url()` use);
   * falls back to `/<name>` when the name was never registered.
   */
  route: (name: string, params: Record<string, string> = {}, query: Record<string, string> = {}): string => {
    let url = getNamedRoutePath(name) ?? (name.startsWith('/') ? name : `/${name}`)

    for (const [key, value] of Object.entries(params)) {
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const encoded = encodeURIComponent(value)
      url = url
        .replace(new RegExp(`\\{${escapedKey}(?::[^}]+)?\\??\\}`, 'g'), () => encoded)
        .replace(new RegExp(`:${escapedKey}(?![A-Za-z0-9_])`, 'g'), () => encoded)
    }

    // Drop unfilled optional placeholders and tidy the slashes they leave
    if (url.includes('?}')) {
      url = url.replace(/\{[^}]+\?\}/g, '').replace(/\/{2,}/g, '/')
      if (url.length > 1 && url.endsWith('/'))
        url = url.slice(0, -1)
    }

    const queryString = new URLSearchParams(query).toString()
    if (queryString) {
      url += `?${queryString}`
    }

    return url
  },

  /**
   * Redirect response
   */
  redirect: (url: string, status: number = 302): Response => {
    return new Response(null, {
      status,
      headers: { Location: url },
    })
  },

  /**
   * JSON response
   */
  json: (data: unknown, status: number = 200): Response => {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  },
}

/**
 * Global router instance
 */
export const router: FluentRouter = new FluentRouter()

/**
 * Export commonly used factory functions
 */
export { RouteCacheFactory, ThrottleFactory }
