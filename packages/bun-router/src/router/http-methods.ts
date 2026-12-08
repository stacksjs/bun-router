import type { ActionHandler, EnhancedRequest, MiddlewareHandler, MiddlewareReference, Route } from '../types'
import type { Router } from './router'
import { registerNamedRoute } from '../url'
import { extractParamNames, joinPaths, matchPath } from '../utils'
import { middlewareGroups } from './middleware-groups'

/**
 * HTTP methods extension for Router class
 * Uses a class extension pattern instead of prototype manipulation
 */
export function registerHttpMethods(RouterClass: typeof Router): void {
  // Extend the Router class with HTTP methods
  Object.defineProperties(RouterClass.prototype, {
    // Add a route to the router
    addRoute: {
      value(
        method: string,
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        // Apply current group settings if in a group
        let routePath = path
        const routeMiddleware: MiddlewareHandler[] = []
        const routeType = type || 'web'
        let routeName = name
        let resolvedHandler = handler

        if (this.currentGroup) {
          // Apply prefix if it exists
          if (this.currentGroup.prefix) {
            routePath = joinPaths(this.currentGroup.prefix, path)
          }

          // Apply name prefix if in router.name() group
          if ((this.currentGroup as any).namePrefix && routeName) {
            routeName = `${(this.currentGroup as any).namePrefix}.${routeName}`
          }

          // Apply group controller when handler is a method name string (e.g. 'index')
          const groupController = (this.currentGroup as any).controller
          if (groupController && typeof resolvedHandler === 'string' && !resolvedHandler.includes('@') && !resolvedHandler.includes('/')) {
            if (typeof groupController === 'string') {
              resolvedHandler = `${groupController}@${resolvedHandler}` as ActionHandler
            }
            else if (typeof groupController === 'function') {
              const methodName: string = resolvedHandler
              if (methodName === '__proto__' || methodName === 'constructor' || methodName === 'prototype' || methodName === 'toString' || methodName === 'valueOf' || methodName === 'hasOwnProperty') {
                throw new TypeError(`Invalid controller method name "${methodName}"`)
              }
              const proto = groupController.prototype
              const hasProtoMethod = Boolean(proto && Object.prototype.hasOwnProperty.call(proto, methodName) && typeof proto[methodName] === 'function')
              resolvedHandler = (req: EnhancedRequest) => {
                const instance = new groupController()
                const fn = (hasProtoMethod || Object.prototype.hasOwnProperty.call(instance, methodName))
                  ? instance[methodName]
                  : undefined
                if (typeof fn !== 'function') {
                  throw new TypeError(`Controller method "${methodName}" not found`)
                }
                return fn.call(instance, req)
              }
            }
          }

          // Resolve every group middleware item (supports group names & string aliases like 'auth', 'throttle:60,1')
          if (this.currentGroup.middleware && this.currentGroup.middleware.length > 0) {
            const expandedGroupMw = middlewareGroups.resolveAll(
              Array.isArray(this.currentGroup.middleware) ? this.currentGroup.middleware : [this.currentGroup.middleware],
            )
            for (const middlewareItem of expandedGroupMw) {
              if (typeof middlewareItem === 'string' && this.middlewareGroups?.has(middlewareItem)) {
                routeMiddleware.push(...this.middlewareGroups.get(middlewareItem)!)
                continue
              }
              const resolved = this.resolveMiddleware(middlewareItem)
              if (resolved) {
                routeMiddleware.push(resolved)
              }
            }
          }
        }

        // Apply route-specific middleware if provided
        if (middleware && middleware.length > 0) {
          const expandedRouteMw = middlewareGroups.resolveAll(middleware)
          for (const middlewareItem of expandedRouteMw) {
            if (typeof middlewareItem === 'string' && this.middlewareGroups?.has(middlewareItem)) {
              routeMiddleware.push(...this.middlewareGroups.get(middlewareItem)!)
              continue
            }
            const resolved = this.resolveMiddleware(middlewareItem)
            if (resolved) {
              routeMiddleware.push(resolved)
            }
          }
        }

        // Apply API/Web path prefixes
        if (routeType === 'api' && this.config.apiPrefix) {
          routePath = joinPaths(this.config.apiPrefix, routePath)
        }
        else if (routeType === 'web' && this.config.webPrefix) {
          routePath = joinPaths(this.config.webPrefix, routePath)
        }

        // Apply domain if in a domain group
        let domain: string | undefined
        if (this.currentDomain) {
          domain = this.currentDomain
        }

        // Create the route
        const route: Route = {
          method: method.toUpperCase(),
          path: routePath,
          handler: resolvedHandler,
          domain,
          params: {},
          middleware: routeMiddleware,
        }

        const isDynamicPath = routePath.includes('{') || routePath.includes('*')

        // Apply constraints from patterns map ONLY when path has parameters
        if (routePath.includes('{')) {
          const paramNames = extractParamNames(routePath)
          const constraints: Record<string, string> = {}
          let hasConstraints = false

          for (let i = 0; i < paramNames.length; i++) {
            const baseParam = paramNames[i].replace('?', '')
            const pat = this.patterns.get(baseParam)
            if (pat !== undefined) {
              constraints[baseParam] = pat
              hasConstraints = true
            }
          }

          if (hasConstraints) {
            route.constraints = constraints
          }
        }

        // For domain or wildcard routes not handled by RouteCompiler's compiled regex,
        // attach matchPath pattern adapter; for global `{param}` routes, let
        // RouteCompiler.precompileRoutePattern() compile a fast native regex directly.
        if (isDynamicPath && (domain || routePath.includes('*'))) {
          route.pattern = {
            exec: (url: URL): { pathname: { groups: Record<string, string> } } | null => {
              const params: Record<string, string> = {}
              const constraintsRecord = route.constraints && !Array.isArray(route.constraints)
                ? route.constraints as Record<string, string>
                : undefined

              const isMatch = matchPath(routePath, url.pathname, params, constraintsRecord)
              if (!isMatch) {
                return null
              }

              return {
                pathname: {
                  groups: params,
                },
              }
            },
          }
        }

        // O(1) duplicate registration check using Set<string> instead of O(N) .some() scan
        const regKey = `${domain || ''}:${route.method}:${routePath}`
        if (!this._registeredRouteKeys) {
          this._registeredRouteKeys = new Set<string>()
        }
        const alreadyRegistered = this._registeredRouteKeys.has(regKey)
        this._registeredRouteKeys.add(regKey)

        // Only promote static (non-dynamic) Response handlers to Bun's static route bypass
        // when they have no route-level middleware (otherwise auth/rate-limit middleware would be skipped!)
        if (resolvedHandler instanceof Response && !domain && !isDynamicPath && !alreadyRegistered && routeMiddleware.length === 0) {
          const methodResponses = this.staticResponses.get(routePath) ?? new Map<string, Response>()
          if (!methodResponses.has(route.method)) {
            methodResponses.set(route.method, resolvedHandler)
            this.staticResponses.set(routePath, methodResponses)
          }
        }

        // Add to the appropriate collection
        if (domain) {
          this._hasDomainRoutes = true
          if (!this.domains[domain]) {
            this.domains[domain] = []
          }
          this.domains[domain].push(route)
        }
        else {
          if (alreadyRegistered) {
            this._duplicateGlobalRouteCount = (this._duplicateGlobalRouteCount || 0) + 1
          }
          this.routes.push(route)
        }

        // Track last registered route(s) for chained .where() / .middleware() / .withoutNativeDispatch()
        if (this._collectingMultiRoutes) {
          this._lastRegisteredRoutes.push(route)
        }
        else {
          this._lastRegisteredRoutes = [route]
        }

        // Add to global static routes map ONLY for non-domain static routes
        if (!domain && !routePath.includes('{') && !routePath.includes('*')) {
          if (!this.staticRoutes.has(method.toUpperCase())) {
            this.staticRoutes.set(method.toUpperCase(), new Map())
          }
          const methodMap = this.staticRoutes.get(method.toUpperCase())!
          if (!methodMap.has(routePath)) {
            methodMap.set(routePath, route)
          }
        }

        // Add to named routes if name is provided (with group namePrefix already applied)
        if (routeName) {
          route.name = routeName
          this.namedRoutes.set(routeName, route)
          registerNamedRoute(routeName, route.path)
        }

        // Add to optimized route compiler if available. Domain-scoped routes
        // stay out of the shared trie — its cache is keyed by method+path
        // only, so a domain route in the trie could be served to the wrong
        // host. They are matched by the domain-aware fallback instead.
        if (this.addRouteToCompiler && !domain) {
          this.addRouteToCompiler(route)
        }

        // Clear route caches when new routes are added
        this.routeCache.clear()
        this._allowedMethodsCache?.clear()

        return this
      },
      writable: true,
      configurable: true,
    },

    // HTTP GET method
    get: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        return this.addRoute('GET', path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // HTTP POST method
    post: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        return this.addRoute('POST', path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // HTTP PUT method
    put: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        return this.addRoute('PUT', path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // HTTP PATCH method
    patch: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        return this.addRoute('PATCH', path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // HTTP DELETE method
    delete: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        return this.addRoute('DELETE', path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // HTTP OPTIONS method
    options: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        return this.addRoute('OPTIONS', path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // HTTP HEAD method. Note: GET routes already answer HEAD requests
    // automatically — register an explicit HEAD route only when the HEAD
    // behavior must differ from GET.
    head: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        return this.addRoute('HEAD', path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // Register a route that responds to multiple HTTP methods
    match: {
      value(
        methods: string[],
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        this._collectingMultiRoutes = true
        this._lastRegisteredRoutes = []
        try {
          for (const method of methods) {
            this.addRoute(method, path, handler, type, name, middleware)
          }
        }
        finally {
          this._collectingMultiRoutes = false
        }
        return this
      },
      writable: true,
      configurable: true,
    },

    // Register a route that responds to ANY HTTP method
    any: {
      value(
        path: string,
        handler: ActionHandler,
        type?: 'api' | 'web',
        name?: string,
        middleware?: (MiddlewareReference | MiddlewareHandler)[],
      ): Router {
        const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']
        return this.match(methods, path, handler, type, name, middleware)
      },
      writable: true,
      configurable: true,
    },

    // Register a fallback handler for unmatched routes
    fallback: {
      value(handler: ActionHandler): Router {
        this.fallbackHandler = handler
        return this
      },
      writable: true,
      configurable: true,
    },

    // Generate a URL for a named route
    route: {
      value(name: string, params: Record<string, string> = {}): string {
        const route = this.namedRoutes.get(name)
        if (!route) {
          throw new Error(`Route with name "${name}" not found`)
        }

        let url = route.path
        // Replace all occurrences of path parameters (including inline constraints `{id:\d+}` and optionals `{id?}`)
        for (const [param, value] of Object.entries(params)) {
          const escapedParam = param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const encoded = encodeURIComponent(String(value))
          url = url.replace(new RegExp(`\\{${escapedParam}(?::[^}]+)?\\??\\}`, 'g'), encoded)
        }

        // Drop unfilled optional placeholders and tidy up slashes (`/posts/{page?}` → `/posts`)
        if (url.includes('{')) {
          url = url.replace(/\{[^}]+\?\}/g, '').replace(/\/{2,}/g, '/')
          if (url.length > 1 && url.endsWith('/')) {
            url = url.slice(0, -1)
          }
        }

        // Reject missing required route parameters rather than emitting broken literal `{id}` URLs
        const missingMatch = url.match(/\{([^}:?]+)(?::[^}]+)?\}/)
        if (missingMatch) {
          throw new Error(`Missing required route parameter "${missingMatch[1]}" for route "${name}"`)
        }

        return url
      },
      writable: true,
      configurable: true,
    },

    // Register an error handler
    onError: {
      value(handler: (error: Error) => Response | Promise<Response>): Router {
        this.errorHandler = handler
        return this
      },
      writable: true,
      configurable: true,
    },
  })
}

/**
 * Register redirect methods on the Router class
 */
export function registerRedirectMethods(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    redirect: {
      value(url: string, status: 301 | 302 | 303 | 307 | 308 = 302): Response {
        const headers = new Headers()
        headers.set('Location', url)
        return new Response(null, {
          status,
          headers,
        })
      },
      writable: true,
      configurable: true,
    },

    permanentRedirect: {
      value(url: string): Response {
        return this.redirect(url, 301)
      },
      writable: true,
      configurable: true,
    },

    redirectRoute: {
      value(from: string, to: string, status: 301 | 302 | 303 | 307 | 308 = 302): Router {
        const handler = (req: EnhancedRequest) => {
          let target = to
          if (target.includes('{') && req.params) {
            for (const [param, value] of Object.entries(req.params)) {
              const escaped = param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
              target = target.replace(new RegExp(`\\{${escaped}(?::[^}]+)?\\??\\}`, 'g'), encodeURIComponent(String(value)))
            }
          }
          return this.redirect(target, status)
        }
        // 307/308 preserve HTTP method (POST/PUT/PATCH/DELETE), so register across methods
        if (status === 307 || status === 308) {
          this.match(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], from, handler)
        }
        else {
          this.get(from, handler)
        }
        return this
      },
      writable: true,
      configurable: true,
    },

    permanentRedirectRoute: {
      value(from: string, to: string): Router {
        return this.redirectRoute(from, to, 301)
      },
      writable: true,
      configurable: true,
    },
  })
}
