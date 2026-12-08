import type { EnhancedRequest, MiddlewareHandler, MiddlewareReference, NextFunction, Route } from '../types'
import type { Router } from './router'
import { resolveHandler as resolveHandlerUtil, wrapResponse } from './handler-resolver'
import { buildMiddlewareChain, resolveMiddlewareChain } from './middleware-chain'

/**
 * Middleware handling extension for Router class
 */
export function registerMiddlewareHandling(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Add middleware to the router
     */
    use: {
      value(...middleware: (MiddlewareReference | MiddlewareHandler)[]): Router {
        for (const mw of middleware) {
          const resolvedMiddleware = this.resolveMiddleware(mw)
          if (resolvedMiddleware) {
            this.globalMiddleware.push(resolvedMiddleware)
          }
        }
        // Invalidate per-route compiled middleware chains — they bake in
        // the global middleware stack as of build time
        this._mwEpoch = (this._mwEpoch || 0) + 1
        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Resolve a middleware string or function to a middleware handler.
     * Returns synchronously — for string-based middleware not found in the
     * named registry, a lazy wrapper is returned that imports the module on
     * first invocation and caches it for subsequent calls.
     */
    resolveMiddleware: {
      value(middleware: string | MiddlewareHandler): MiddlewareHandler | null {
        if (typeof middleware === 'function') {
          return middleware
        }

        // Class instance with handle() method (e.g. new JsonBody())
        if (typeof middleware === 'object' && middleware !== null && 'handle' in middleware && typeof (middleware as any).handle === 'function') {
          return (req: EnhancedRequest, next: NextFunction) => {
            return (middleware as any).handle(req, next)
          }
        }

        if (typeof middleware === 'string') {
          // Check named middleware registry first (split on first ':' so colons inside params are preserved)
          const colonIdx = middleware.indexOf(':')
          const name = colonIdx === -1 ? middleware : middleware.slice(0, colonIdx)
          const params = colonIdx === -1 ? undefined : middleware.slice(colonIdx + 1)
          const factory = (this as any).namedMiddleware?.get(name)
          if (factory) {
            return factory(params)
          }

          // Validate middleware name strictly to prevent path traversal in dynamic import()
          if (!/^[a-zA-Z0-9_-]+$/.test(middleware)) {
            throw new Error(`Invalid middleware name: "${middleware}"`)
          }

          // Create a lazy wrapper that imports on first request, coalescing concurrent
          // first-request loads via a shared promise. Fails CLOSED on load error.
          let cached: MiddlewareHandler | null = null
          let loadPromise: Promise<MiddlewareHandler> | null = null
          const middlewareName = middleware
          return async (req: EnhancedRequest, next: NextFunction) => {
            if (!cached) {
              if (!loadPromise) {
                loadPromise = (async () => {
                  const importedMiddleware = await import(`../middleware/${middlewareName}.ts`)
                  if (importedMiddleware.default && typeof importedMiddleware.default === 'function') {
                    const Exported = importedMiddleware.default
                    if (Exported.prototype && typeof Exported.prototype.handle === 'function') {
                      const instance = new Exported()
                      return (r: EnhancedRequest, n: NextFunction) => instance.handle(r, n)
                    }
                    return Exported as MiddlewareHandler
                  }
                  if (importedMiddleware.default && typeof importedMiddleware.default.handle === 'function') {
                    return (r: EnhancedRequest, n: NextFunction) => importedMiddleware.default.handle(r, n)
                  }
                  throw new Error(`Middleware "${middlewareName}" does not export a valid handler`)
                })().catch((err) => {
                  loadPromise = null
                  throw err
                })
              }
              cached = await loadPromise
            }
            return cached(req, next)
          }
        }

        return null
      },
      writable: true,
      configurable: true,
    },

    /**
     * Build an optimized middleware chain
     */
    buildMiddlewareChain: {
      value: buildMiddlewareChain,
      writable: true,
      configurable: true,
    },

    /**
     * Run middleware stack for a request
     */
    runMiddleware: {
      async value(req: EnhancedRequest, middlewareStack: MiddlewareHandler[]): Promise<Response | null> {
        if (middlewareStack.length === 0) {
          return null // No middleware to run
        }

        try {
          // Build and execute optimized middleware chain
          const chain = resolveMiddlewareChain(this, middlewareStack)
          return await chain(req)
        }
        catch (error) {
          if (this.errorHandler) {
            return this.errorHandler(error as Error)
          }
          throw error
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Add middleware to a route group
     */
    middleware: {
      value(...middleware: (MiddlewareReference | MiddlewareHandler)[]): Router {
        // Validate string middleware names against the named middleware registry
        for (const mw of middleware) {
          if (typeof mw === 'string') {
            const colonIdx = mw.indexOf(':')
            const name = colonIdx === -1 ? mw : mw.slice(0, colonIdx)
            if (!this.namedMiddleware.has(name)) {
              throw new Error(`Unknown middleware: ${name}`)
            }
          }
        }

        if (this.currentGroup) {
          if (!this.currentGroup.middleware) {
            this.currentGroup.middleware = []
          }
          this.currentGroup.middleware.push(...middleware)
        }
        else {
          // Apply to all routes from the most recent registration call
          const targets: Route[] = (this._lastRegisteredRoutes && this._lastRegisteredRoutes.length > 0)
            ? this._lastRegisteredRoutes
            : (this.routes.length > 0 ? [this.routes[this.routes.length - 1]] : [])
          for (const target of targets) {
            this.applyMiddlewareToRoute(target, middleware)
          }
        }

        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply middleware to a specific route
     */
    applyMiddlewareToRoute: {
      value(route: Route, middleware: (MiddlewareReference | MiddlewareHandler)[]): void {
        let added = false
        for (const mw of middleware) {
          const resolvedMiddleware = this.resolveMiddleware(mw)
          if (resolvedMiddleware) {
            route.middleware.push(resolvedMiddleware)
            added = true
          }
        }
        if (added) {
          // Bump per-route middleware version so compiled chains rebuild
          const versioned = route as Route & { _mwVersion?: number }
          versioned._mwVersion = (versioned._mwVersion || 0) + 1
          // Evict from staticResponses so chained `.middleware()` on a Response route is NEVER bypassed
          const methodResponses = this.staticResponses?.get(route.path)
          if (methodResponses) {
            methodResponses.delete(route.method)
            if (methodResponses.size === 0) {
              this.staticResponses.delete(route.path)
            }
          }
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Resolve an action handler
     *
     * Supports:
     * - Functions returning Response or any value (auto-wrapped)
     * - String file paths like 'UserAction.ts', './actions/UserAction'
     * - Controller@method patterns like 'UserController@index'
     * - Class constructors with handle() method
     * - Class instances with handle() method
     */
    resolveHandler: {
      async value(handler: any, req: EnhancedRequest): Promise<Response> {
        return resolveHandlerUtil(handler, req, this.config)
      },
      writable: true,
      configurable: true,
    },

    /**
     * Wrap a value in a Response object
     * Useful for handlers that return non-Response values
     */
    wrapResponse: {
      value: wrapResponse,
      writable: true,
      configurable: true,
    },

    /**
     * Register an error handler
     */
    onError: {
      value(handler: (error: Error, req?: EnhancedRequest) => Response | Promise<Response>): Router {
        this.errorHandler = handler
        return this
      },
      writable: true,
      configurable: true,
    },
  })
}
