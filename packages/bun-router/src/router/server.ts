import type { Server } from 'bun'
import type { CompressionOptions } from '../response/compression'
import type { EnhancedRequest, HTTPMethod, Route, ServerOptions } from '../types'
import type { Router } from './router'
import process from 'node:process'
import { corsPreflightResponse } from '../middleware/cors'
import { registerPeerSource, unregisterPeerSource } from '../request/client-address'
import { runWithRequest, runWithRequestArguments, setCurrentRequest } from '../request/context'
import { getParsedCookies, getParsedQuery, getParsedURL, RequestWithMacros } from '../request/macros'
import { applyResponseCompression } from '../response/compression'
import { markEnrichedNotFoundResponse } from '../response/markers'
import { methodNotAllowedResponse } from '../response/method-not-allowed'
import { decodeParam } from '../utils/decode-param'
import { createHandlerInvoker } from './handler-resolver'
import { resolveMiddlewareChain } from './middleware-chain'

function getRequestPathname(url: string): string {
  let authorityStart: number
  if (url.startsWith('http://'))
    authorityStart = 7
  else if (url.startsWith('https://'))
    authorityStart = 8
  else {
    const schemeEnd = url.indexOf('://')
    authorityStart = schemeEnd === -1 ? 0 : schemeEnd + 3
  }

  // Stop authority scan before any '?' or '#' so `http://host?r=/admin` resolves to '/'
  const firstQuery = url.indexOf('?', authorityStart)
  const firstHash = url.indexOf('#', authorityStart)
  let authorityEnd = url.length
  if (firstQuery !== -1 && firstQuery < authorityEnd)
    authorityEnd = firstQuery
  if (firstHash !== -1 && firstHash < authorityEnd)
    authorityEnd = firstHash

  const pathStart = url.indexOf('/', authorityStart)
  if (pathStart === -1 || pathStart >= authorityEnd)
    return '/'

  return url.slice(pathStart, authorityEnd)
}

async function finishAsyncMatchedResponse(
  router: Router,
  pending: Response | null | Promise<Response | null>,
  req: EnhancedRequest,
): Promise<Response> {
  let response: Response | null
  try {
    response = await pending
  }
  catch (error) {
    if (!router.errorHandler)
      throw error
    response = await router.errorHandler(error as Error)
  }
  return response
    ? router.applyModifiedCookies(response, req)
    : new Response('No response from middleware chain', { status: 500 })
}

function finishNativeRouteError(router: Router, req: Request, error: unknown): Response | Promise<Response> {
  console.error('Error handling request:', error)
  const isProd = process.env.NODE_ENV === 'production'
  const handled = router.errorHandler
    ? router.errorHandler(error as Error)
    : new Response(JSON.stringify({
        success: false,
        message: 'Internal Server Error',
        ...(isProd ? {} : { error: error instanceof Error ? error.message : String(error) }),
      }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
        },
      })

  return handled instanceof Promise
    ? handled.then(response => applyResponseCompression(response, req, router.config.compression))
    : applyResponseCompression(handled, req, router.config.compression)
}

interface NativeRouteDispatchRouter extends Router {
  _dispatchMatchedRoute: (route: Route, request: Request, params: Record<string, string>) => Response | Promise<Response>
}

interface NativeRouteDispatchContext {
  router: NativeRouteDispatchRouter
  route: Route
  isWildcard: boolean
}

type NativeRouteHandler = (req: Request) => Response | Promise<Response>
type NativeRouteValue = NativeRouteHandler | Response
type NativeRouteTable = Record<string, Record<string, NativeRouteValue>>

interface ServeRouteRouter extends Router {
  _buildNativeRoutes: () => Record<string, Record<string, NativeRouteHandler>> | null
}

/**
 * Build Bun's method-scoped native route table.
 *
 * Prebuilt responses always join this table because their method has to be
 * retained. Dynamic handlers join only when native routing is enabled. A
 * retained response wins over a later duplicate dynamic registration, which
 * matches the fetch router's first-registration contract.
 */
