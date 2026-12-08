import type { Server } from 'bun'
import type { CompressionOptions } from '../response/compression'
import type { EnhancedRequest, HTTPMethod, Route, ServerOptions } from '../types'
import type { Router } from './router'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { corsPreflightResponse } from '../middleware/cors'
import { registerPeerSource, unregisterPeerSource } from '../request/client-address'
import { runWithRequestArguments, setCurrentRequest } from '../request/context'
import { createCookieAccessor } from '../request/cookie-accessor'
import { getParsedCookies, getParsedQuery, getParsedURL, RequestWithMacros } from '../request/macros'
import { applyResponseCompression } from '../response/compression'
import { markEnrichedNotFoundResponse } from '../response/markers'
import { methodNotAllowedResponse } from '../response/method-not-allowed'
import { decodeParam } from '../utils/decode-param'
import { createHandlerInvoker } from './handler-resolver'
import { resolveMiddlewareChain } from './middleware-chain'

/**
 * RFC 9110 §9.3.2: HEAD responses MUST NOT carry a message body while retaining
 * headers (including Content-Length / Content-Encoding / ETag).
 */
function stripHeadBody(req: Request, res: Response): Response {
  if (req.method !== 'HEAD' || res.body === null) {
    return res
  }
  void res.body.cancel?.().catch(() => {})
  return new Response(null, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
}

function defaultErrorResponse(error: unknown): Response {
  // Automatically honor RouterException (or any error implementing toResponse())
  if (error && typeof (error as { toResponse?: unknown }).toResponse === 'function') {
    return (error as { toResponse: () => Response }).toResponse()
  }
  const isProd = process.env.NODE_ENV === 'production'
  const body = JSON.stringify({
    success: false,
    message: 'Internal Server Error',
    ...(isProd ? {} : { error: error instanceof Error ? error.message : String(error) }),
  })
  return new Response(body, {
    status: 500,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
    },
  })
}

function finalizeResponse(
  res: Response | Promise<Response>,
  req: Request,
  compression?: CompressionOptions,
): Response | Promise<Response> {
  if (res instanceof Promise) {
    return res.then((resolved) => {
      const compressed = applyResponseCompression(resolved, req, compression)
      return compressed instanceof Promise
        ? compressed.then(r => stripHeadBody(req, r))
        : stripHeadBody(req, compressed)
    })
  }
  const compressed = applyResponseCompression(res, req, compression)
  return compressed instanceof Promise
    ? compressed.then(r => stripHeadBody(req, r))
    : stripHeadBody(req, compressed)
}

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
    response = await router.errorHandler(error as Error, req)
  }
  return response
    ? router.applyModifiedCookies(response, req)
    : new Response('No response from middleware chain', { status: 500 })
}

function finishNativeRouteError(router: Router, req: Request, error: unknown): Response | Promise<Response> {
  console.error('Error handling request:', error)
  const handled = router.errorHandler
    ? router.errorHandler(error as Error, req as EnhancedRequest)
    : defaultErrorResponse(error)

  return finalizeResponse(handled, req, router.config.compression)
}

