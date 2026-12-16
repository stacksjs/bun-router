/**
 * Routes a TypeScript consumer can see the shape of, with no generation step.
 *
 * `createTypedRouter()` registers through the ordinary router while
 * accumulating a route map into its own type, and `createTypedClient()` reads
 * that map back — so a TypeScript consumer gets input and output inference
 * with no CLI step.
 */

import type { EnhancedRequest, ExtractRouteParams, MiddlewareHandler, MiddlewareReference, Route } from '../types'
import type { RouteMapOf, TypedRouteMap } from './contract'
import type { InputOf, OutputOf } from './endpoint'
import { registerNamedRoute } from '../url'

/**
 * A path's params, normalized.
 *
 * `ExtractRouteParams` answers `Record<string, never>` for a path with no parameters.
 */
export type TypedRouteParams<P extends string>
  = keyof ExtractRouteParams<P> extends never ? Record<string, never> : ExtractRouteParams<P>

/** Request shape passed to inline typed-router handlers, with path params narrowed to `P`. */
export type TypedHandlerRequest<P extends string> = Omit<EnhancedRequest, 'params'> & {
  params: TypedRouteParams<P>
}

/** Handler accepted for path `P` (plain function with narrowed `req.params`, or action object). */
export type TypedRouteHandlerFor<P extends string> =
  | ((req: TypedHandlerRequest<P>) => any)
  | { handle: (..._args: any[]) => any }

/** Join a router prefix with a route path at compile time. */
export type JoinRoutePath<TPrefix extends string, TPath extends string> =
  TPrefix extends ''
    ? TPath
    : TPrefix extends `${infer CleanPrefix}/`
      ? JoinRoutePath<CleanPrefix, TPath>
      : TPath extends '/'
        ? TPrefix
        : TPath extends `/${infer CleanPath}`
          ? `${TPrefix}/${CleanPath}`
          : `${TPrefix}/${TPath}`

type Entry<P extends string, H> = {
  input: InputOf<H>
  output: OutputOf<H>
  params: TypedRouteParams<P>
}

/**
 * Per-route settings.
 *
 * An argument rather than a chained call, because chaining `.middleware()`
 * would return the route and lose the accumulated map. Applied directly on
 * native `Router` instances or by calling the matching chainable methods on
 * wrapper registrars; see {@link TypedRegistrar}.
 */
export interface TypedRouteOptions {
  middleware?: MiddlewareReference | MiddlewareHandler | readonly (MiddlewareReference | MiddlewareHandler)[]
  name?: string
  skipCsrf?: boolean
  requireCsrf?: boolean
  rateLimit?: { max: number, window?: 'second' | 'minute' | 'hour' | 'day' | number }
}

/**
 * Anything that can register a route.
 *
 * `Router` satisfies this, and so does any wrapper around it. The return value
 * is whatever that router hands back: when it is a `Router` or chainable route,
 * {@link TypedRouteOptions} are applied to it.
 */
export interface TypedRegistrar {
  get: (path: string, handler: any) => unknown
  post: (path: string, handler: any) => unknown
  put: (path: string, handler: any) => unknown
  patch: (path: string, handler: any) => unknown
  delete: (path: string, handler: any) => unknown
  head?: (path: string, handler: any) => unknown
  options?: (path: string, handler: any) => unknown
}

/**
 * The builder. Each method returns the builder at runtime and a wider type
 * at compile time, which is what puts the route map in `typeof api` without
 * anything being written down twice.
 */
export interface TypedRouter<R extends TypedRouteMap = {}, TPrefix extends string = ''> {
  /**
   * Phantom. Never set at runtime; it is where `RouteMapOf` reads the
   * accumulated map from.
   */
  readonly __routes?: R

  get: <P extends string, H extends TypedRouteHandlerFor<JoinRoutePath<TPrefix, P>>>(
    path: P,
    handler: H,
    options?: TypedRouteOptions,
  ) => TypedRouter<Omit<R, `GET ${JoinRoutePath<TPrefix, P>}`> & { [K in `GET ${JoinRoutePath<TPrefix, P>}`]: Entry<JoinRoutePath<TPrefix, P>, H> }, TPrefix>

