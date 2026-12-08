/**
 * Request/Response Enhancements - Response Macros
 *
 * Laravel-style response macros for common response patterns
 */

import { Buffer } from 'node:buffer'
import process from 'node:process'
import { buildContentDisposition, buildPaginatedUrl } from './response-factory'

const nativeResponseError = Response.error?.bind(Response)
const RESERVED_MACRO_NAMES = new Set(['__proto__', 'prototype', 'constructor'])
const originalResponseDescriptors = new Map<string, PropertyDescriptor | undefined>()

export interface ResponseMacro {
  name: string
  handler: (...args: any[]) => Response
}

export interface ApiResponse<T = unknown> {
  data?: T
  message?: string
  error?: string
  errors?: Record<string, string[]>
  meta?: Record<string, unknown>
  links?: Record<string, string>
  timestamp?: string
}

export interface PaginatedResponse<T = unknown> extends ApiResponse<T[]> {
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
    next_page_url?: string
    prev_page_url?: string
  }
}

/**
 * Response macro registry
 */
class ResponseMacroRegistry {
  private macros: Map<string, ResponseMacro> = new Map()

  /**
   * Register a response macro
   */
  register(name: string, handler: (...args: any[]) => Response): void {
    this.macros.set(name, { name, handler })
  }

  /**
   * Get a registered macro
   */
  get(name: string): ResponseMacro | undefined {
    return this.macros.get(name)
  }

  /**
   * Check if macro exists
   */
  has(name: string): boolean {
    return this.macros.has(name)
  }

  /**
   * Get all registered macros
   */
  all(): ResponseMacro[] {
    return Array.from(this.macros.values())
  }

  /**
   * Remove a macro
   */
  remove(name: string): boolean {
    return this.macros.delete(name)
  }

  /**
   * Clear all macros
   */
  clear(): void {
    this.macros.clear()
  }
}

/**
 * Global response macro registry
 */
export const responseMacroRegistry: ResponseMacroRegistry = new ResponseMacroRegistry()

/**
 * Response class with macro support
 */
export class ResponseWithMacros extends Response {
  /**
   * Register a response macro
   */
  static macro(name: string, handler: (...args: any[]) => Response): void {
    if (RESERVED_MACRO_NAMES.has(name)) {
      throw new Error(`Invalid response macro name: "${name}"`)
    }
    if (!originalResponseDescriptors.has(name)) {
      originalResponseDescriptors.set(name, Object.getOwnPropertyDescriptor(Response, name))
    }
    responseMacroRegistry.register(name, handler)

    // Add method to Response constructor
    Reflect.set(Response, name, handler)
  }

  /**
   * Remove a response macro and restore any original native `Response` property
   */
  static removeMacro(name: string): boolean {
    const removed = responseMacroRegistry.remove(name)
    if (originalResponseDescriptors.has(name)) {
      const original = originalResponseDescriptors.get(name)
      originalResponseDescriptors.delete(name)
      if (original) {
        Object.defineProperty(Response, name, original)
      }
      else {
        delete (Response as any)[name]
      }
    }
    return removed
  }

  /**
   * Restore all native `Response` static descriptors modified by `ResponseWithMacros.macro()`
   */
  static restoreNative(): void {
    for (const [name, original] of originalResponseDescriptors) {
      if (original) {
        Object.defineProperty(Response, name, original)
      }
      else {
        delete (Response as any)[name]
      }
    }
    originalResponseDescriptors.clear()
  }

  /**
   * Call a registered macro
   */
  static callMacro(name: string, ...args: any[]): Response {
    const macro = responseMacroRegistry.get(name)
    if (!macro) {
      throw new Error(`Response macro "${name}" not found`)
    }
    return macro.handler(...args)
  }

  /**
   * Check if macro exists
   */
  static hasMacro(name: string): boolean {
    return responseMacroRegistry.has(name)
  }
}

/**
 * Reconcile the second argument of `Response.<method>(body, statusOrInit, headers?)`.
 * Accepts either a positional status number (legacy bun-router shape) or a
 * `ResponseInit` object (native WHATWG shape `{ status?, headers?, statusText? }`).
 * When a `ResponseInit` provides `headers`, those replace the positional `headers`
 * arg entirely — matching the principle that the more-explicit form wins.
 *
 * Headers normalize to a plain string map so downstream spread works uniformly.
 */
