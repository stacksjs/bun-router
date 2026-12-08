import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ActionHandler, MiddlewareHandler, MiddlewareReference, Route, RouteDefinition } from '../types'
import type { Router } from './router'
import { runWithRequestArguments, setCurrentRequest } from '../request/context'
import { matchPath } from '../utils'

function convertPathToBunServe(path: string): string {
  if (path === '*')
    return '/*'
  let out = ''
  let i = 0
  while (i < path.length) {
    if (path[i] === '{') {
      let depth = 1
      let j = i + 1
      while (j < path.length && depth > 0) {
        if (path[j] === '{')
          depth++
        else if (path[j] === '}')
          depth--
        j++
      }
      if (depth === 0) {
        const inner = path.slice(i + 1, j - 1)
        const colon = inner.indexOf(':')
        const rawName = (colon === -1 ? inner : inner.slice(0, colon)).replace(/\?$/, '')
        out += `:${rawName}`
        i = j
        continue
      }
    }
    out += path[i++]
  }
  return out
}

function resolveImportSpecifier(specifier: string): string {
  if (isAbsolute(specifier)) {
    return pathToFileURL(specifier).href
  }
  return pathToFileURL(resolve(process.cwd(), specifier)).href
}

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
            // First registration wins, matching fetch router semantics
            if (methodHandlers[method]) {
              continue
            }

            // Only explicit prebuilt Response objects with no middleware are static
            if (route.handler instanceof Response && route.middleware.length === 0 && this.globalMiddleware.length === 0) {
              methodHandlers[method] = route.handler
              continue
            }

            const self = this
            methodHandlers[method] = (req: Request) => {
              return runWithRequestArguments(req, async (r: Request, rt: Route) => {
                const url = new URL(r.url)
                const params: Record<string, string> = {}
                const constraintsRecord = rt.constraints && !Array.isArray(rt.constraints)
                  ? rt.constraints as Record<string, string>
                  : undefined
                if (!matchPath(path, url.pathname, params, constraintsRecord)) {
                  return new Response('Not Found', { status: 404 })
                }
                const enhancedReq = self.enhanceRequest(r, params)
                enhancedReq.route = rt
                setCurrentRequest(enhancedReq)

                const routeHandlerMiddleware = async (req2: any, _next: any) =>
                  await self.resolveHandler(rt.handler, req2)
                const middlewareStack = [...self.globalMiddleware, ...rt.middleware, routeHandlerMiddleware]
                const response = await self.runMiddleware(enhancedReq, middlewareStack)
                return self.applyModifiedCookies(
                  response ?? new Response('No response from middleware chain', { status: 500 }),
                  enhancedReq,
                )
              }, req, route)
            }
          }

          if (methodHandlers.GET && !methodHandlers.HEAD) {
            const getHandler = methodHandlers.GET
            methodHandlers.HEAD = getHandler instanceof Response
              ? new Response(null, { status: getHandler.status, statusText: getHandler.statusText, headers: getHandler.headers })
              : async (req: Request) => {
                  const res = await getHandler(req)
                  void res.body?.cancel?.().catch(() => {})
                  return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers })
                }
          }

          const bunPath = convertPathToBunServe(path)
          bunRoutes[bunPath] = methodHandlers
        }

        return bunRoutes
      },
      writable: true,
      configurable: true,
    },

    /**
     * Load routes from files (resolving relative paths against `process.cwd()`)
     */
    loadRoutes: {
      async value(): Promise<void> {
        if (!this.config.routesPath && !this.config.apiRoutesPath && !this.config.webRoutesPath) {
          return
        }

        try {
          if (this.config.apiRoutesPath) {
            try {
              const apiRoutes = await import(resolveImportSpecifier(this.config.apiRoutesPath))
              if (apiRoutes.default && Array.isArray(apiRoutes.default)) {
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

          if (this.config.webRoutesPath) {
            try {
              const webRoutes = await import(resolveImportSpecifier(this.config.webRoutesPath))
              if (webRoutes.default && Array.isArray(webRoutes.default)) {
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
     * Register a route either from a `RouteDefinition` object `(route, type)`
     * or via the positional 6-argument signature `(method, path, handler, type?, name?, middleware?)`.
     */
    registerRoute: {
      value(
        routeOrMethod: RouteDefinition | string,
        typeOrPath?: 'api' | 'web' | string,
        handlerArg?: ActionHandler,
        typeArg?: 'api' | 'web',
        nameArg?: string,
        middlewareArg?: (MiddlewareReference | MiddlewareHandler)[],
      ): any {
        if (typeof routeOrMethod === 'string') {
          return this.addRoute(routeOrMethod, typeOrPath as string, handlerArg!, typeArg, nameArg, middlewareArg)
        }

        const { path, method, handler, middleware = [], name } = routeOrMethod
        const routeType = (typeOrPath === 'api' || typeOrPath === 'web') ? typeOrPath : 'web'
        const normalizedMethod = String(method || '').toUpperCase()

        switch (normalizedMethod) {
          case 'GET':
            this.get(path, handler, routeType, name, middleware)
            break
          case 'POST':
            this.post(path, handler, routeType, name, middleware)
            break
          case 'PUT':
            this.put(path, handler, routeType, name, middleware)
            break
          case 'DELETE':
            this.delete(path, handler, routeType, name, middleware)
            break
          case 'PATCH':
            this.patch(path, handler, routeType, name, middleware)
            break
          case 'OPTIONS':
            this.options(path, handler, routeType, name, middleware)
            break
          case 'HEAD':
            this.head(path, handler, routeType, name, middleware)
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