  post: <P extends string, H extends TypedRouteHandlerFor<JoinRoutePath<TPrefix, P>>>(
    path: P,
    handler: H,
    options?: TypedRouteOptions,
  ) => TypedRouter<Omit<R, `POST ${JoinRoutePath<TPrefix, P>}`> & { [K in `POST ${JoinRoutePath<TPrefix, P>}`]: Entry<JoinRoutePath<TPrefix, P>, H> }, TPrefix>

  put: <P extends string, H extends TypedRouteHandlerFor<JoinRoutePath<TPrefix, P>>>(
    path: P,
    handler: H,
    options?: TypedRouteOptions,
  ) => TypedRouter<Omit<R, `PUT ${JoinRoutePath<TPrefix, P>}`> & { [K in `PUT ${JoinRoutePath<TPrefix, P>}`]: Entry<JoinRoutePath<TPrefix, P>, H> }, TPrefix>

  patch: <P extends string, H extends TypedRouteHandlerFor<JoinRoutePath<TPrefix, P>>>(
    path: P,
    handler: H,
    options?: TypedRouteOptions,
  ) => TypedRouter<Omit<R, `PATCH ${JoinRoutePath<TPrefix, P>}`> & { [K in `PATCH ${JoinRoutePath<TPrefix, P>}`]: Entry<JoinRoutePath<TPrefix, P>, H> }, TPrefix>

  delete: <P extends string, H extends TypedRouteHandlerFor<JoinRoutePath<TPrefix, P>>>(
    path: P,
    handler: H,
    options?: TypedRouteOptions,
  ) => TypedRouter<Omit<R, `DELETE ${JoinRoutePath<TPrefix, P>}`> & { [K in `DELETE ${JoinRoutePath<TPrefix, P>}`]: Entry<JoinRoutePath<TPrefix, P>, H> }, TPrefix>

  head: <P extends string, H extends TypedRouteHandlerFor<JoinRoutePath<TPrefix, P>>>(
    path: P,
    handler: H,
    options?: TypedRouteOptions,
  ) => TypedRouter<Omit<R, `HEAD ${JoinRoutePath<TPrefix, P>}`> & { [K in `HEAD ${JoinRoutePath<TPrefix, P>}`]: Entry<JoinRoutePath<TPrefix, P>, H> }, TPrefix>

  options: <P extends string, H extends TypedRouteHandlerFor<JoinRoutePath<TPrefix, P>>>(
    path: P,
    handler: H,
    options?: TypedRouteOptions,
  ) => TypedRouter<Omit<R, `OPTIONS ${JoinRoutePath<TPrefix, P>}`> & { [K in `OPTIONS ${JoinRoutePath<TPrefix, P>}`]: Entry<JoinRoutePath<TPrefix, P>, H> }, TPrefix>

  /**
   * Create a prefixed typed-router view whose routes are prefixed both at
   * compile time and at runtime while keeping all routes accumulated so far.
   */
  prefix: <TNextPrefix extends string>(prefix: TNextPrefix) => TypedRouter<R, JoinRoutePath<TPrefix, TNextPrefix>>

  /**
   * Merge another typed router's route map into this one. If the other typed
   * router was created against a different underlying registrar, its routes are
   * also replayed onto this router so runtime dispatch and types stay in sync.
   */
  merge: <TOther extends TypedRouter<any, any>>(
    other: TOther,
  ) => TypedRouter<Omit<R, keyof RouteMapOf<TOther>> & RouteMapOf<TOther>, TPrefix>
}

/** The accumulated route map, pulled back out of a builder's type. */
export type RoutesOf<T> = T extends TypedRouter<infer R, any> ? R : never

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const
type MethodName = typeof METHODS[number]

interface ChainableLike {
  middleware?: (name: string | MiddlewareHandler | readonly (string | MiddlewareHandler)[]) => unknown
  name?: (routeName: string) => unknown
  skipCsrf?: () => unknown
  requireCsrf?: () => unknown
  rateLimit?: (max: number, window: string | number) => unknown
}