function resolveResponseInit(
  statusOrInit: number | ResponseInit,
  headers: Record<string, string>,
  defaultContentType?: string,
): { status: number, statusText?: string, headers: Headers } {
  let status = 200
  let statusText: string | undefined
  let resolvedHeaders: Headers

  if (typeof statusOrInit === 'number') {
    status = statusOrInit
    resolvedHeaders = new Headers(headers)
  }
  else if (statusOrInit && typeof statusOrInit === 'object') {
    status = typeof statusOrInit.status === 'number' ? statusOrInit.status : 200
    statusText = statusOrInit.statusText
    resolvedHeaders = statusOrInit.headers ? new Headers(statusOrInit.headers as any) : new Headers(headers)
  }
  else {
    resolvedHeaders = new Headers(headers)
  }

  if (defaultContentType && !resolvedHeaders.has('content-type')) {
    resolvedHeaders.set('Content-Type', defaultContentType)
  }

  return { status, statusText, headers: resolvedHeaders }
}

function sizedTextResponse(
  body: string,
  status: number,
  headers: Headers,
  statusText?: string,
): Response {
  const isNullBodyStatus = status === 204 || status === 205 || status === 304
  if (!isNullBodyStatus && !headers.has('content-length')) {
    headers.set('Content-Length', String(Buffer.byteLength(body)))
  }
  return new Response(isNullBodyStatus ? null : body, statusText !== undefined ? { status, statusText, headers } : { status, headers })
}

/**
 * Built-in response macros
 */