function dispatchHandleRequest(
  self: { handleRequestImpl: (r: Request) => Response | Promise<Response> },
  req: Request,
): Response | Promise<Response> {
  return self.handleRequestImpl(req)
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

  // Never bypass global or conditional middleware (auth, CORS, rate limit, security headers)
  // with static prebuilt Responses in Bun's native route table!
  const hasConditionalMw = Boolean((router as any).conditionalMiddleware?.length)
  if (router.globalMiddleware.length === 0 && !hasConditionalMw) {
    // Index all registered methods per exact static path so we never place a
    // single-method static Response into `Bun.serve({ routes })` when another
    // HTTP method on that exact path uses a dynamic handler (which Bun would
    // otherwise intercept with a bare 405 before `fetch()` runs).
    const registeredMethodsByPath = new Map<string, Set<string>>()
    for (const r of router.routes as Route[]) {
      if (r.domain)
        continue
      let set = registeredMethodsByPath.get(r.path)
      if (!set) {
        set = new Set<string>()
        registeredMethodsByPath.set(r.path, set)
      }
      set.add(r.method)
    }

    const preflightHandler = router.config.preflight ?? corsPreflightResponse
    for (const [path, methodResponses] of router.staticResponses) {
      if (userStaticRoutes?.[path])
        continue
      // Verify every sibling HTTP method registered on this path is covered by
      // either `methodResponses` or an already-built native route handler.
      const siblingMethods = registeredMethodsByPath.get(path)
      const existingNative = routes[path]
      let hasUncoveredSibling = false
      if (siblingMethods) {
        for (const m of siblingMethods) {
          if (!methodResponses.has(m) && !existingNative?.[m]) {
            hasUncoveredSibling = true
            break
          }
        }
      }
      if (hasUncoveredSibling)
        continue

      const entry = routes[path] ??= {}
      for (const [method, response] of methodResponses) {
        entry[method] = response
      }
      if (entry.GET && !entry.HEAD && entry.GET instanceof Response) {
        const getRes = entry.GET
        entry.HEAD = new Response(null, {
          status: getRes.status,
          statusText: getRes.statusText,
          headers: getRes.headers,
        })
      }
      if (!entry.OPTIONS) {
        entry.OPTIONS = (req: Request) => preflightHandler(req)
      }
    }
  }

  return Object.keys(routes).length > 0 ? routes : null
}