interface NativeRouterLike {
  routes: Route[]
  domains?: Record<string, Route[]>
  currentDomain?: string | null
  namedRoutes: Map<string, Route>
  staticResponses?: Map<string, Map<string, Response>>
  namedMiddleware?: Map<string, (params?: string) => MiddlewareHandler>
  resolveMiddleware: (mw: string | MiddlewareHandler) => MiddlewareHandler | null
}

interface RecordedRegistration {
  method: MethodName
  path: string
  handler: unknown
  options?: TypedRouteOptions
}

const INTERNAL_STATE = Symbol('typedRouterState')

interface InternalRouterState {
  registrar: TypedRegistrar
  registrations: RecordedRegistration[]
}

function isNativeRouter(value: unknown): value is NativeRouterLike {
  return (
    typeof value === 'object'
    && value !== null
    && Array.isArray((value as NativeRouterLike).routes)
    && (value as NativeRouterLike).namedRoutes instanceof Map
    && typeof (value as NativeRouterLike).resolveMiddleware === 'function'
  )
}

function joinRuntimePaths(prefix: string, path: string): string {
  if (!prefix)
    return path
  const cleanPrefix = prefix.replace(/\/+$/, '')
  if (path === '/' || path === '')
    return cleanPrefix || '/'
  return path.startsWith('/') ? `${cleanPrefix}${path}` : `${cleanPrefix}/${path}`
}

function resolveWindowMs(window: 'second' | 'minute' | 'hour' | 'day' | number = 'minute'): number {
  if (typeof window === 'number')
    return Math.max(1000, window * 1000)
  switch (window) {
    case 'second': return 1000
    case 'minute': return 60_000
    case 'hour': return 3_600_000
    case 'day': return 86_400_000
    default: return 60_000
  }
}

function createInlineRateLimiter(max: number, window: 'second' | 'minute' | 'hour' | 'day' | number = 'minute'): MiddlewareHandler {
  const windowMs = resolveWindowMs(window)
  const buckets = new Map<string, { count: number, resetAt: number }>()

  return async (req, next) => {
    const now = Date.now()
    const key = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
      || req.headers.get('x-real-ip')
      || 'global'

    let entry = buckets.get(key)
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs }
      buckets.set(key, entry)
      if (buckets.size > 10_000) {
        for (const [k, v] of buckets) {
          if (now >= v.resetAt)
            buckets.delete(k)
        }
      }
    }

    entry.count++
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
      return new Response(JSON.stringify({ error: 'Too Many Requests', retryAfter }), {
        status: 429,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'retry-after': String(retryAfter),
          'x-ratelimit-limit': String(max),
          'x-ratelimit-remaining': '0',
        },
      })
    }

    const res = await next()
    return res
  }
}

function applyNativeRouterOptions(router: NativeRouterLike, method: string, path: string, options: TypedRouteOptions): void {
  const upperMethod = method.toUpperCase()
  const collection = router.currentDomain && router.domains?.[router.currentDomain]
    ? router.domains[router.currentDomain]
    : router.routes

  const route = collection[collection.length - 1]
  if (!route || route.method !== upperMethod) {
    throw new TypeError(`[typed-router] ${upperMethod} ${path}: could not locate registered route to apply options.`)
  }

  if (options.middleware) {
    const items = Array.isArray(options.middleware) ? options.middleware : [options.middleware]
    if (!route.middleware)
      route.middleware = []
    for (const item of items) {
      const resolved = router.resolveMiddleware(item)
      if (!resolved) {
        throw new TypeError(`[typed-router] ${upperMethod} ${path}: could not resolve middleware "${String(item)}".`)
      }
      route.middleware.push(resolved)
    }
    // Ensure static response bypass does not skip route-level middleware
    router.staticResponses?.get(route.path)?.delete(route.method)
  }

  if (options.name) {
    route.name = options.name
    router.namedRoutes.set(options.name, route)
    registerNamedRoute(options.name, route.path)
  }

  if (options.skipCsrf) {
    ;(route as any).skipCsrf = true
  }

  if (options.requireCsrf) {
    ;(route as any).requireCsrf = true
  }

  if (options.rateLimit) {
    const { max, window = 'minute' } = options.rateLimit
    if (!route.middleware)
      route.middleware = []
    if (router.namedMiddleware?.has('throttle')) {
      const decayMinutes = resolveWindowMs(window) / 60_000
      const resolved = router.resolveMiddleware(`throttle:${max},${decayMinutes}`)
      if (resolved) {
        route.middleware.push(resolved)
      }
    }
    else {
      route.middleware.push(createInlineRateLimiter(max, window))
    }
    router.staticResponses?.get(route.path)?.delete(route.method)
  }
}