export const BuiltInResponseMacros = {
  /**
   * Success response with data
   */
  success: (data?: any, message?: string, status = 200): Response => {
    const body: Record<string, unknown> = {}
    if (data !== undefined)
      body.data = data
    if (message !== undefined)
      body.message = message

    const serialized = JSON.stringify(body)
    return new Response(serialized, {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(serialized)),
      },
    })
  },

  /**
   * Error response with message and errors.
   * When invoked with 0 arguments, preserves native WHATWG `Response.error()`.
   */
  error: (message?: string, errors?: Record<string, string[]>, status = 400): Response => {
    if (message === undefined && errors === undefined && nativeResponseError) {
      return nativeResponseError()
    }
    const body: Record<string, unknown> = { error: message ?? 'Error' }
    if (errors !== undefined)
      body.errors = errors

    const serialized = JSON.stringify(body)
    return new Response(serialized, {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(serialized)),
      },
    })
  },

  /**
   * Validation error response
   */
  validationError: (errors: Record<string, string[]>, message = 'Validation failed'): Response => {
    return BuiltInResponseMacros.error(message, errors, 422)
  },

  /**
   * Not found response
   */
  notFound: (message = 'Resource not found'): Response => {
    return BuiltInResponseMacros.error(message, undefined, 404)
  },

  /**
   * Unauthorized response
   */
  unauthorized: (message = 'Unauthorized'): Response => {
    return BuiltInResponseMacros.error(message, undefined, 401)
  },

  /**
   * Forbidden response
   */
  forbidden: (message = 'Forbidden'): Response => {
    return BuiltInResponseMacros.error(message, undefined, 403)
  },

  /**
   * Internal server error response
   */
  serverError: (message = 'Internal server error'): Response => {
    return BuiltInResponseMacros.error(message, undefined, 500)
  },

  /**
   * Created response
   */
  created: (data?: any, message = 'Resource created successfully'): Response => {
    return BuiltInResponseMacros.success(data, message, 201)
  },

  /**
   * Updated response
   */
  updated: (data?: any, message = 'Resource updated successfully'): Response => {
    return BuiltInResponseMacros.success(data, message, 200)
  },

  /**
   * Deleted response
   */
  deleted: (message = 'Resource deleted successfully'): Response => {
    return BuiltInResponseMacros.success(null, message, 200)
  },

  /**
   * No content response
   */
  noContent: (): Response => {
    return new Response(null, { status: 204 })
  },

  /**
   * Accepted response
   */
  accepted: (data?: any, message = 'Request accepted'): Response => {
    return BuiltInResponseMacros.success(data, message, 202)
  },

  /**
   * Paginated response
   */
  paginated: <T>(
    data: T[],
    pagination: {
      current_page: number
      per_page: number
      total: number
      path: string
    },
    message?: string,
  ): Response => {
    const perPage = Math.max(1, Math.trunc(pagination.per_page) || 1)
    const total = Math.max(0, Math.trunc(pagination.total) || 0)
    const currentPage = Math.max(1, Math.trunc(pagination.current_page) || 1)
    const lastPage = Math.max(1, Math.ceil(total / perPage))
    const emptyRange = total === 0 || currentPage > lastPage
    const from = emptyRange ? 0 : (currentPage - 1) * perPage + 1
    const to = emptyRange ? 0 : Math.min(from + perPage - 1, total)

    const response: PaginatedResponse<T> = {
      data,
      message,
      meta: {
        current_page: currentPage,
        per_page: perPage,
        total,
        last_page: lastPage,
        from,
        to,
        path: pagination.path,
        first_page_url: buildPaginatedUrl(pagination.path, 1),
        last_page_url: buildPaginatedUrl(pagination.path, lastPage),
        next_page_url: currentPage < lastPage
          ? buildPaginatedUrl(pagination.path, currentPage + 1)
          : undefined,
        prev_page_url: currentPage > 1
          ? buildPaginatedUrl(pagination.path, currentPage - 1)
          : undefined,
      },
    }

    const serialized = JSON.stringify(response)
    return new Response(serialized, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(serialized)),
      },
    })
  },

  /**
   * JSON response with custom headers. Accepts BOTH the native
   * `Response.json(data, init?)` shape AND the legacy positional
   * `Response.json(data, status, headers)` shape.
   */
  json: (data: any, statusOrInit: number | ResponseInit = 200, headers: Record<string, string> = {}): Response => {
    const init = resolveResponseInit(statusOrInit, headers, 'application/json')
    return sizedTextResponse(JSON.stringify(data) ?? 'null', init.status, init.headers, init.statusText)
  },

  /**
   * HTML response. Dual-shape: native `(content, init?)` or positional
   * `(content, status, headers)`.
   */
  html: (content: string, statusOrInit: number | ResponseInit = 200, headers: Record<string, string> = {}): Response => {
    const init = resolveResponseInit(statusOrInit, headers, 'text/html')
    return sizedTextResponse(content, init.status, init.headers, init.statusText)
  },

  /**
   * Plain text response. Dual-shape: native `(content, init?)` or
   * positional `(content, status, headers)`.
   */
  text: (content: string, statusOrInit: number | ResponseInit = 200, headers: Record<string, string> = {}): Response => {
    const init = resolveResponseInit(statusOrInit, headers, 'text/plain')
    return sizedTextResponse(content, init.status, init.headers, init.statusText)
  },

  /**
   * XML response. Dual-shape: native `(content, init?)` or positional
   * `(content, status, headers)`.
   */
  xml: (content: string, statusOrInit: number | ResponseInit = 200, headers: Record<string, string> = {}): Response => {
    const init = resolveResponseInit(statusOrInit, headers, 'application/xml')
    return sizedTextResponse(content, init.status, init.headers, init.statusText)
  },

  /**
   * Redirect response
   */
  redirect: (url: string, status = 302): Response => {
    if (/[\r\n\0]/.test(url)) {
      throw new Error('Redirect Location header must not contain CR, LF, or NUL characters')
    }
    return new Response(null, {
      status,
      headers: {
        Location: url,
      },
    })
  },

  /**
   * Permanent redirect response
   */
  permanentRedirect: (url: string): Response => {
    return BuiltInResponseMacros.redirect(url, 301)
  },

  /**
   * Download response
   */
  download: (
    data: ArrayBuffer | Uint8Array | string,
    filename: string,
    contentType = 'application/octet-stream',
  ): Response => {
    const byteLength = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
    return new Response(data as any, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': buildContentDisposition(filename, 'attachment'),
        'Content-Length': String(byteLength),
      },
    })
  },

  /**
   * Stream response
   */
  stream: (
    stream: ReadableStream,
    contentType = 'application/octet-stream',
    headers: Record<string, string> = {},
  ): Response => {
    const outHeaders = new Headers(headers)
    if (!outHeaders.has('content-type')) {
      outHeaders.set('Content-Type', contentType)
    }
    return new Response(stream, {
      status: 200,
      headers: outHeaders,
    })
  },

  /**
   * Cache response with headers
   */
  cache: (
    data: any,
    maxAge = 3600,
    isPublic = true,
    etag?: string,
  ): Response => {
    const safeMaxAge = Number.isFinite(maxAge) ? Math.max(0, Math.trunc(maxAge)) : 0
    const cacheControl = isPublic ? `public, max-age=${safeMaxAge}` : `private, max-age=${safeMaxAge}`
    const serialized = JSON.stringify(data) ?? 'null'
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(serialized)),
      'Cache-Control': cacheControl,
    }

    if (etag) {
      headers.ETag = etag
    }

    return new Response(serialized, {
      status: 200,
      headers,
    })
  },

  /**
   * CORS response
   */
  cors: (
    data: any,
    origin = '*',
    methods = 'GET,POST,PUT,DELETE,OPTIONS',
    headers = 'Content-Type,Authorization',
  ): Response => {
    const serialized = JSON.stringify(data) ?? 'null'
    const responseHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(serialized)),
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': methods,
      'Access-Control-Allow-Headers': headers,
    }
    if (origin !== '*') {
      responseHeaders.Vary = 'Origin'
    }
    return new Response(serialized, {
      status: 200,
      headers: responseHeaders,
    })
  },

  /**
   * Server-Sent Events response
   */
  sse: (data: string, event?: string, id?: string): Response => {
    let sseData = ''

    if (id !== undefined)
      sseData += `id: ${String(id).replace(/[\r\n\0]/g, '')}\n`
    if (event !== undefined)
      sseData += `event: ${String(event).replace(/[\r\n\0]/g, '')}\n`
    for (const line of String(data).split(/\r\n|\r|\n/)) {
      sseData += `data: ${line}\n`
    }
    sseData += '\n'

    return new Response(sseData, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    })
  },

  /**
   * Health check response
   */
  health: (status: 'healthy' | 'unhealthy' | 'degraded' = 'healthy', checks: Record<string, any> = {}): Response => {
    const statusCode: number = status === 'healthy' ? 200 : status === 'degraded' ? 200 : 503

    const response: { status: string, timestamp: string, checks: Record<string, any>, uptime: number } = {
      status,
      timestamp: new Date().toISOString(),
      checks,
      uptime: process.uptime?.() || 0,
    }

    const serialized = JSON.stringify(response)
    return new Response(serialized, {
      status: statusCode,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(serialized)),
      },
    })
  },
}

