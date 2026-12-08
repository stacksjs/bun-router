import type { Route, RouteDefinition } from '../types'
import type { Router } from './router'
import { matchPath } from '../utils'

/**
 * Route building extension for Router class
 */
export function registerRouteBuilding(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Convert existing routes to the Bun.serve routes format
     */
    buildBunServeRoutes: {
      value(): Record<string, any> {
        const bunRoutes: Record<string, any> = {}

        // Group routes by path to build method-specific handlers
        const routesByPath = new Map<string, Route[]>()

        for (const route of this.routes) {
          if (!routesByPath.has(route.path)) {
            routesByPath.set(route.path, [])
          }
          routesByPath.get(route.path)!.push(route)
        }

        // Build method-scoped route handlers (never execute dynamic handlers at build time!)
        for (const [path, routes] of routesByPath.entries()) {
          const methodHandlers: Record<string, any> = {}

          for (const route of routes) {
            const method = route.method

            // Only explicit prebuilt Response objects with no middleware are static
            if (route.handler instanceof Response && route.middleware.length === 0 && this.globalMiddleware.length === 0) {
              methodHandlers[method] = route.handler
              continue
            }

            methodHandlers[method] = async (req: Request) => {
              const url = new URL(req.url)
              const params: Record<string, string> = {}
              const constraintsRecord = route.constraints && !Array.isArray(route.constraints)
                ? route.constraints as Record<string, string>
                : undefined
              if (!matchPath(path, url.pathname, params, constraintsRecord)) {
                return new Response('Not Found', { status: 404 })
              }
              const enhancedReq = this.enhanceRequest(req, params)

              const routeHandlerMiddleware = async (req2: any, _next: any) =>
                await this.resolveHandler(route.handler, req2)
              const middlewareStack = [...this.globalMiddleware, ...route.middleware, routeHandlerMiddleware]
              const response = await this.runMiddleware(enhancedReq, middlewareStack)
              return this.applyModifiedCookies(
                response ?? new Response('No response from middleware chain', { status: 500 }),
                enhancedReq,
              )
            }
          }

          const bunPath = path.replace(/\{([^}:?]+)(?::[^}]+)?\}/g, ':$1')
          bunRoutes[bunPath] = methodHandlers
        }

        return bunRoutes
      },
      writable: true,
      configurable: true,
    },

    /**
     * Load routes from files
     */
    loadRoutes: {
      async value(): Promise<void> {
        if (!this.config.routesPath) {
          return
        }

        try {
          // Try to import API routes if configured
          if (this.config.apiRoutesPath) {
            try {
              const apiRoutes = await import(this.config.apiRoutesPath)
              if (apiRoutes.default && Array.isArray(apiRoutes.default)) {
                // Register each route
                for (const route of apiRoutes.default) {
                  this.registerRoute(route, 'api')
                }
              }
            }
            catch (error) {
              if (this.config.verbose) {
                console.warn(`Failed to load API routes: ${error}`)
              }
            }
          }

          // Try to import Web routes if configured
          if (this.config.webRoutesPath) {
            try {
              const webRoutes = await import(this.config.webRoutesPath)
              if (webRoutes.default && Array.isArray(webRoutes.default)) {
                // Register each route
                for (const route of webRoutes.default) {
                  this.registerRoute(route, 'web')
                }
              }
            }
            catch (error) {
              if (this.config.verbose) {
                console.warn(`Failed to load Web routes: ${error}`)
              }
            }
          }
        }
        catch (error) {
          console.error('Error loading routes:', error)
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Register a route definition
     */
    registerRoute: {
      value(route: RouteDefinition, type: 'api' | 'web'): void {
        const { path, method, handler, middleware = [], name } = route

        // Map HTTP method to Router method
        switch (method) {
          case 'GET':
            this.get(path, handler, type, name, middleware)
            break
          case 'POST':
            this.post(path, handler, type, name, middleware)
            break
          case 'PUT':
            this.put(path, handler, type, name, middleware)
            break
          case 'DELETE':
            this.delete(path, handler, type, name, middleware)
            break
          case 'PATCH':
            this.patch(path, handler, type, name, middleware)
            break
          case 'OPTIONS':
            this.options(path, handler, type, name, middleware)
            break
          default:
            console.warn(`Unsupported HTTP method: ${method}`)
        }
      },
      writable: true,
      configurable: true,
    },
  })
}