function dispatchNativeRoute(
  context: NativeRouteDispatchContext,
  req: Request & { params?: Record<string, string> },
): Response | Promise<Response> {
  const { router, route, isWildcard } = context
  const drainState = router as unknown as {
    _draining?: boolean
    _inFlightRequests?: number
    _drainWaiters?: Array<() => void>
  }
  if (drainState._draining) {
    return new Response('Service Unavailable', {
      status: 503,
      headers: { Connection: 'close' },
    })
  }

  drainState._inFlightRequests = (drainState._inFlightRequests || 0) + 1
  const onFinish = () => {
    drainState._inFlightRequests = Math.max(0, (drainState._inFlightRequests || 1) - 1)
    if (drainState._inFlightRequests === 0 && drainState._drainWaiters && drainState._drainWaiters.length > 0) {
      const waiters = drainState._drainWaiters.splice(0)
      for (const wake of waiters) wake()
    }
  }

  const rawParams = req.params
  let params: Record<string, string> = {}
  if (rawParams) {
    let needsDecode = false
    for (const k in rawParams) {
      const v = rawParams[k]
      if (typeof v === 'string' && v.includes('%')) {
        needsDecode = true
        break
      }
    }
    if (needsDecode) {
      for (const k in rawParams) {
        const v = rawParams[k]
        params[k] = typeof v === 'string' && v.includes('%') ? decodeParam(v) : v
      }
    }
    else {
      params = rawParams
    }
  }

  if (isWildcard) {
    // Bun doesn't expose the wildcard remainder as a param; normalize consecutive
    // slashes and decode each segment identically to RouteTrie.paramsFor.
    const rawPathname = getRequestPathname(req.url)
    const pathname = rawPathname.includes('//') ? rawPathname.replace(/\/{2,}/g, '/') : rawPathname
    const basePath = route.path === '*' ? '/' : route.path.slice(0, -1)
    const rawRest = pathname.startsWith(basePath) ? pathname.slice(basePath.length) : ''
    const decodedRest = rawRest
      ? (rawRest.includes('%') ? rawRest.split('/').map(decodeParam).join('/') : rawRest)
      : ''
    params = { ...params, wildcard: decodedRest }
  }

  let response: Response | Promise<Response>
  try {
    response = router._dispatchMatchedRoute(route, req, params)
  }
  catch (error) {
    const errRes = finishNativeRouteError(router, req, error)
    if (errRes instanceof Promise)
      return errRes.finally(onFinish)
    onFinish()
    return errRes
  }

  if (response instanceof Promise) {
    return response.then(
      resolved => finalizeResponse(resolved, req, router.config.compression),
      error => finishNativeRouteError(router, req, error),
    ).finally(onFinish)
  }

  const finalized = finalizeResponse(response, req, router.config.compression)
  if (finalized instanceof Promise) {
    return finalized.finally(onFinish)
  }
  onFinish()
  return finalized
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
  const cookies = createCookieAccessor({
    read: () => getParsedCookies(req),
    write: (name, value, options) => {
      if (!req._cookiesToSet) {
        req._cookiesToSet = []
      }
      req._cookiesToSet.push({ name, value, options })
    },
    remove: (name, options) => {
      if (!req._cookiesToDelete) {
        req._cookiesToDelete = []
      }
      req._cookiesToDelete.push({ name, options })
    },
  })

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
        this._draining = false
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
     * Gracefully stop the running HTTP server, optionally draining in-flight requests
     * up to `drainTimeoutMs` and running an `onShutdown` hook.
     */
    stop: {
      async value(
        options: boolean | {
          closeActiveConnections?: boolean
          drainTimeoutMs?: number
          onShutdown?: () => void | Promise<void>
        } = false,
      ): Promise<void> {
        const closeActiveConnections = typeof options === 'boolean'
          ? options
          : (options.closeActiveConnections ?? false)
        const drainTimeoutMs = typeof options === 'object' ? (options.drainTimeoutMs ?? 0) : 0
        const onShutdown = typeof options === 'object' ? options.onShutdown : undefined

        // Stop admitting new requests while draining in-flight traffic and running hooks
        this._draining = true
        try {
          if (drainTimeoutMs > 0 && (this._inFlightRequests || 0) > 0) {
            await new Promise<void>((resolveDrain) => {
              let settled = false
              const done = () => {
                if (!settled) {
                  settled = true
                  clearTimeout(timer)
                  resolveDrain()
                }
              }
              const timer = setTimeout(done, drainTimeoutMs)
              timer.unref?.()
              const waiters: Array<() => void> = (this._drainWaiters ??= [])
              waiters.push(done)
            })
          }

          if (onShutdown) {
            await onShutdown()
          }

          if (this.serverInstance) {
            const srv = this.serverInstance
            this.serverInstance = null
            unregisterPeerSource(srv)
            await srv.stop(closeActiveConnections)
          }
        }
        finally {
          this._draining = false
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

        // Close the current server cleanly and clear reference before rebinding
        // so a failed Bun.serve() never leaves a stale stopped serverInstance.
        const previousServer = this.serverInstance
        this.serverInstance = null
        unregisterPeerSource(previousServer)
        await previousServer.stop()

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
     * Handle HTTP requests (sync fast-path when handler & middleware are synchronous;
     * tracks in-flight count for graceful `stop({ drainTimeoutMs })` draining).
     */
    handleRequest: {
      value(req: Request): Response | Promise<Response> {
        const self = this as unknown as {
          handleRequestImpl: (r: Request) => Response | Promise<Response>
          config?: { compression?: CompressionOptions }
          _draining?: boolean
          _inFlightRequests?: number
          _drainWaiters?: Array<() => void>
        }

        if (self._draining) {
          return new Response('Service Unavailable', {
            status: 503,
            headers: { Connection: 'close' },
          })
        }

        self._inFlightRequests = (self._inFlightRequests || 0) + 1
        const onFinish = () => {
          self._inFlightRequests = Math.max(0, (self._inFlightRequests || 1) - 1)
          if (self._inFlightRequests === 0 && self._drainWaiters && self._drainWaiters.length > 0) {
            const waiters = self._drainWaiters.splice(0)
            for (const wake of waiters) wake()
          }
        }

        try {
          const result = runWithRequestArguments(req as EnhancedRequest, dispatchHandleRequest, self, req)
          const finalized = finalizeResponse(result, req, self.config?.compression)
          if (finalized instanceof Promise) {
            return finalized.finally(onFinish)
          }
          onFinish()
          return finalized
        }
        catch (err) {
          onFinish()
          throw err
        }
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
          _chainMwVersion?: number
          _mwVersion?: number
        }
        const epoch: number = this._mwEpoch || 0
        const routeMwLen = route.middleware ? route.middleware.length : 0
        const routeMwVersion = route._mwVersion || 0
        const globalMwLen = this.globalMiddleware.length
        const condEntries = (this as any).conditionalMiddleware as Array<{
          condition: (_req: EnhancedRequest) => boolean
          middleware: any[]
        }> | undefined

        let chain: ((_req: EnhancedRequest) => Response | null | Promise<Response | null>) | undefined

        // Evaluate conditional middleware (from router.when(cond).middleware(...)) when registered
        if (condEntries && condEntries.length > 0) {
          const matchedConditional: any[] = []
          for (const entry of condEntries) {
            if (typeof entry.condition === 'function' && entry.condition(enhancedReq)) {
              matchedConditional.push(...entry.middleware)
            }
          }
          if (matchedConditional.length > 0) {
            const invoke = createHandlerInvoker(route.handler, this.config)
            const stack = [
              ...this.globalMiddleware,
              ...matchedConditional,
              ...(route.middleware || []),
              (handlerReq: EnhancedRequest, _next: any) => invoke(handlerReq),
            ]
            chain = resolveMiddlewareChain(this, stack)
          }
        }

        if (!chain) {
          chain = route._compiledChain
          if (!chain || route._chainEpoch !== epoch || route._chainMwLen !== routeMwLen || route._chainMwVersion !== routeMwVersion) {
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
            route._chainMwVersion = routeMwVersion
          }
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

          const response = this.errorHandler(error as Error, enhancedReq)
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

        // Pre-scan non-native routes (constrained, optional, opt-out, mixed segments)
        // so broader native routes (wildcards / unconstrained params) never shadow them
        // in Bun.serve's native route table (which runs BEFORE fetch).
        const nonNativeRoutes: Route[] = []
        for (const route of this.routes as Route[]) {
          if (!NATIVE_METHODS.has(route.method))
            continue
          const isConstrained = Boolean(route.constraints && Object.keys(route.constraints).length > 0)
          const isExcluded = route.nativeDispatch === false || isConstrained || !(route.handler instanceof Response) && !convertPath(route.path)
          if (isExcluded) {
            nonNativeRoutes.push(route)
          }
        }

        const couldShadowNonNative = (bunPath: string, method: string): boolean => {
          if (nonNativeRoutes.length === 0)
            return false
          const isWild = bunPath.endsWith('/*')
          const wildPrefix = isWild ? (bunPath === '/*' ? '/' : bunPath.slice(0, -1)) : ''
          const bunSegs = bunPath.split('/').filter(Boolean)

          for (const nr of nonNativeRoutes) {
            if (nr.method !== method && !(method === 'GET' && nr.method === 'HEAD'))
              continue
            if (isWild) {
              if (wildPrefix === '/' || nr.path.startsWith(wildPrefix) || nr.path === wildPrefix.slice(0, -1)) {
                return true
              }
              continue
            }
            if (!bunPath.includes(':'))
              continue
            const nrSegs = nr.path.split('/').filter(Boolean)
            const nrHasOptOrWild = nr.path.includes('?') || nr.path.includes('*')
            if (!nrHasOptOrWild && nrSegs.length !== bunSegs.length)
              continue
            let overlaps = true
            const len = Math.min(bunSegs.length, nrSegs.length)
            for (let i = 0; i < len; i++) {
              const bs = bunSegs[i]!
              const ns = nrSegs[i]!
              if (ns === '*' || ns.startsWith('{') || bs.startsWith(':'))
                continue
              if (bs !== ns) {
                overlaps = false
                break
              }
            }
            if (overlaps)
              return true
          }
          return false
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
          if (couldShadowNonNative(bunPath, route.method)) {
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
     * Non-async so synchronous route handlers return a `Response` directly with
     * zero Promise allocation!
     */
    handleRequestImpl: {
      value(req: Request): Response | Promise<Response> {
        const handleError = (error: unknown): Response | Promise<Response> => {
          console.error('Error handling request:', error)
          if (this.errorHandler) {
            const enhanced = typeof (req as any).bearerToken === 'function'
              ? (req as EnhancedRequest)
              : this.enhanceRequest(req, {})
            return this.errorHandler(error as Error, enhanced)
          }
          return defaultErrorResponse(error)
        }

        try {
          let pathname: string
          let hostname = 'localhost'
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

          // CORS preflight for a path with no OPTIONS route
          if (req.method === 'OPTIONS' && !match) {
            const preflight = (this.config.preflight ?? corsPreflightResponse)(req)
            return preflight instanceof Promise ? preflight.catch(handleError) : preflight
          }

          if (match) {
            const response = this._dispatchMatchedRoute(match.route, req, match.params)
            return response instanceof Promise ? response.catch(handleError) : response
          }

          // Unmatched route path: handle 405 / fallback / 404 (can be async if global middleware runs)
          return this._handleUnmatchedRequest(req, pathname, hostname, handleError)
        }
        catch (error) {
          return handleError(error)
        }
      },
      writable: true,
      configurable: true,
    },

    _handleUnmatchedRequest: {
      async value(
        req: Request,
        pathname: string,
        hostname: string,
        handleError: (error: unknown) => Response | Promise<Response>,
      ): Promise<Response> {
        try {
          const enhancedReq = this.enhanceRequest(req, {})
          setCurrentRequest(enhancedReq)

          const allowedScan = this.scanAllowedMethods(pathname, hostname, true)
          const allowedMethods = allowedScan.methods
          const defaultJsonHeaders = {
            'Content-Type': 'application/json',
          }

          const runWithGlobalMw = async (
            terminal: (r: EnhancedRequest) => Response | Promise<Response>,
          ): Promise<Response> => {
            if (this.globalMiddleware.length > 0) {
              // Cache the global-middleware wrapper keyed on _mwEpoch; pass terminal via request slot
              const epoch: number = this._mwEpoch || 0
              if (!this._unmatchedGlobalChain || this._unmatchedGlobalChainEpoch !== epoch) {
                const stack = [
                  ...this.globalMiddleware,
                  (r: EnhancedRequest, _next: any) => (r as any)._unmatchedTerminal(r),
                ]
                this._unmatchedGlobalChain = resolveMiddlewareChain(this, stack)
                this._unmatchedGlobalChainEpoch = epoch
              }
              ;(enhancedReq as any)._unmatchedTerminal = terminal
              let response: Response | null
              try {
                response = await this._unmatchedGlobalChain(enhancedReq)
              }
              finally {
                delete (enhancedReq as any)._unmatchedTerminal
              }
              if (response)
                return this.applyModifiedCookies(response, enhancedReq)
            }
            const response = await terminal(enhancedReq)
            return this.applyModifiedCookies(response, enhancedReq)
          }

          if (this.shouldAnswerMethodNotAllowed(allowedScan)) {
            return await runWithGlobalMw((r) => {
              if (this.methodNotAllowedHandler) {
                return this.methodNotAllowedHandler(r, allowedMethods)
              }
              return methodNotAllowedResponse(pathname, req.method, allowedMethods, defaultJsonHeaders)
            })
          }

          if (this.fallbackHandler) {
            return await runWithGlobalMw(r => this.resolveHandler(this.fallbackHandler, r))
          }

          return await runWithGlobalMw((r) => {
            if (this.notFoundHandler) {
              return this.notFoundHandler(r)
            }
            const body = JSON.stringify({
              success: false,
              message: 'Not Found',
              path: pathname,
              method: req.method,
            })
            return markEnrichedNotFoundResponse(new Response(body, {
              status: 404,
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(body)),
              },
            }))
          })
        }
        catch (error) {
          return await handleError(error)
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
