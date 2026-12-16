/**
 * Response Factory
 *
 * Implements fluent response helpers with full TypeScript support
 */

import { Buffer } from 'node:buffer'
import type { TypedResponse } from '../typed/contract'
import type { ContentType, ResponseStatus } from '../types'

// ============================================================================
// Types
// ============================================================================

/**
 * JSON response options
 */
export interface JsonResponseOptions {
  status?: ResponseStatus
  headers?: Record<string, string>
  pretty?: boolean
}

/**
 * Download response options
 */
export interface DownloadOptions {
  filename?: string
  headers?: Record<string, string>
  disposition?: 'attachment' | 'inline'
}

/**
 * Stream download options
 */
export interface StreamDownloadOptions extends DownloadOptions {
  contentType?: ContentType
}

/**
 * Cookie options for response
 */
export interface ResponseCookieOptions {
  maxAge?: number
  expires?: Date
  httpOnly?: boolean
  secure?: boolean
  path?: string
  domain?: string
  sameSite?: 'strict' | 'lax' | 'none'
  priority?: 'low' | 'medium' | 'high'
  partitioned?: boolean
}

// ============================================================================
// Response Factory Interface
// ============================================================================

export interface PaginatedResponseBody<T> {
  data: T[]
  meta: {
    current_page: number
    per_page: number
    total: number
    last_page: number
    from: number
    to: number
    path: string
    first_page_url: string
    last_page_url: string
    next_page_url: string | null
    prev_page_url: string | null
  }
}

export interface ResponseFactory {
  json: <T, TStatus extends ResponseStatus = 200>(data: T, options?: (Omit<JsonResponseOptions, 'status'> & { status?: TStatus }) | TStatus) => TypedResponse<T, TStatus>
  noContent: (headers?: Record<string, string>) => Response
  download: (filePath: string, filename?: string, headers?: Record<string, string>) => Promise<Response>
  file: (filePath: string, headers?: Record<string, string>) => Promise<Response>
  streamDownload: (generator: () => AsyncGenerator<string | Uint8Array, void, unknown>, filename: string, options?: StreamDownloadOptions) => Response
  redirect: (url: string, status?: 301 | 302 | 303 | 307 | 308) => Response
  redirectPermanent: (url: string) => Response
  redirectTemporary: (url: string) => Response
  back: (request: Request, fallback?: string) => Response
  view: (html: string, status?: ResponseStatus, headers?: Record<string, string>) => Response
  text: (text: string, status?: ResponseStatus, headers?: Record<string, string>) => Response
  xml: (xml: string, status?: ResponseStatus, headers?: Record<string, string>) => Response
  success: <T = undefined, TStatus extends ResponseStatus = 200>(data?: T, message?: string, status?: TStatus) => TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }) & { message?: string }, TStatus>
  error: <TStatus extends ResponseStatus = 400>(message: string, status?: TStatus, errors?: Record<string, string[]>) => TypedResponse<{ success: false, message: string, errors?: Record<string, string[]> }, TStatus>
  paginate: <T>(data: T[], options: { page: number, perPage: number, total: number, path: string }) => TypedResponse<PaginatedResponseBody<T>, 200>
  created: <T = undefined>(data?: T, location?: string) => TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }), 201>
  accepted: <T = undefined>(data?: T) => TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }), 202>
  notFound: (message?: string) => TypedResponse<{ success: false, message: string }, 404>
  unauthorized: (message?: string) => TypedResponse<{ success: false, message: string }, 401>
  forbidden: (message?: string) => TypedResponse<{ success: false, message: string }, 403>
  badRequest: (message?: string, errors?: Record<string, string[]>) => TypedResponse<{ success: false, message: string, errors?: Record<string, string[]> }, 400>
  validationError: (errors: Record<string, string[]>, message?: string) => TypedResponse<{ success: false, message: string, errors: Record<string, string[]> }, 422>
  unprocessableEntity: (message?: string, errors?: Record<string, string[]>) => TypedResponse<{ success: false, message: string, errors?: Record<string, string[]> }, 422>
  serverError: (message?: string) => TypedResponse<{ success: false, message: string }, 500>
  tooManyRequests: (message?: string, retryAfter?: number) => TypedResponse<{ success: false, message: string }, 429>
}

// ============================================================================
// Response Factory
// ============================================================================

/**
 * Response factory with common response helpers
 */
/**
 * A response whose length is stated, because this module knows it.
 *
 * Every body built here is whole in memory and one call away from its exact
 * byte count. Leaving `Content-Length` off is not free: it is what lets the
 * compression layer reject a sub-threshold body without opening its stream,
 * and a reader loop over an in-memory body costs several times what the
 * response itself does. A caller's own `Content-Length` still wins.
 */
