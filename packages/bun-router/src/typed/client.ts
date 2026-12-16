/**
 * A client that knows what every endpoint takes and returns, with no
 * generation step between changing a route and seeing the type change.
 *
 * Reads the route map straight out of `createTypedRouter()`'s type, so editing
 * a handler's return shape or its `validations`/Standard Schema is a compile
 * error at every call site that disagrees — immediately, with no CLI run.
 *
 * It speaks HTTP and nothing else: no router import, no server code, nothing
 * that stops it being bundled for a browser.
 */

import type { PathsForMethod, RouteMapOf, TypedMethod, TypedRouteMap } from './contract'

/** A response the server refused. Carries the parsed body when there was one. */
export class TypedClientError extends Error {
  readonly status: number
  readonly response: Response
  readonly body: unknown

  constructor(response: Response, body: unknown) {
    const detail = typeof (body as { message?: unknown })?.message === 'string'
      ? (body as { message: string }).message
      : typeof (body as { error?: unknown })?.error === 'string'
        ? (body as { error: string }).error
        : response.statusText || 'Request failed'

    super(`${response.status} ${detail}`)
    this.name = 'TypedClientError'
    this.status = response.status
    this.response = response
    this.body = body
  }
}

export type TypedQueryValue = string | number | boolean | ReadonlyArray<string | number | boolean> | undefined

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
  /** Default request timeout in milliseconds (can be overridden per request). */
  timeout?: number
  /** Interceptor invoked before fetch. Return a modified `RequestInit` to replace it. */
  onRequest?: (url: string, init: RequestInit) => void | RequestInit | Promise<void | RequestInit>
  /** Interceptor invoked after fetch resolves (before status/body handling). */
  onResponse?: (response: Response) => void | Promise<void>
  /**
   * Called instead of throwing when the server answers 4xx/5xx. Return a value
   * to have it become the call's result; throw to keep the default behaviour.
   */
  onError?: (error: TypedClientError) => unknown
}

/** Per-call options. `params` is required when the path has required params. */
export interface TypedRequestOptions<TParams extends Record<string, string | undefined>> {
  params?: TParams
  query?: Record<string, TypedQueryValue>
  headers?: RequestInit['headers']
  signal?: AbortSignal
  /** Per-request timeout in milliseconds (overrides client default timeout). */
  timeout?: number
  /** Override how the response body is decoded (default: `'auto'`). */
  responseType?: 'auto' | 'json' | 'text' | 'arrayBuffer' | 'blob'
}

export interface TypedRequestOptionsWithParams<TParams extends Record<string, string | undefined>> extends TypedRequestOptions<TParams> {
  params: TParams
}

export interface TypedDeleteRequestOptions<TParams extends Record<string, string | undefined>, TBody = unknown> extends TypedRequestOptions<TParams> {
  body?: TBody
}

export interface TypedDeleteRequestOptionsWithParams<TParams extends Record<string, string | undefined>, TBody = unknown> extends TypedRequestOptionsWithParams<TParams> {
  body?: TBody
}

type RequiredParamKeys<T> = {
  [K in keyof T]-?: [T[K]] extends [never] ? never : (object extends Pick<T, K> ? never : K)
}[keyof T]

type OptionsTuple<TParams extends Record<string, string | undefined>>
  = [RequiredParamKeys<TParams>] extends [never]
    ? [options?: TypedRequestOptions<TParams>]
    : [options: TypedRequestOptionsWithParams<TParams>]

type DeleteOptionsTuple<TParams extends Record<string, string | undefined>, TBody>
  = [RequiredParamKeys<TParams>] extends [never]
    ? [options?: TypedDeleteRequestOptions<TParams, TBody>]
    : [options: TypedDeleteRequestOptionsWithParams<TParams, TBody>]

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
  delete: <P extends Paths<T, 'DELETE'>>(path: P, ...args: DeleteOptionsTuple<Params<T, 'DELETE', P>, Input<T, 'DELETE', P>>)
  => Promise<Output<T, 'DELETE', P>>
  head: <P extends Paths<T, 'HEAD'>>(path: P, ...args: OptionsTuple<Params<T, 'HEAD', P>>)
  => Promise<Headers>
  options: <P extends Paths<T, 'OPTIONS'>>(path: P, ...args: OptionsTuple<Params<T, 'OPTIONS', P>>)
  => Promise<Output<T, 'OPTIONS', P>>
  /**
   * The untyped escape hatch, for when you need the `Response` itself -
   * a redirect to follow by hand, a header to read, a body to stream.
   */
  raw: (
    method: TypedMethod | (string & {}),
    path: string,
    init?: RequestInit & {
      params?: Record<string, string | undefined>
      query?: Record<string, TypedQueryValue>
      timeout?: number
    },
  ) => Promise<Response>
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function encodeWildcardSegments(value: string): string {
  return value.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

/**
 * Fill `{name}`, `{name?}`, `{name:pattern}`, `{name}*`, `:name`, `:name?`, and `*` placeholders.
 * Throws if any required placeholder remains unfilled.
 */
function fillParams(path: string, params?: Record<string, string | undefined>): string {
  let filled = path

  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined)
        continue
      const strValue = String(value)

      if (key === '*' || key === 'wildcard') {
        if (/(?<!\})\*/.test(filled)) {
          const encodedWildcard = encodeWildcardSegments(strValue)
          filled = filled.replace(/(?<!\})\*/g, () => encodedWildcard)
          if (key === '*')
            continue
        }
      }

      const escapedKey = escapeRegExp(key)
      const encoded = encodeURIComponent(strValue)
      const encodedWildcard = encodeWildcardSegments(strValue)

      // Replace {key}* (named wildcard) before {key}
      filled = filled.replace(new RegExp(`\\{${escapedKey}\\}\\*`, 'g'), () => encodedWildcard)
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
  const missingWildcard = filled.includes('*') ? ['*'] : []
  const missing = [...missingBrace, ...missingColon, ...missingWildcard]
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
    if (value === undefined || value === null)
      continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null)
          search.append(key, String(item))
      }
    }
    else {
      search.append(key, String(value))
    }
  }

  const rendered = search.toString()
  if (!rendered)
    return url

  return url.includes('?') ? `${url}&${rendered}` : `${url}?${rendered}`
}