/**
 * Apply the options to whatever the registrar handed back.
 *
 * Throws rather than shrugging when the route cannot take one: an option that
 * was silently dropped is a middleware that silently did not run, and on a
 * `middleware: 'auth'` that is an unprotected endpoint nobody was told about.
 */
function applyOptions(registered: unknown, method: string, path: string, options?: TypedRouteOptions): void {
  if (!options)
    return

  if (isNativeRouter(registered)) {
    applyNativeRouterOptions(registered, method, path, options)
    return
  }

  const chain = registered as ChainableLike | null | undefined
  const require = <K extends keyof ChainableLike>(key: K): NonNullable<ChainableLike[K]> => {
    const fn = chain?.[key]
    if (typeof fn !== 'function') {
      throw new TypeError(
        `[typed-router] ${method.toUpperCase()} ${path}: this router's route does not support .${String(key)}(), `
        + `so the \`${String(key)}\` option cannot be applied. Register the route directly instead of dropping it.`,
      )
    }
    return fn as NonNullable<ChainableLike[K]>
  }

  if (options.middleware)
    require('middleware').call(chain, options.middleware)
  if (options.name)
    require('name').call(chain, options.name)
  if (options.skipCsrf)
    require('skipCsrf').call(chain)
  if (options.requireCsrf)
    require('requireCsrf').call(chain)
  if (options.rateLimit)
    require('rateLimit').call(chain, options.rateLimit.max, options.rateLimit.window ?? 'minute')
}

function registerOnTarget(
  registrar: TypedRegistrar,
  method: MethodName,
  fullPath: string,
  handler: unknown,
  options?: TypedRouteOptions,
): void {
  const fn = registrar[method]
  if (typeof fn !== 'function') {
    throw new TypeError(
      `[typed-router] ${method.toUpperCase()} ${fullPath}: underlying registrar does not implement .${method}().`,
    )
  }
  const registered = fn.call(registrar, fullPath, handler)
  applyOptions(registered, method, fullPath, options)
}

function createBuilder(state: InternalRouterState, activePrefix: string): TypedRouter<any, any> {
  const builder = {} as Record<string | symbol, unknown>
  builder[INTERNAL_STATE] = state

  for (const method of METHODS) {
    builder[method] = (path: string, handler: unknown, options?: TypedRouteOptions) => {
      const fullPath = joinRuntimePaths(activePrefix, path)
      registerOnTarget(state.registrar, method, fullPath, handler, options)
      state.registrations.push({ method, path: fullPath, handler, options })
      return builder
    }
  }

  builder.prefix = (nextPrefix: string) => {
    const combinedPrefix = joinRuntimePaths(activePrefix, nextPrefix)
    return createBuilder(state, combinedPrefix)
  }

  builder.merge = (other: unknown) => {
    const otherState = (other as Record<symbol, InternalRouterState | undefined> | null)?.[INTERNAL_STATE]
    if (otherState && otherState.registrar !== state.registrar) {
      for (const reg of otherState.registrations) {
        registerOnTarget(state.registrar, reg.method, reg.path, reg.handler, reg.options)
        state.registrations.push(reg)
      }
    }
    return builder
  }

  return builder as unknown as TypedRouter<any, any>
}

/**
 * Build a typed route group on top of a router.
 *
 * Routes land in that router's table exactly as if they had been registered by
 * hand; the only difference is that the builder's own type remembers them.
 */
export function createTypedRouter(router: TypedRegistrar): TypedRouter {
  const state: InternalRouterState = {
    registrar: router,
    registrations: [],
  }
  return createBuilder(state, '')
}