const sharedTextEncoder = new TextEncoder()
const EPOCH_DATE = new Date(0)

function sanitizeCookieAttr(val: string): string {
  // eslint-disable-next-line no-control-regex
  return val.replace(/[;\x00-\x1F\x7F]/g, '')
}

export function buildContentDisposition(filename: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const safeName = filename
    .replace(/[/\\]/g, '_')
    .replace(/[\r\n\0"]/g, '')
    .trim() || 'download'
  const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_')
  if (safeName === asciiFallback && safeName === filename && /^[\w.-]+$/.test(safeName)) {
    return `${disposition}; filename="${asciiFallback}"`
  }
  const encoded = encodeURIComponent(safeName)
    .replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}

export function serializeCookie(name: string, value: string, options: ResponseCookieOptions): string {
  let cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value)}`

  if (options.maxAge !== undefined && Number.isFinite(options.maxAge)) {
    cookie += `; Max-Age=${Math.trunc(options.maxAge)}`
  }
  if (options.expires instanceof Date && !Number.isNaN(options.expires.getTime())) {
    cookie += `; Expires=${options.expires.toUTCString()}`
  }
  if (options.httpOnly) {
    cookie += '; HttpOnly'
  }
  const sameSiteLower = options.sameSite?.toLowerCase()
  if (options.secure || options.partitioned || sameSiteLower === 'none') {
    cookie += '; Secure'
  }
  if (options.path) {
    cookie += `; Path=${sanitizeCookieAttr(options.path)}`
  }
  if (options.domain) {
    cookie += `; Domain=${sanitizeCookieAttr(options.domain)}`
  }
  if (sameSiteLower === 'strict' || sameSiteLower === 'lax' || sameSiteLower === 'none') {
    cookie += `; SameSite=${sameSiteLower.charAt(0).toUpperCase() + sameSiteLower.slice(1)}`
  }
  const priorityLower = options.priority?.toLowerCase()
  if (priorityLower === 'low' || priorityLower === 'medium' || priorityLower === 'high') {
    cookie += `; Priority=${priorityLower.charAt(0).toUpperCase() + priorityLower.slice(1)}`
  }
  if (options.partitioned) {
    cookie += '; Partitioned'
  }

  return cookie
}

function sanitizeRedirectLocation(url: string): string {
  if (/[\r\n\0]/.test(url)) {
    throw new Error('Redirect Location header must not contain CR, LF, or NUL characters')
  }
  return url
}

export function buildPaginatedUrl(path: string, page: number): string {
  const hashIdx = path.indexOf('#')
  const baseAndQuery = hashIdx === -1 ? path : path.slice(0, hashIdx)
  const hash = hashIdx === -1 ? '' : path.slice(hashIdx)
  const queryIdx = baseAndQuery.indexOf('?')
  const basePath = queryIdx === -1 ? baseAndQuery : baseAndQuery.slice(0, queryIdx)
  const params = new URLSearchParams(queryIdx === -1 ? '' : baseAndQuery.slice(queryIdx + 1))
  params.set('page', String(page))
  return `${basePath}?${params.toString()}${hash}`
}

function serialized(body: string, contentType: string, status: ResponseStatus, headers: Record<string, string> | Headers): Response {
  const outHeaders = new Headers(headers)
  const isNullBodyStatus = status === 204 || status === 205 || status === 304
  if (!isNullBodyStatus) {
    if (!outHeaders.has('content-type')) {
      outHeaders.set('Content-Type', contentType)
    }
    if (!outHeaders.has('content-length')) {
      outHeaders.set('Content-Length', String(Buffer.byteLength(body)))
    }
  }
  return new Response(isNullBodyStatus ? null : body, {
    status,
    headers: outHeaders,
  })
}

export const response: ResponseFactory = {
  /**
   * Create a JSON response with proper typing.
   */
  json: <T, TStatus extends ResponseStatus = 200>(data: T, options: (Omit<JsonResponseOptions, 'status'> & { status?: TStatus }) | TStatus = {}): TypedResponse<T, TStatus> => {
    const opts: JsonResponseOptions = typeof options === 'number' ? { status: options } : options
    const { status = 200, headers = {}, pretty = false } = opts
    const body = (pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)) ?? 'null'

    return serialized(body, 'application/json', status, headers) as TypedResponse<T, TStatus>
  },

  /**
   * Create a 204 No Content response
   */
  noContent: (headers: Record<string, string> = {}): Response => {
    return new Response(null, {
      status: 204,
      headers,
    })
  },

  /**
   * Create a file download response
   */
  download: async (
    filePath: string,
    filename?: string,
    headers: Record<string, string> = {},
  ): Promise<Response> => {
    const file = Bun.file(filePath)
    const exists = await file.exists()

    if (!exists) {
      return new Response('File not found', { status: 404 })
    }

    const downloadFilename = filename || filePath.split('/').pop() || 'download'
    const contentType = file.type || 'application/octet-stream'

    const outHeaders = new Headers(headers)
    if (!outHeaders.has('content-type')) {
      outHeaders.set('Content-Type', contentType)
    }
    if (!outHeaders.has('content-disposition')) {
      outHeaders.set('Content-Disposition', buildContentDisposition(downloadFilename, 'attachment'))
    }
    if (!outHeaders.has('content-length')) {
      outHeaders.set('Content-Length', String(file.size))
    }

    return new Response(file, {
      status: 200,
      headers: outHeaders,
    })
  },

  /**
   * Create a file inline response (display in browser)
   */
  file: async (
    filePath: string,
    headers: Record<string, string> = {},
  ): Promise<Response> => {
    const file = Bun.file(filePath)
    const exists = await file.exists()

    if (!exists) {
      return new Response('File not found', { status: 404 })
    }

    const contentType = file.type || 'application/octet-stream'

    const outHeaders = new Headers(headers)
    if (!outHeaders.has('content-type')) {
      outHeaders.set('Content-Type', contentType)
    }
    if (!outHeaders.has('content-length')) {
      outHeaders.set('Content-Length', String(file.size))
    }

    return new Response(file, {
      status: 200,
      headers: outHeaders,
    })
  },

  /**
   * Create a stream download response
   */
  streamDownload: (
    generator: () => AsyncGenerator<string | Uint8Array, void, unknown>,
    filename: string,
    options: StreamDownloadOptions = {},
  ): Response => {
    const { contentType = 'application/octet-stream', headers = {}, disposition = 'attachment' } = options

    let iterator: AsyncIterator<string | Uint8Array> | null = null
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          if (!iterator)
            iterator = generator()[Symbol.asyncIterator]()
          const { value, done } = await iterator.next()
          if (done) {
            controller.close()
            return
          }
          controller.enqueue(typeof value === 'string' ? sharedTextEncoder.encode(value) : value)
        }
        catch (error) {
          controller.error(error)
        }
      },
      async cancel() {
        await iterator?.return?.()
      },
    })

    const outHeaders = new Headers(headers)
    if (!outHeaders.has('content-type')) {
      outHeaders.set('Content-Type', contentType)
    }
    if (!outHeaders.has('content-disposition')) {
      outHeaders.set('Content-Disposition', buildContentDisposition(filename, disposition))
    }

    return new Response(stream, {
      status: 200,
      headers: outHeaders,
    })
  },

  /**
   * Create a redirect response
   */
  redirect: (url: string, status: 301 | 302 | 303 | 307 | 308 = 302): Response => {
    return new Response(null, {
      status,
      headers: {
        Location: sanitizeRedirectLocation(url),
      },
    })
  },

  /**
   * Create a permanent redirect (301)
   */
  redirectPermanent: (url: string): Response => {
    return response.redirect(url, 301)
  },

  /**
   * Create a temporary redirect (302)
   */
  redirectTemporary: (url: string): Response => {
    return response.redirect(url, 302)
  },

  /**
   * Redirect back (validates Referer is same-origin http/https to prevent open redirects)
   */
  back: (request: Request, fallback: string = '/'): Response => {
    const referer = request.headers.get('referer')
    if (referer && !/[\r\n\0]/.test(referer)) {
      try {
        const reqUrl = new URL(request.url)
        const refUrl = new URL(referer, reqUrl.origin)
        // Reject scheme-relative pathnames (`//evil.com` or `/\evil.com`) which
        // browsers resolve as cross-origin redirects despite matching origin.
        const safePath = !refUrl.pathname.startsWith('//') && !refUrl.pathname.startsWith('/\\')
        if ((refUrl.protocol === 'http:' || refUrl.protocol === 'https:') && refUrl.origin === reqUrl.origin && safePath) {
          return response.redirect(`${refUrl.pathname}${refUrl.search}${refUrl.hash}`)
        }
      }
      catch {
        // Fall back on malformed URL
      }
    }
    return response.redirect(fallback)
  },

  /**
   * Create a view response (HTML)
   */
  view: (html: string, status: ResponseStatus = 200, headers: Record<string, string> = {}): Response => {
    return serialized(html, 'text/html; charset=utf-8', status, headers)
  },

  /**
   * Create a text response
   */
  text: (text: string, status: ResponseStatus = 200, headers: Record<string, string> = {}): Response => {
    return serialized(text, 'text/plain; charset=utf-8', status, headers)
  },

  /**
   * Create an XML response
   */
  xml: (xml: string, status: ResponseStatus = 200, headers: Record<string, string> = {}): Response => {
    return serialized(xml, 'application/xml; charset=utf-8', status, headers)
  },

  /**
   * Create a success response (API)
   */
  success: <T = undefined, TStatus extends ResponseStatus = 200>(data?: T, message?: string, status: TStatus = 200 as TStatus): TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }) & { message?: string }, TStatus> => {
    const body: Record<string, unknown> = { success: true }
    if (data !== undefined)
      body.data = data
    if (message !== undefined)
      body.message = message
    return response.json(body, { status }) as TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }) & { message?: string }, TStatus>
  },

  /**
   * Create an error response (API)
   */
  error: <TStatus extends ResponseStatus = 400>(message: string, status: TStatus = 400 as TStatus, errors?: Record<string, string[]>): TypedResponse<{ success: false, message: string, errors?: Record<string, string[]> }, TStatus> => {
    const body: Record<string, unknown> = { success: false, message }
    if (errors !== undefined)
      body.errors = errors
    return response.json(body, { status }) as TypedResponse<{ success: false, message: string, errors?: Record<string, string[]> }, TStatus>
  },

  /**
   * Create a paginated response
   */
  paginate: <T>(
    data: T[],
    options: {
      page: number
      perPage: number
      total: number
      path: string
    },
  ): TypedResponse<PaginatedResponseBody<T>, 200> => {
    const safePerPage = Math.max(1, Math.trunc(options.perPage) || 1)
    const safeTotal = Math.max(0, Math.trunc(options.total) || 0)
    const safePage = Math.max(1, Math.trunc(options.page) || 1)
    const { path } = options
    const lastPage = Math.max(1, Math.ceil(safeTotal / safePerPage))
    const emptyRange = safeTotal === 0 || safePage > lastPage
    const from = emptyRange ? 0 : (safePage - 1) * safePerPage + 1
    const to = emptyRange ? 0 : Math.min(safePage * safePerPage, safeTotal)

    return response.json({
      data,
      meta: {
        current_page: safePage,
        per_page: safePerPage,
        total: safeTotal,
        last_page: lastPage,
        from,
        to,
        path,
        first_page_url: buildPaginatedUrl(path, 1),
        last_page_url: buildPaginatedUrl(path, lastPage),
        next_page_url: safePage < lastPage ? buildPaginatedUrl(path, safePage + 1) : null,
        prev_page_url: safePage > 1 ? buildPaginatedUrl(path, safePage - 1) : null,
      },
    })
  },

  /**
   * Create a created response (201)
   */
  created: <T = undefined>(data?: T, location?: string): TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }), 201> => {
    const headers: Record<string, string> = {}
    if (location) {
      headers.Location = sanitizeRedirectLocation(location)
    }
    const body: Record<string, unknown> = { success: true }
    if (data !== undefined)
      body.data = data
    return response.json(body, { status: 201, headers }) as TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }), 201>
  },

  /**
   * Create an accepted response (202)
   */
  accepted: <T = undefined>(data?: T): TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }), 202> => {
    const body: Record<string, unknown> = { success: true }
    if (data !== undefined)
      body.data = data
    return response.json(body, { status: 202 }) as TypedResponse<{ success: true } & (T extends undefined ? {} : { data: T }), 202>
  },

  /**
   * Create a not found response (404)
   */
  notFound: (message: string = 'Resource not found'): TypedResponse<{ success: false, message: string }, 404> => {
    return response.error(message, 404)
  },

  /**
   * Create an unauthorized response (401)
   */
  unauthorized: (message: string = 'Unauthorized'): TypedResponse<{ success: false, message: string }, 401> => {
    return response.error(message, 401)
  },

  /**
   * Create a forbidden response (403)
   */
  forbidden: (message: string = 'Forbidden'): TypedResponse<{ success: false, message: string }, 403> => {
    return response.error(message, 403)
  },

  /**
   * Create a bad request response (400)
   */
  badRequest: (message: string = 'Bad request', errors?: Record<string, string[]>): TypedResponse<{ success: false, message: string, errors?: Record<string, string[]> }, 400> => {
    return response.error(message, 400, errors)
  },

  /**
   * Create a validation error response (422)
   */
  validationError: (errors: Record<string, string[]>, message: string = 'Validation failed'): TypedResponse<{ success: false, message: string, errors: Record<string, string[]> }, 422> => {
    return response.error(message, 422, errors) as TypedResponse<{ success: false, message: string, errors: Record<string, string[]> }, 422>
  },

  /**
   * Create an unprocessable entity response (422) - alias for validationError
   */
  unprocessableEntity: (message: string = 'Unprocessable entity', errors?: Record<string, string[]>): TypedResponse<{ success: false, message: string, errors?: Record<string, string[]> }, 422> => {
    return response.error(message, 422, errors)
  },

  /**
   * Create a server error response (500)
   */
  serverError: (message: string = 'Internal server error'): TypedResponse<{ success: false, message: string }, 500> => {
    return response.error(message, 500)
  },

  /**
   * Create a too many requests response (429)
   */
  tooManyRequests: (message: string = 'Too many requests', retryAfter?: number): TypedResponse<{ success: false, message: string }, 429> => {
    const headers: Record<string, string> = {}
    if (retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter >= 0) {
      headers['Retry-After'] = String(Math.ceil(retryAfter))
    }
    return serialized(JSON.stringify({ success: false, message }), 'application/json', 429, headers) as TypedResponse<{ success: false, message: string }, 429>
  },
}