function buildServeRoutes(
  router: ServeRouteRouter,
  includeDynamicRoutes: boolean,
  userStaticRoutes?: Record<string, Response>,
): NativeRouteTable | null {
  const routes: NativeRouteTable = includeDynamicRoutes
    ? (router._buildNativeRoutes() ?? {})
    : {}

  for (const [path, methodResponses] of router.staticResponses) {
    if (userStaticRoutes?.[path])
      continue
    const entry = routes[path] ??= {}
    for (const [method, response] of methodResponses) {
      entry[method] = response
    }
  }

  return Object.keys(routes).length > 0 ? routes : null
}

function dispatchNativeRoute(
  context: NativeRouteDispatchContext,
  req: Request & { params?: Record<string, string> },
): Response | Promise<Response> {
  const { router, route, isWildcard } = context
  let params: Record<string, string> = req.params ?? {}
  if (isWildcard) {
    // Bun doesn't expose the wildcard remainder as a param; decode each
    // segment identically to RouteTrie.paramsFor.
    const pathname = new URL(req.url).pathname
    const basePath = route.path === '*' ? '/' : route.path.slice(0, -1)
    const rawRest = pathname.slice(basePath.length)
    const decodedRest = rawRest
      ? rawRest.split('/').map(decodeParam).join('/')
      : ''
    params = { ...params, wildcard: decodedRest }
  }

  let response: Response | Promise<Response>
  try {
    response = router._dispatchMatchedRoute(route, req, params)
  }
  catch (error) {
    return finishNativeRouteError(router, req, error)
  }

  return response instanceof Promise
    ? response.then(
        resolved => applyResponseCompression(resolved, req, router.config.compression),
        error => finishNativeRouteError(router, req, error),
      )
    : applyResponseCompression(response, req, router.config.compression)
}

// Helpers that frameworks layered on bun-router treat as guaranteed but
// that aren't shaped as built-in macros. Registered once at module load —
// they ride the shared macro prototype instead of being closure-assigned
// per request. (`cookie` is already a built-in macro.)
if (!RequestWithMacros.hasMacro('getParam')) {
  RequestWithMacros.macro('getParam', function (this: EnhancedRequest, name: string, defaultValue?: unknown) {
    const value = this.params?.[name]
    return value !== undefined ? value : defaultValue
  })
}
if (!RequestWithMacros.hasMacro('getParamAsInt')) {
  RequestWithMacros.macro('getParamAsInt', function (this: EnhancedRequest, name: string) {
    const value = this.params?.[name]
    if (value === undefined || value.trim() === '')
      return null

    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? parsed : null
  })
}
// `get(key)` — read query params (and only query params; the full input
// merge with body etc. is provided by the `input` macro). Only registered
// when no macro already claimed the name.
if (!RequestWithMacros.hasMacro('get')) {
  RequestWithMacros.macro('get', function (this: EnhancedRequest, key: string, defaultValue?: unknown) {
    const value = getParsedURL(this).searchParams.get(key)
    return value !== null && value !== undefined ? value : defaultValue
  })
}
// `cookies` — dual-shape, mirroring the response macros (#1857): callable
// as `req.cookies()` (the legacy built-in macro form, returns the parsed
// map) while also carrying the name→value entries for direct access and
// the get/set/delete/getAll utility methods `EnhancedRequest` declares.
// Installed as a shared-prototype accessor: the hybrid materializes on
// first access and is cached as an own property, so requests that never
// touch cookies do zero cookie work.
/*
 * `query` — a shared-prototype accessor, for the same reason `cookies` is one:
 * it materialises on first access and is cached as an own property, so a
 * request that never looks at the query string does no query-string work.
 *
 * It had no assignment at all on this path, while `EnhancedRequest` declares it
 * non-optional - so `req.query.a` compiled and threw `undefined is not an
 * object`. The `get()` macro reads `searchParams` directly, which is why the
 * gap survived: the documented alternative worked.
 */
