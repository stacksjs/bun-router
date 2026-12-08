/**
 * A client that knows what every endpoint takes and returns, with no
 * generation step between changing a route and seeing the type change.
 *
 * Reads the route map straight out of `createTypedRouter()`'s type, so editing
 * a handler's return shape or its `validations` is a compile error at every
 * call site that disagrees - immediately, with no CLI run and no generated
 * file that could still be holding yesterday's answer.
 *
 * ```ts
 * import type { AppRoutes } from './routes'
 * import { createTypedClient } from '@stacksjs/bun-router'
 *
 * const client = createTypedClient<AppRoutes>({ baseUrl: 'https://api.example.com' })
 *
 * const projects = await client.get('/v1/projects')
 * const one = await client.get('/v1/projects/{id}', { params: { id: '42' } })
 * const created = await client.post('/v1/projects', { name: 'apollo', budget: 1200 })
 * ```
 *
 * A path the API does not serve is a compile error. A body that does not match
 * the handler's declared input is a compile error. The awaited result is the
 * handler's own return type.
 *
 * ## What it does not promise
 *
 * The output type is the handler's return type as TypeScript sees it, not a
 * model of what JSON does to it - a `Date` in a response body arrives as a
 * string, and the type will still say `Date`. A handler that returns a
 * `Response` or a stream has taken over the wire format itself and is typed
 * `unknown`, which is the honest answer.
 *
 * It speaks HTTP and nothing else: no router import, no server code, nothing
 * that stops it being bundled for a browser.
 */

import type { PathsForMethod, RouteMapOf, TypedRouteMap } from './contract'

/** A response the server refused. Carries the parsed body when there was one. */
export class TypedClientError extends Error {
  readonly status: number
  readonly response: Response
  readonly body: unknown

  constructor(response: Response, body: unknown) {
    const detail = typeof (body as { message?: unknown })?.message === 'string'
      ? (body as { message: string }).message
      : response.statusText || 'Request failed'

    super(`${response.status} ${detail}`)
    this.name = 'TypedClientError'
    this.status = response.status
    this.response = response
    this.body = body
  }
}

export interface TypedClientOptions {
  /** Where the API lives. A trailing slash is fine. */
  baseUrl: string
  /**
   * Headers on every request. A function is called per request, so an auth
   * token that rotates does not have to be a new client.
   */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)
  /** Swap the fetch implementation - a test double, or one that retries. */
  fetch?: typeof globalThis.fetch
  credentials?: RequestInit['credentials']
  /**
   * Called instead of throwing when the server answers 4xx/5xx. Return a value
   * to have it become the call's result; throw to keep the default behaviour.
   */
  onError?: (error: TypedClientError) => unknown
}

/** Per-call options. `params` is required when the path has required params. */
export interface TypedRequestOptions<TParams extends Record<string, string>> {
  params?: TParams
  query?: Record<string, string | number | boolean | undefined>
  headers?: RequestInit['headers']
  signal?: AbortSignal
}

export interface TypedRequestOptionsWithParams<TParams extends Record<string, string>> extends TypedRequestOptions<TParams> {
  params: TParams
}

type RequiredParamKeys<T> = {
  [K in keyof T]-?: [T[K]] extends [never] ? never : (object extends Pick<T, K> ? never : K)
}[keyof T]

type OptionsTuple<TParams extends Record<string, string>>
  = [RequiredParamKeys<TParams>] extends [never]
    ? [options?: TypedRequestOptions<TParams>]
    : [options: TypedRequestOptionsWithParams<TParams>]

type Route<T, M extends string, P extends string>
  = RouteMapOf<T> extends infer R
    ? (R extends TypedRouteMap ? (`${M} ${P}` extends keyof R ? R[`${M} ${P}`] : never) : never)
    : never

type Input<T, M extends string, P extends string> = Route<T, M, P>['input']
type Output<T, M extends string, P extends string> = Route<T, M, P>['output']
type Params<T, M extends string, P extends string> = Route<T, M, P>['params']

type Paths<T, M extends string>
  = RouteMapOf<T> extends infer R
    ? (R extends TypedRouteMap ? PathsForMethod<R, M> : never)
    : never