// ============================================================================
// Response Builder
// ============================================================================

/**
 * Fluent response builder
 */
export class ResponseBuilder {
  private _status: ResponseStatus = 200
  private _headers: Headers = new Headers()
  private _cookies: Array<{ name: string, value: string, options: ResponseCookieOptions }> = []
  private _deleteCookies: Array<{ name: string, options: Pick<ResponseCookieOptions, 'path' | 'domain' | 'secure' | 'partitioned' | 'sameSite'> }> = []

  /**
   * Set response status
   */
  status(code: ResponseStatus): this {
    this._status = code
    return this
  }

  /**
   * Add a header (case-insensitive replacement)
   */
  header(name: string, value: string): this {
    this._headers.set(name, value)
    return this
  }

  /**
   * Add multiple headers (case-insensitive replacement)
   */
  withHeaders(headers: Record<string, string>): this {
    for (const [k, v] of Object.entries(headers)) {
      this._headers.set(k, v)
    }
    return this
  }

  /**
   * Add a cookie
   */
  cookie(name: string, value: string, options: ResponseCookieOptions = {}): this {
    this._cookies.push({ name, value, options })
    return this
  }

  /**
   * Remove a cookie
   */
  withoutCookie(name: string, options: Pick<ResponseCookieOptions, 'path' | 'domain' | 'secure' | 'partitioned' | 'sameSite'> = {}): this {
    this._deleteCookies.push({ name, options })
    return this
  }