RequestWithMacros.macroAccessor('query', function (this: EnhancedRequest) {
  return getParsedQuery(this)
})

RequestWithMacros.macroAccessor('cookies', function (this: EnhancedRequest) {
  const req = this
  const cookies = (): Record<string, string> => ({ ...getParsedCookies(req) })

  // Direct map access (req.cookies.session). Skip reserved Function.prototype /
  // Object.prototype keys so a client cookie cannot clobber `call`/`apply`/`bind`/`get`/`set`.
  const RESERVED_COOKIE_PROPS = new Set(['get', 'set', 'delete', 'getAll', 'call', 'apply', 'bind', 'prototype', '__proto__', 'constructor', 'toString', 'valueOf'])
  for (const [key, value] of Object.entries(getParsedCookies(req))) {
    if (RESERVED_COOKIE_PROPS.has(key))
      continue
    Object.defineProperty(cookies, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }

  cookies.get = (name: string) => {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype')
      return undefined
    const parsed = getParsedCookies(req)
    return Object.hasOwn(parsed, name) ? parsed[name] : undefined
  }
  cookies.set = (name: string, value: string, options: any = {}) => {
    if (!req._cookiesToSet) {
      req._cookiesToSet = []
    }
    req._cookiesToSet.push({ name, value, options })
  }
  cookies.delete = (name: string, options: any = {}) => {
    if (!req._cookiesToDelete) {
      req._cookiesToDelete = []
    }
    req._cookiesToDelete.push({ name, options })
  }
  cookies.getAll = () => ({ ...getParsedCookies(req) })

  Object.defineProperty(req, 'cookies', {
    value: cookies,
    writable: true,
    configurable: true,
    enumerable: true,
  })
  return cookies
})

/**
 * Server handling extension for Router class
 */
// eslint-disable-next-line pickier/no-unused-vars -- false positive: used on the next line
export function registerServerHandling(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Start the HTTP server
     */
    serve: {
      async value(options: ServerOptions = {}): Promise<Server<any>> {
        // Initialize automatic file-based routing (discovers views from src/views, views, etc.)
        if (this._initFileRoutes) {
          await this._initFileRoutes()
        }

        // Initialize automatic API route discovery (from routes/ directory)
        if (this._initApiRoutes) {
          await this._initApiRoutes()
        }

        // Invalidate route cache before starting server
        this.invalidateCache()

        // Save serve options for faithful reload()
        this._lastServeOptions = { ...options }

        // Create server options
        const serverOptions: any = {
          idleTimeout: 255, // Max allowed timeout (255 seconds)
          ...options,
          fetch: this.handleRequest.bind(this),
        }

        // Forward development options for HMR and console streaming
        if (options.development !== undefined) {
          serverOptions.development = options.development
        }

        // Opt-in: hand compatible routes to Bun's native router so they
        // skip the fetch handler's URL parsing and matching entirely.
        // Domain-scoped routers bypass native dispatch because Bun's native
        // route table is path-only and cannot isolate hostnames.
        this._nativeRoutesEnabled = options.nativeRoutes === true
        const serveRoutes = this._hasDomainRoutes
          ? null
          : buildServeRoutes(this as ServeRouteRouter, this._nativeRoutesEnabled, options.static)
        if (serveRoutes) {
          serverOptions.routes = serveRoutes
        }

        // Apply WebSocket configuration if provided
        if (this.wsConfig) {
          serverOptions.websocket = this.wsConfig
        }

        // Start the server
        this.serverInstance = Bun.serve(serverOptions)
        // Middleware holding only a request asks this server for its socket peer.
        registerPeerSource(this.serverInstance)

        if (this.config.verbose) {
          const port = this.serverInstance.port
          const hostname = this.serverInstance.hostname
          console.log(`\n🚀 Server running at http://${hostname}:${port}\n`)
        }

        return this.serverInstance
      },
      writable: true,
      configurable: true,
    },

    /**
     * Gracefully stop the running HTTP server
     */
    stop: {
      async value(closeActiveConnections = false): Promise<void> {
        if (this.serverInstance) {
          const srv = this.serverInstance
          this.serverInstance = null
          unregisterPeerSource(srv)
          await srv.stop(closeActiveConnections)
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Reload the HTTP server preserving all original serve() options
     */
    reload: {
      async value(): Promise<void> {
        if (!this.serverInstance) {
          throw new Error('Server not started, cannot reload')
        }

        // Invalidate route cache before reloading
        this.invalidateCache()

        // Save the current server port and hostname
        const port = this.serverInstance.port
        const hostname = this.serverInstance.hostname

        // Close the current server cleanly before rebinding
        unregisterPeerSource(this.serverInstance)
        await this.serverInstance.stop()

        // Start a new server preserving TLS, idleTimeout, development, static, etc.
        const savedOptions = this._lastServeOptions || {}
        const reloadOptions: any = {
          idleTimeout: 255,
          ...savedOptions,
          port,
          hostname,
          fetch: this.handleRequest.bind(this),
          websocket: this.wsConfig || savedOptions.websocket || undefined,
        }
        const serveRoutes = this._hasDomainRoutes
          ? null
          : buildServeRoutes(this as ServeRouteRouter, this._nativeRoutesEnabled, savedOptions.static)
        if (serveRoutes) {
          reloadOptions.routes = serveRoutes
        }
        else {
          delete reloadOptions.routes
        }
        this.serverInstance = Bun.serve(reloadOptions)
        // Middleware holding only a request asks this server for its socket peer.
        registerPeerSource(this.serverInstance)

        if (this.config.verbose) {
          console.log(`🔄 Server reloaded at http://${hostname}:${port}`)
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Handle HTTP requests
     */
    handleRequest: {
      async value(req: Request): Promise<Response> {
        // The prototype is mutated via defineProperties; the static type doesn't see
        // handleRequestImpl as a public method, so we cast through unknown.
        const self = this as unknown as {
          handleRequestImpl: (r: Request) => Promise<Response>
          config?: { compression?: CompressionOptions }
        }

        const response = await runWithRequest(req as EnhancedRequest, () => self.handleRequestImpl(req))

        /*
         * The one place every response passes through.
         *
         * Compression belongs here rather than in a middleware somebody has to
         * remember: a server-rendered page is the shape that costs, and a
         * framework whose pages go out uncompressed is one where every app
         * pays for it silently. Streams are left alone - see the module.
         */
        return applyResponseCompression(response, req, self.config?.compression)
      },
      writable: true,
      configurable: true,
    },

    /**
     * Internal: dispatch a matched route — enhance the request, run the
     * cached middleware chain (global + route middleware + handler) and
     * apply queued cookies. Shared by the fetch handler and the native
     * Bun route wrappers.
     */
    _dispatchMatchedRoute: {
      value(matchedRoute: Route, req: Request, params: Record<string, string>): Response | Promise<Response> {
        const enhancedReq = this.enhanceRequest(req, params)
        setCurrentRequest(enhancedReq)

        // Add the matched route to the request
        enhancedReq.route = matchedRoute

        // Resolve the middleware chain for this route. The composed
        // chain is cached on the route and only rebuilt when `use()`
        // registers new global middleware or the route's own stack
        // changes — building the closure chain per request was a
        // hot-path cost.
        const route = matchedRoute as Route & {
          _compiledChain?: (req: EnhancedRequest) => Response | null | Promise<Response | null>
          _chainEpoch?: number
          _chainMwLen?: number
        }
        const epoch: number = this._mwEpoch || 0
        const routeMwLen = route.middleware ? route.middleware.length : 0
        const globalMwLen = this.globalMiddleware.length

        let chain = route._compiledChain
        if (!chain || route._chainEpoch !== epoch || route._chainMwLen !== routeMwLen) {
          // The handler's dispatch branch (function vs class vs string
          // action) is resolved once here instead of per request
          const invoke = createHandlerInvoker(route.handler, this.config)

          if (routeMwLen === 0 && globalMwLen === 0) {
            // No middleware: the chain is the bare invoker — no
            // closure tower, no next() allocations per request
            chain = invoke
          }
          else {
            const middlewareStack = routeMwLen > 0
              ? [...this.globalMiddleware, ...route.middleware]
              : [...this.globalMiddleware]
            middlewareStack.push((handlerReq: EnhancedRequest, _next: any) => invoke(handlerReq))
            chain = resolveMiddlewareChain(this, middlewareStack)
          }
          route._compiledChain = chain
          route._chainEpoch = epoch
          route._chainMwLen = routeMwLen
        }

        let response: Response | null | Promise<Response | null>
        try {
          response = chain!(enhancedReq)
          if (response instanceof Promise)
            return finishAsyncMatchedResponse(this, response, enhancedReq)
        }
        catch (error) {
          if (!this.errorHandler)
            throw error

          const response = this.errorHandler(error as Error)
          return response instanceof Promise
            ? response.then((handled: Response) => this.applyModifiedCookies(handled, enhancedReq))
            : this.applyModifiedCookies(response, enhancedReq)
        }

        return response
          ? this.applyModifiedCookies(response, enhancedReq)
          : new Response('No response from middleware chain', { status: 500 })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Internal: build Bun.serve's native `routes` table from compatible
     * registered routes (see `ServerOptions.nativeRoutes`). Returns null
     * when nothing qualifies.
     */
    _buildNativeRoutes: {
      value(): Record<string, Record<string, (req: Request) => Response | Promise<Response>>> | null {
        const NATIVE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'])

        // Convert `{param}` paths to Bun's `:param` syntax. Returns null
        // for shapes the native router can't express with our semantics:
        // optional params, constraints, mixed segments like `user-{id}`,
        // and non-trailing wildcards.
        const convertPath = (path: string): string | null => {
          if (path === '*') {
            return '/*'
          }
          const segments = path.split('/')
          const converted: string[] = []
          for (let i = 0; i < segments.length; i++) {
            const segment = segments[i]
            if (segment === '') {
              converted.push(segment)
              continue
            }
            if (segment === '*') {
              // Wildcards only in the trailing position
              return i === segments.length - 1 ? [...converted, '*'].join('/') : null
            }
            const paramMatch = segment.match(/^\{([A-Z_$][\w$]*)\}$/i)
            if (paramMatch) {
              converted.push(`:${paramMatch[1]}`)
              continue
            }
            if (segment.includes('{') || segment.includes(':') || segment.includes('*')) {
              return null
            }
            converted.push(segment)
          }
          return converted.join('/')
        }

        // Wrap a route in the same context/error envelope the fetch
        // handler provides, so handlers can't tell which router matched
        const self = this as NativeRouteDispatchRouter
        const wrapRoute = (route: Route, isWildcard: boolean) => {
          const context: NativeRouteDispatchContext = { router: self, route, isWildcard }
          return (req: Request & { params?: Record<string, string> }) => {
            return runWithRequestArguments(req as EnhancedRequest, dispatchNativeRoute, context, req)
          }
        }

        const natives: Record<string, Record<string, (req: Request) => Response | Promise<Response>>> = {}
        // Bun resolves same-shape patterns by specificity, not by our
        // registration order — only the first registration of a given
        // shape goes native; later ones would silently shadow it
        const claimedShapes = new Map<string, string>()

        for (const route of this.routes as Route[]) {
          if (!NATIVE_METHODS.has(route.method)) {
            continue
          }
          // Explicit per-route opt-out (router.withoutNativeDispatch())
          if (route.nativeDispatch === false) {
            continue
          }
          // Constrained params need our matcher
          if (route.constraints && Object.keys(route.constraints).length > 0) {
            continue
          }
          // Response-handler routes are already served via Bun's static map
          if (route.handler instanceof Response) {
            continue
          }
          const bunPath = convertPath(route.path)
          if (!bunPath) {
            continue
          }

          const shape = bunPath.replace(/:[^/]+/g, ':p')
          const claimedBy = claimedShapes.get(shape)
          if (claimedBy && claimedBy !== bunPath) {
            continue
          }
          claimedShapes.set(shape, bunPath)

          const entry = (natives[bunPath] ??= {})
          if (entry[route.method]) {
            continue // first registration wins, matching the fetch matcher
          }
          entry[route.method] = wrapRoute(route, route.path.endsWith('*'))
        }

        // GET routes answer HEAD automatically, and every native route entry
        // answers OPTIONS preflight via the configured preflight policy so
        // Bun's native router doesn't intercept CORS preflights with a bare 405!
        const preflightHandler = this.config.preflight ?? corsPreflightResponse
        for (const entry of Object.values(natives)) {
          if (entry.GET && !entry.HEAD) {
            entry.HEAD = entry.GET
          }
          if (!entry.OPTIONS) {
            entry.OPTIONS = (req: Request) => preflightHandler(req)
          }
        }

        return Object.keys(natives).length > 0 ? natives : null
      },
      writable: true,
      configurable: true,
    },

    /**
     * Internal: actual request handling, executed inside the request context scope.
     */
    handleRequestImpl: {
      async value(req: Request): Promise<Response> {
        try {
          let pathname: string
          let hostname = 'localhost'
          // Domain routing needs the parsed hostname. Ordinary routes leave
          // URL construction to the request macros, which create it lazily
          // only if user code asks for URL or query helpers.
          if (this._hasDomainRoutes) {
            const url = new URL(req.url)
            ;(req as any)._parsedURL = url
            pathname = url.pathname
            hostname = url.hostname || req.headers.get('host')?.split(':')[0] || 'localhost'
          }
          else {
            pathname = getRequestPathname(req.url)
          }

          // Find a matching route
          const match = this.matchRoute(pathname, req.method as HTTPMethod, hostname, true)

          // CORS preflight for a path with no OPTIONS route: answered by the
          // configured policy (`config.preflight`, else `server.cors`). This
          // used to reflect any Origin with `Allow-Credentials: true` and a
          // fixed list of methods and headers, whatever the policy said, so a
          // browser would send credentialed requests from any site.
          if (req.method === 'OPTIONS' && !match)
            return await (this.config.preflight ?? corsPreflightResponse)(req)

          if (match) {
            const response = this._dispatchMatchedRoute(match.route, req, match.params)
            const resolved = response instanceof Promise ? await response : response
            // RFC 9110 §9.3.2: HEAD responses must not carry a message body
            if (req.method === 'HEAD' && resolved.body !== null) {
              void resolved.body.cancel?.().catch(() => {})
              return new Response(null, {
                status: resolved.status,
                statusText: resolved.statusText,
                headers: resolved.headers,
              })
            }
            return resolved
          }

          // Enhance the request with params and other utilities
          const enhancedReq = this.enhanceRequest(req, {})
          setCurrentRequest(enhancedReq)

          // No route found - check if the path exists with a different method (405 vs 404).
          const allowedScan = this.scanAllowedMethods(pathname, hostname, true)
          const allowedMethods = allowedScan.methods
          const defaultJsonHeaders = {
            'Content-Type': 'application/json',
          }

          if (this.shouldAnswerMethodNotAllowed(allowedScan)) {
            const methodNotAllowedHandler = (_req: EnhancedRequest, _next: any) => {
              return methodNotAllowedResponse(pathname, req.method, allowedMethods, defaultJsonHeaders)
            }
            if (this.globalMiddleware.length > 0) {
              const stack = [...this.globalMiddleware, methodNotAllowedHandler]
              const response = await this.runMiddleware(enhancedReq, stack)
              if (response) return this.applyModifiedCookies(response, enhancedReq)
            }
            return methodNotAllowedHandler(enhancedReq, async () => null as any)
          }

          // No route found, try the fallback handler (flowing through globalMiddleware!)
          if (this.fallbackHandler) {
            const fallbackMw = async (req2: EnhancedRequest, _next: any) => {
              return await this.resolveHandler(this.fallbackHandler, req2)
            }
            if (this.globalMiddleware.length > 0) {
              const stack = [...this.globalMiddleware, fallbackMw]
              const response = await this.runMiddleware(enhancedReq, stack)
              if (response) return this.applyModifiedCookies(response, enhancedReq)
            }
            const response = await this.resolveHandler(this.fallbackHandler, enhancedReq)
            return this.applyModifiedCookies(response, enhancedReq)
          }

          // No fallback — emit a 404 enriched with path + method, also through
          // globalMiddleware so user middleware sees it.
          const notFoundHandler = (_req: EnhancedRequest, _next: any) => {
            return markEnrichedNotFoundResponse(new Response(JSON.stringify({
              success: false,
              message: 'Not Found',
              path: pathname,
              method: req.method,
            }), { status: 404, headers: defaultJsonHeaders }))
          }
          if (this.globalMiddleware.length > 0) {
            const stack = [...this.globalMiddleware, notFoundHandler]
            const response = await this.runMiddleware(enhancedReq, stack)
            if (response) return this.applyModifiedCookies(response, enhancedReq)
          }
          return notFoundHandler(enhancedReq, async () => null as any)
        }
        catch (error) {
          console.error('Error handling request:', error)

          // Use custom error handler if available
          if (this.errorHandler) {
            return this.errorHandler(error as Error)
          }

          const isProd = process.env.NODE_ENV === 'production'
          return new Response(JSON.stringify({
            success: false,
            message: 'Internal Server Error',
            ...(isProd ? {} : { error: error instanceof Error ? error.message : String(error) }),
          }), {
            status: 500,
            headers: {
              'Content-Type': 'application/json',
            },
          })
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Enhance a request with params and other utilities.
     *
     * Per-request work is intentionally minimal: assign `params` and
     * insert the shared macro prototype. Everything else (cookies,
     * input helpers, URL parsing) lives on the prototype and
     * materializes lazily on first access.
     */
    enhanceRequest: {
      value(req: Request, params: Record<string, string> = {}): EnhancedRequest {
        const enhancedReq = req as unknown as EnhancedRequest
        if ('params' in req) {
          // Bun's native-route requests expose `params` as a readonly
          // prototype getter — plain assignment throws. An own property
          // shadows it (and carries our augmentations, e.g. `wildcard`).
          Object.defineProperty(enhancedReq, 'params', {
            value: params,
            writable: true,
            configurable: true,
            enumerable: true,
          })
        }
        else {
          enhancedReq.params = params
        }
        RequestWithMacros.applyMacros(enhancedReq)
        return enhancedReq
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply modified cookies to a response
     */
    applyModifiedCookies: {
      value(response: Response, req: EnhancedRequest): Response {
        // Fast path: nothing to apply — return the response untouched
        // instead of paying for a clone on every request
        const hasSet = req._cookiesToSet && req._cookiesToSet.length > 0
        const hasDelete = req._cookiesToDelete && req._cookiesToDelete.length > 0
        if (!hasSet && !hasDelete) {
          return response
        }

        // Clone the response to modify headers
        const newResponse = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })

        // Apply cookies to set
        if (req._cookiesToSet && req._cookiesToSet.length > 0) {
          for (const { name, value, options } of req._cookiesToSet) {
            const cookieString = this.serializeCookie(name, value, options)
            newResponse.headers.append('Set-Cookie', cookieString)
          }
        }

        // Apply cookies to delete
        if (req._cookiesToDelete && req._cookiesToDelete.length > 0) {
          for (const { name, options } of req._cookiesToDelete) {
            const deletionOptions = {
              ...options,
              expires: new Date(0), // Set expiration to past date
              maxAge: 0,
            }
            const cookieString = this.serializeCookie(name, '', deletionOptions)
            newResponse.headers.append('Set-Cookie', cookieString)
          }
        }

        return newResponse
      },
      writable: true,
      configurable: true,
    },
  })
}