/**
 * Register all built-in macros
 */
export function registerBuiltInResponseMacros(): void {
  Object.entries(BuiltInResponseMacros).forEach(([name, handler]) => {
    ResponseWithMacros.macro(name, handler)
  })
}

/**
 * Response macro factory functions
 */
export const ResponseMacroFactory = {
  /**
   * Create API response macro
   */
  api: (defaultMeta?: Record<string, any>) => {
    return (data?: any, message?: string, status = 200): Response => {
      const body: Record<string, unknown> = {}
      if (data !== undefined)
        body.data = data
      if (message !== undefined)
        body.message = message
      if (defaultMeta !== undefined)
        body.meta = defaultMeta

      const serialized = JSON.stringify(body)
      return new Response(serialized, {
        status,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(serialized)),
        },
      })
    }
  },

  /**
   * Create versioned API response macro
   */
  versionedApi: (version: string) => {
    return (data?: any, message?: string, status = 200): Response => {
      const body: Record<string, unknown> = { meta: { version } }
      if (data !== undefined)
        body.data = data
      if (message !== undefined)
        body.message = message

      const serialized = JSON.stringify(body)
      return new Response(serialized, {
        status,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(serialized)),
          'X-API-Version': version,
        },
      })
    }
  },

  /**
   * Create custom error response macro
   */
  customError: (defaultStatus: number = 400, defaultMessage: string = 'An error occurred'): (message?: string, errors?: Record<string, string[]>, status?: number) => Response => {
    return (message: string = defaultMessage, errors?: Record<string, string[]>, status: number = defaultStatus): Response => {
      const body: Record<string, unknown> = { error: message }
      if (errors !== undefined)
        body.errors = errors

      const serialized = JSON.stringify(body)
      return new Response(serialized, {
        status,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(serialized)),
        },
      })
    }
  },
}

/**
 * Response helper utilities
 */
export const ResponseHelpers = {
  /**
   * Check if response is successful
   */
  isSuccess: (response: Response): boolean => {
    return response.status >= 200 && response.status < 300
  },

  /**
   * Check if response is error
   */
  isError: (response: Response): boolean => {
    return response.status >= 400
  },

  /**
   * Get response body as JSON
   */
  getJson: async (response: Response): Promise<any> => {
    try {
      return await response.json()
    }
    catch {
      return null
    }
  },

  /**
   * Get response body as text
   */
  getText: async (response: Response): Promise<string> => {
    try {
      return await response.text()
    }
    catch {
      return ''
    }
  },

  /**
   * Clone response with new headers
   */
  withHeaders: (response: Response, headers: Record<string, string>): Response => {
    const newHeaders = new Headers(response.headers)
    Object.entries(headers).forEach(([key, value]) => {
      newHeaders.set(key, value)
    })

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    })
  },

  /**
   * Clone response with new status
   */
  withStatus: (response: Response, status: number, statusText?: string): Response => {
    return new Response(response.body, statusText !== undefined
      ? { status, statusText, headers: response.headers }
      : { status, headers: response.headers })
  },
}

// Built-in macros are registered in `responseMacroRegistry` without monkey-patching
// global `Response` at import time; callers opting into global `Response.*` macros
// can invoke `registerBuiltInResponseMacros()` explicitly.
for (const [name, handler] of Object.entries(BuiltInResponseMacros)) {
  responseMacroRegistry.register(name, handler)
}