  private headersRecord(): Record<string, string> {
    const out: Record<string, string> = {}
    this._headers.forEach((value, key) => {
      out[key] = value
    })
    return out
  }

  /**
   * Build JSON response
   */
  json<T>(data: T): TypedResponse<T, ResponseStatus> {
    const res = response.json(data, {
      status: this._status,
      headers: this.headersRecord(),
    })
    return this.applyCookies(res) as TypedResponse<T, ResponseStatus>
  }

  /**
   * Build text response
   */
  text(content: string): Response {
    const res = response.text(content, this._status, this.headersRecord())
    return this.applyCookies(res)
  }

  /**
   * Build HTML response
   */
  html(content: string): Response {
    const res = response.view(content, this._status, this.headersRecord())
    return this.applyCookies(res)
  }

  /**
   * Build no content response
   */
  noContent(): Response {
    const res = response.noContent(this.headersRecord())
    return this.applyCookies(res)
  }

  /**
   * Apply cookies to response
   */
  private applyCookies(res: Response): Response {
    // Zero-cookie fast path: avoid cloning Headers and rebuilding Response
    if (this._cookies.length === 0 && this._deleteCookies.length === 0) {
      return res
    }

    const newHeaders = new Headers(res.headers)

    // Add cookies
    for (const { name, value, options } of this._cookies) {
      newHeaders.append('Set-Cookie', serializeCookie(name, value, options))
    }

    // Delete cookies
    for (const { name, options } of this._deleteCookies) {
      newHeaders.append('Set-Cookie', serializeCookie(name, '', {
        ...options,
        maxAge: 0,
        expires: EPOCH_DATE,
      }))
    }

    return new Response(res.body, {
      status: res.status,
      headers: newHeaders,
    })
  }
}

/**
 * Create a new response builder
 */
export function responseBuilder(): ResponseBuilder {
  return new ResponseBuilder()
}

// Already exported above via const and class declarations