export interface TypedClient<T> {
  get: <P extends Paths<T, 'GET'>>(path: P, ...args: OptionsTuple<Params<T, 'GET', P>>)
  => Promise<Output<T, 'GET', P>>
  post: <P extends Paths<T, 'POST'>>(path: P, body: Input<T, 'POST', P>, ...args: OptionsTuple<Params<T, 'POST', P>>)
  => Promise<Output<T, 'POST', P>>
  put: <P extends Paths<T, 'PUT'>>(path: P, body: Input<T, 'PUT', P>, ...args: OptionsTuple<Params<T, 'PUT', P>>)
  => Promise<Output<T, 'PUT', P>>
  patch: <P extends Paths<T, 'PATCH'>>(path: P, body: Input<T, 'PATCH', P>, ...args: OptionsTuple<Params<T, 'PATCH', P>>)
  => Promise<Output<T, 'PATCH', P>>
  delete: <P extends Paths<T, 'DELETE'>>(path: P, ...args: OptionsTuple<Params<T, 'DELETE', P>>)
  => Promise<Output<T, 'DELETE', P>>
  /**
   * The untyped escape hatch, for when you need the `Response` itself -
   * a redirect to follow by hand, a header to read, a body to stream.
   */
  raw: (method: string, path: string, init?: RequestInit & { params?: Record<string, string>, query?: Record<string, unknown> })
  => Promise<Response>
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Fill `{name}`, `{name?}`, `{name:pattern}`, `:name`, and `:name?` placeholders.
 * Throws if any required placeholder remains unfilled.
 */
function fillParams(path: string, params?: Record<string, string>): string {
  let filled = path

  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined)
        continue
      const escapedKey = escapeRegExp(key)
      const encoded = encodeURIComponent(String(value))
      // Replace {key}, {key?}, {key:constraint}, {key:constraint?}
      filled = filled.replace(new RegExp(`\\{${escapedKey}(?::[^}]*)?\\??\\}`, 'g'), () => encoded)
      // Replace :key and :key? (case-sensitive)
      filled = filled.replace(new RegExp(`:${escapedKey}\\??(?![A-Za-z0-9_])`, 'g'), () => encoded)
    }
  }

  // Remove unfilled optional placeholders (`{slug?}` or `/:slug?`) and clean double slashes
  if (filled.includes('?')) {
    filled = filled
      .replace(/\/?\{[^}]+\?\}/g, '')
      .replace(/\/?:[A-Za-z_][A-Za-z0-9_]*\?(?![A-Za-z0-9_])/g, '')
      .replace(/\/{2,}/g, '/')
    if (filled === '')
      filled = '/'
  }

  // Fail fast if any required placeholders remain unfilled
  const missingBrace = filled.match(/\{[^}?]+\}/g) ?? []
  const missingColon = filled.match(/(?:^|\/):[A-Za-z_][A-Za-z0-9_]*/g)?.map(s => s.replace(/^\//, '')) ?? []
  const missing = [...missingBrace, ...missingColon]
  if (missing.length > 0) {
    throw new Error(`Missing required route params for '${path}': ${missing.join(', ')}`)
  }

  return filled.startsWith('/') ? filled : `/${filled}`
}

function withQuery(url: string, query?: Record<string, unknown>): string {
  if (!query)
    return url

  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null)
      search.append(key, String(value))
  }

  const rendered = search.toString()
  if (!rendered)
    return url

  return url.includes('?') ? `${url}&${rendered}` : `${url}?${rendered}`
}

/**
 * Read the body the way its content type says to.
 *
 * A 204 has nothing to read, and calling `.json()` on it throws - which turned
 * every successful delete into a client-side error.
 */
async function readBody(response: Response): Promise<unknown> {
  if (
    response.status === 204
    || response.status === 205
    || response.status === 304
    || response.headers.get('content-length') === '0'
  ) {
    return undefined
  }

  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  const text = await response.text()
  if (type.includes('json')) {
    if (!text)
      return undefined
    try {
      return JSON.parse(text)
    }
    catch {
      return text
    }
  }

  return text
}

function mergeHeaders(base: Record<string, string>, extra?: RequestInit['headers']): Headers {
  const merged = new Headers(base)
  if (extra) {
    const extraHeaders = new Headers(extra as any)
    extraHeaders.forEach((value, key) => {
      merged.set(key, value)
    })
  }
  return merged
}

function isRawBodyInit(value: unknown): value is FormData | URLSearchParams | Blob | ArrayBuffer | ArrayBufferView | ReadableStream {
  return (
    value instanceof FormData
    || value instanceof URLSearchParams
    || value instanceof Blob
    || value instanceof ArrayBuffer
    || ArrayBuffer.isView(value)
    || value instanceof ReadableStream
  )
}

export function createTypedClient<T>(options: TypedClientOptions): TypedClient<T> {
  const base = options.baseUrl.replace(/\/+$/, '')
  const doFetch = options.fetch ?? globalThis.fetch

  async function baseHeaders(): Promise<Record<string, string>> {
    if (typeof options.headers === 'function')
      return await options.headers()
    return options.headers ?? {}
  }

  async function send(
    method: string,
    path: string,
    body: unknown,
    hasBody: boolean,
    opts?: TypedRequestOptions<Record<string, string>>,
  ): Promise<unknown> {
    const url = withQuery(`${base}${fillParams(path, opts?.params)}`, opts?.query)

    const headers = mergeHeaders({ accept: 'application/json', ...(await baseHeaders()) }, opts?.headers)
    let serializedBody: RequestInit['body']
    if (hasBody && body !== undefined) {
      if (isRawBodyInit(body)) {
        serializedBody = body as RequestInit['body']
      }
      else {
        if (!headers.has('content-type'))
          headers.set('content-type', 'application/json')
        serializedBody = JSON.stringify(body)
      }
    }

    const response = await doFetch(url, {
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    })

    const parsed = await readBody(response)

    if (!response.ok) {
      const error = new TypedClientError(response, parsed)
      if (options.onError)
        return options.onError(error)
      throw error
    }

    return parsed
  }

  return {
    get: ((path: string, opts?: any) => send('GET', path, undefined, false, opts)) as TypedClient<T>['get'],
    post: ((path: string, body: unknown, opts?: any) => send('POST', path, body, true, opts)) as TypedClient<T>['post'],
    put: ((path: string, body: unknown, opts?: any) => send('PUT', path, body, true, opts)) as TypedClient<T>['put'],
    patch: ((path: string, body: unknown, opts?: any) => send('PATCH', path, body, true, opts)) as TypedClient<T>['patch'],
    delete: ((path: string, opts?: any) => send('DELETE', path, undefined, false, opts)) as TypedClient<T>['delete'],

    async raw(method, path, init) {
      const { params, query, headers: extraHeaders, ...rest } = init ?? {}
      const url = withQuery(`${base}${fillParams(path, params)}`, query)
      const headers = mergeHeaders(await baseHeaders(), extraHeaders)

      return await doFetch(url, {
        ...(options.credentials ? { credentials: options.credentials } : {}),
        ...rest,
        method,
        headers,
      })
    },
  }
}