function isBinaryContentType(contentType: string): boolean {
  return (
    contentType.includes('application/octet-stream')
    || contentType.startsWith('image/')
    || contentType.startsWith('audio/')
    || contentType.startsWith('video/')
    || contentType.includes('application/pdf')
    || contentType.includes('application/zip')
    || contentType.includes('application/gzip')
    || contentType.startsWith('font/')
  )
}

/**
 * Read the body the way its content type (or explicit `responseType`) says to.
 *
 * A 204/205/304 has nothing to read; binary content types decode as `ArrayBuffer`
 * instead of corrupting bytes via UTF-8 text decoding.
 */
async function readBody(
  response: Response,
  responseType: 'auto' | 'json' | 'text' | 'arrayBuffer' | 'blob' = 'auto',
): Promise<unknown> {
  if (
    response.status === 204
    || response.status === 205
    || response.status === 304
    || response.headers.get('content-length') === '0'
  ) {
    return undefined
  }

  if (responseType === 'arrayBuffer')
    return await response.arrayBuffer()
  if (responseType === 'blob')
    return await response.blob()
  if (responseType === 'text')
    return await response.text()

  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  if (responseType === 'auto' && isBinaryContentType(type)) {
    return await response.arrayBuffer()
  }

  const text = await response.text()
  if (responseType === 'json' || type.includes('json')) {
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

function resolveSignal(userSignal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
  if (timeoutMs === undefined || timeoutMs <= 0) {
    return userSignal
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!userSignal) {
    return timeoutSignal
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([userSignal, timeoutSignal])
  }
  return userSignal
}

export function createTypedClient<T>(options: TypedClientOptions): TypedClient<T> {
  const base = options.baseUrl.replace(/\/+$/, '')
  const doFetch = options.fetch ?? globalThis.fetch

  async function baseHeaders(): Promise<Record<string, string>> {
    if (typeof options.headers === 'function')
      return await options.headers()
    return options.headers ?? {}
  }

  async function executeFetch(url: string, init: RequestInit): Promise<Response> {
    let finalInit = init
    if (options.onRequest) {
      const modified = await options.onRequest(url, finalInit)
      if (modified)
        finalInit = modified
    }
    const response = await doFetch(url, finalInit)
    if (options.onResponse) {
      await options.onResponse(response)
    }
    return response
  }

  async function send(
    method: string,
    path: string,
    body: unknown,
    hasBody: boolean,
    opts?: TypedRequestOptions<Record<string, string | undefined>>,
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

    const signal = resolveSignal(opts?.signal, opts?.timeout ?? options.timeout)
    const response = await executeFetch(url, {
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
      ...(signal ? { signal } : {}),
    })

    if (method === 'HEAD') {
      if (!response.ok) {
        const error = new TypedClientError(response, undefined)
        if (options.onError)
          return options.onError(error)
        throw error
      }
      return response.headers
    }

    const parsed = await readBody(response, opts?.responseType)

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
    delete: ((path: string, opts?: any) => {
      const hasBody = Boolean(opts && 'body' in opts && opts.body !== undefined)
      return send('DELETE', path, hasBody ? opts.body : undefined, hasBody, opts)
    }) as TypedClient<T>['delete'],
    head: ((path: string, opts?: any) => send('HEAD', path, undefined, false, opts)) as TypedClient<T>['head'],
    options: ((path: string, opts?: any) => send('OPTIONS', path, undefined, false, opts)) as TypedClient<T>['options'],

    async raw(method, path, init) {
      const { params, query, headers: extraHeaders, timeout, signal: userSignal, ...rest } = init ?? {}
      const url = withQuery(`${base}${fillParams(path, params)}`, query)
      const headers = mergeHeaders(await baseHeaders(), extraHeaders)
      const signal = resolveSignal(userSignal ?? undefined, timeout ?? options.timeout)

      return await executeFetch(url, {
        ...(options.credentials ? { credentials: options.credentials } : {}),
        ...rest,
        method,
        headers,
        ...(signal ? { signal } : {}),
      })
    },
  }
}
