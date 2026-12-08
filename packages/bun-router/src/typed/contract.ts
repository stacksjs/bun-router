/**
 * The contract between a typed router and a typed client.
 *
 * One route map, keyed `"METHOD /path"`, describing what each endpoint takes,
 * what it answers with, and what its path needs. `createTypedRouter()`
 * accumulates one of these into its own type as routes are registered;
 * `createTypedClient()` reads it back. Nothing else needs to know it exists.
 *
 * It lives in its own module, with no imports, because both halves depend on
 * it and neither should have to depend on the other.
 */

/** One route: what a client sends, what it gets back, what the path needs. */
export interface TypedRoute {
  input: unknown
  output: unknown
  params: Record<string, string | undefined>
}

/** A whole API, keyed `"METHOD /path"` (e.g. `"GET /v1/projects"`). */
export type TypedRouteMap = Record<string, TypedRoute>

/**
 * The route map behind a typed router, or the map itself.
 *
 * `createTypedRouter()` accumulates its map into a phantom `__routes`
 * property, so `typeof api` carries it and this reads it back out. Passing a
 * map type directly works too, which is what an application that would rather
 * name its API explicitly will export.
 */
export type RouteMapOf<T> = T extends { __routes?: infer R }
  ? ([R] extends [TypedRouteMap | undefined] ? NonNullable<R> : never)
  : (T extends TypedRouteMap ? T : never)

/** The paths one method serves, as a union of path literals. */
export type PathsForMethod<R extends TypedRouteMap, M extends string>
  = Extract<keyof R, `${M} ${string}`> extends `${M} ${infer P}` ? P : never

/** The HTTP methods a typed router registers. */
export type TypedMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

/**
 * A `Response` branded with its JSON payload type and status code so handlers
 * that need custom headers or status codes still flow their output type into
 * `createTypedClient()` instead of collapsing to `unknown`.
 */
export type TypedResponse<TData, TStatus extends number = number> = Response & {
  readonly __typedResponseBody: TData
  readonly __typedResponseStatus: TStatus
}

/**
 * Create a JSON `Response` carrying compile-time payload & status types for
 * `createTypedRouter()` / `createTypedClient()`.
 *
 * @example
 * router.post('/v1/projects', async (req) => {
 *   return typedJson({ id: 1 }, 201, { 'x-request-id': 'abc' })
 * })
 */
export function typedJson<TData, TStatus extends number = 200>(
  data: TData,
  statusOrInit?: TStatus | (ResponseInit & { status?: TStatus }),
  extraHeaders?: RequestInit['headers'],
): TypedResponse<TData, TStatus> {
  const baseInit: ResponseInit = typeof statusOrInit === 'number'
    ? { status: statusOrInit }
    : { ...statusOrInit }
  const headers = new Headers(baseInit.headers as any)
  if (extraHeaders) {
    new Headers(extraHeaders as any).forEach((value, key) => {
      headers.set(key, value)
    })
  }
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json; charset=utf-8')
  }
  return new Response(JSON.stringify(data), {
    ...baseInit,
    status: baseInit.status ?? 200,
    headers,
  }) as TypedResponse<TData, TStatus>
}
