/**
 * Request/Response Enhancements - Request Macros
 *
 * Laravel-style request macros for enhanced request functionality
 */

import { Buffer } from 'node:buffer'
import type { EnhancedRequest } from '../types'
import type { ClientAddressOptions } from './client-address'
import { clientAddress, clientAddressChain, isTrustedProxyPeer } from './client-address'
import { parseBearerToken } from './bearer'
import { readBoundedText } from './bounded-body'

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Linear-time glob matcher supporting `*` (any sequence) and `?` (single char).
 * Zero regex compilation and immune to catastrophic backtracking (ReDoS).
 */
export function matchGlob(pattern: string, input: string): boolean {
  let p = 0
  let s = 0
  let starIdx = -1
  let matchIdx = 0

  while (s < input.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === input[s])) {
      p++
      s++
    }
    else if (p < pattern.length && pattern[p] === '*') {
      starIdx = p
      matchIdx = s
      p++
    }
    else if (starIdx !== -1) {
      p = starIdx + 1
      matchIdx++
      s = matchIdx
    }
    else {
      return false
    }
  }

  while (p < pattern.length && pattern[p] === '*') {
    p++
  }

  return p === pattern.length
}

function acceptAllowsMediaType(acceptHeader: string, exactTypes: string[], subTypeToken: string): boolean {
  if (!acceptHeader)
    return false
  for (const part of acceptHeader.split(',')) {
    const segments = part.split(';').map(s => s.trim())
    const media = (segments[0] ?? '').toLowerCase()
    if (!media)
      continue
    const matches = exactTypes.includes(media) || media.endsWith(`+${subTypeToken}`) || media.endsWith(`/${subTypeToken}`)
    if (!matches)
      continue
    let q = 1
    for (let i = 1; i < segments.length; i++) {
      const m = /^q\s*=\s*(.+)$/i.exec(segments[i]!)
      if (m) {
        const parsed = Number(m[1])
        q = Number.isFinite(parsed) ? parsed : 0
        break
      }
    }
    if (q > 0)
      return true
  }
  return false
}

export interface RequestMacro {
  name: string
  handler: (this: EnhancedRequest, ...args: any[]) => any
  /**
   * Accessor macros are installed as getters on the macro prototype —
   * `req.<name>` invokes the handler instead of returning a function.
   * Assignment shadows the accessor with an own property.
   */
  accessor?: boolean
}

// Hoisted hot-path helpers — compiled once instead of per call
const MOBILE_REGEX = /Mobile|Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i
const BOT_REGEX = /bot|crawler|spider|crawling/i

/** Parsed-state cache slots attached to a request on first use. */
interface RequestParseCache {
  _parsedURL?: URL
  _parsedCookies?: Record<string, string>
  _parsedQuery?: Record<string, string | string[]>
}

export function getParsedURL(req: EnhancedRequest): URL {
  const cache = req as EnhancedRequest & RequestParseCache
  if (!cache._parsedURL) {
    cache._parsedURL = new URL(req.url)
  }
  return cache._parsedURL
}

function extractFastPathname(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf('://')
  const authorityStart = schemeEnd === -1 ? 0 : schemeEnd + 3
  let pathStart = -1
  let end = rawUrl.length

  if (schemeEnd === -1) {
    pathStart = 0
  }
  else {
    for (let i = authorityStart; i < rawUrl.length; i++) {
      const ch = rawUrl.charCodeAt(i)
      if (ch === 47) { // '/'
        pathStart = i
        break
      }
      if (ch === 63 || ch === 35) { // '?' or '#' before any '/'
        return '/'
      }
    }
    if (pathStart === -1)
      return '/'
  }

  const qIdx = rawUrl.indexOf('?', pathStart)
  const hIdx = rawUrl.indexOf('#', pathStart)
  if (qIdx !== -1 && qIdx < end)
    end = qIdx
  if (hIdx !== -1 && hIdx < end)
    end = hIdx
  return rawUrl.slice(pathStart, end) || '/'
}

export function getParsedCookies(req: EnhancedRequest): Record<string, string> {
  const cache = req as EnhancedRequest & RequestParseCache
  if (!cache._parsedCookies) {
    const cookies = Object.create(null) as Record<string, string>
    const cookieHeader = req.headers.get('cookie')
    if (cookieHeader) {
      for (const cookie of cookieHeader.split(';')) {
        const eqIndex = cookie.indexOf('=')
        if (eqIndex === -1)
          continue
        const key = cookie.slice(0, eqIndex).trim()
        if (!key || UNSAFE_KEYS.has(key))
          continue
        const value = cookie.slice(eqIndex + 1).trim()
        if (value.includes('%')) {
          try {
            cookies[key] = decodeURIComponent(value)
          }
          catch {
            cookies[key] = value
          }
        }
        else {
          cookies[key] = value
        }
      }
    }
    cache._parsedCookies = cookies
  }
  return cache._parsedCookies
}

/**
 * Request macro registry
 */
class RequestMacroRegistry {
  private macros: Map<string, RequestMacro> = new Map()
  // Bumped on every mutation so cached macro prototypes can be rebuilt
  private epoch = 0

  /**
   * Register a request macro
   */
  register(name: string, handler: (this: EnhancedRequest, ...args: any[]) => any, accessor = false): void {
    this.macros.set(name, { name, handler, accessor })
    this.epoch++
  }

  /**
   * Get a registered macro
   */
  get(name: string): RequestMacro | undefined {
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
  all(): RequestMacro[] {
    return Array.from(this.macros.values())
  }

  /**
   * Remove a macro
   */
  remove(name: string): boolean {
    const removed = this.macros.delete(name)
    if (removed)
      this.epoch++
    return removed
  }

  /**
   * Clear all macros
   */
  clear(): void {
    this.macros.clear()
    this.epoch++
  }

  /**
   * Monotonic registry version (see `RequestWithMacros.applyMacros`)
   */
  getEpoch(): number {
    return this.epoch
  }
}

/**
 * Global request macro registry
 */
export const requestMacroRegistry: RequestMacroRegistry = new RequestMacroRegistry()

// Marker symbols for prototype-based macro attachment
const MACRO_PROTO = Symbol('bunRouterMacroProto')
const MACRO_BASE = Symbol('bunRouterMacroBase')

// Cache of generated macro prototypes, keyed by the request's original
// prototype. Rebuilt whenever the registry epoch moves.
// Single-slot scalar cache for Request.prototype avoids a WeakMap lookup on 99.9% of requests.
const DEFAULT_REQUEST_PROTO: object = Request.prototype
let defaultMacroProto: Record<PropertyKey, unknown> | undefined
let macroProtoCache = new WeakMap<object, Record<PropertyKey, unknown>>()
let macroProtoEpoch = -1

/**
 * Request class with macro support
 */
export class RequestWithMacros {
  /**
   * Register a request macro
   */
  static macro(name: string, handler: (this: EnhancedRequest, ...args: any[]) => any): void {
    requestMacroRegistry.register(name, handler)
  }

  /**
   * Register an accessor macro: `req.<name>` evaluates the getter
   * (instead of exposing a callable). Assignment to the property
   * shadows the accessor with an own value, so consumers that set
   * `req.<name> = ...` keep working.
   */
  static macroAccessor(name: string, getter: (this: EnhancedRequest) => any): void {
    requestMacroRegistry.register(name, getter, true)
  }

  /**
   * Apply macros to a request object.
   */
  static applyMacros(request: EnhancedRequest): EnhancedRequest {
    const epoch = requestMacroRegistry.getEpoch()
    if (epoch !== macroProtoEpoch) {
      macroProtoCache = new WeakMap()
      defaultMacroProto = undefined
      macroProtoEpoch = epoch
    }

    let base = (Object.getPrototypeOf(request) ?? Object.prototype) as Record<PropertyKey, unknown>

    // Hot-path single-slot fast path for standard Request instances
    if (base === DEFAULT_REQUEST_PROTO && defaultMacroProto !== undefined) {
      Object.setPrototypeOf(request, defaultMacroProto)
      return request
    }
    if (base === defaultMacroProto && defaultMacroProto !== undefined) {
      return request
    }

    if (Object.hasOwn(base, MACRO_PROTO)) {
      // Request was already enhanced directly with a macro prototype. Current generation: nothing to do.
      if (macroProtoCache.get(base[MACRO_BASE] as object) === base) {
        return request
      }
      // Stale generation: rebuild on top of the original prototype
      base = base[MACRO_BASE] as Record<PropertyKey, unknown>
    }

    let proto = macroProtoCache.get(base)
    if (!proto) {
      proto = Object.create(base) as Record<PropertyKey, unknown>
      for (const macro of requestMacroRegistry.all()) {
        if (macro.accessor) {
          Object.defineProperty(proto, macro.name, {
            get: macro.handler,
            // Assignment shadows the accessor with an own property
            set(value: unknown) {
              Object.defineProperty(this, macro.name, {
                value,
                writable: true,
                configurable: true,
                enumerable: true,
              })
            },
            configurable: true,
          })
        }
        else {
          proto[macro.name] = macro.handler
        }
      }
      Object.defineProperty(proto, MACRO_PROTO, { value: true })
      Object.defineProperty(proto, MACRO_BASE, { value: base })
      macroProtoCache.set(base, proto)
      if (base === DEFAULT_REQUEST_PROTO) {
        defaultMacroProto = proto
      }
    }

    Object.setPrototypeOf(request, proto)
    return request
  }

  /**
   * Check if macro exists
   */
  static hasMacro(name: string): boolean {
    return requestMacroRegistry.has(name)
  }
}

/**
 * Built-in request macros
 */
export const BuiltInRequestMacros = {
  /**
   * Check if request wants JSON response
   */
  wantsJson(this: EnhancedRequest): boolean {
    const accept = this.headers.get('accept') || ''
    return acceptAllowsMediaType(accept, ['application/json', 'text/json'], 'json')
  },

  /**
   * Check if request wants HTML response
   */
  wantsHtml(this: EnhancedRequest): boolean {
    const accept = this.headers.get('accept') || ''
    return acceptAllowsMediaType(accept, ['text/html', 'application/xhtml+xml'], 'html')
  },

  /**
   * Check if request wants XML response
   */
  wantsXml(this: EnhancedRequest): boolean {
    const accept = this.headers.get('accept') || ''
    return acceptAllowsMediaType(accept, ['application/xml', 'text/xml'], 'xml')
  },

  /**
   * Check if request expects JSON response
   */
  expectsJson(this: EnhancedRequest): boolean {
    return this.wantsJson() || this.isAjax() || this.isPjax()
  },

  /**
   * Check if request is AJAX
   */
  isAjax(this: EnhancedRequest): boolean {
    return this.headers.get('x-requested-with') === 'XMLHttpRequest'
  },

  /**
   * Check if request is PJAX
   */
  isPjax(this: EnhancedRequest): boolean {
    return this.headers.get('x-pjax') === 'true'
  },

  /**
   * Check if request is from mobile device
   */
  isMobile(this: EnhancedRequest): boolean {
    return MOBILE_REGEX.test(this.headers.get('user-agent') || '')
  },

  /**
   * Check if request is from bot/crawler
   */
  isBot(this: EnhancedRequest): boolean {
    return BOT_REGEX.test(this.headers.get('user-agent') || '')
  },

  /**
   * Check if request is secure (HTTPS).
   * Only trusts `X-Forwarded-Proto` / `X-Forwarded-Ssl` when the socket peer
   * is a trusted proxy (prevents client header spoofing).
   */
  isSecure(this: EnhancedRequest): boolean {
    if (this.url.startsWith('https://'))
      return true
    if (!isTrustedProxyPeer(this))
      return false
    const proto = this.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    return proto === 'https' || this.headers.get('x-forwarded-ssl')?.toLowerCase() === 'on'
  },

  /**
   * The client's address, as far as it can be trusted - see `clientAddress()`.
   *
   * Forwarding headers count only when the socket peer is a trusted proxy
   * (loopback and private networks by default), walked from the right, and
   * `CF-Connecting-IP` only when the hop that delivered the request is
   * Cloudflare. This used to return the first `X-Forwarded-For` entry, which
   * is whatever the client wrote: anything keyed on it - an allow-list, a
   * block-list, a rate limit - could be talked past with one header.
   */
  ip(this: EnhancedRequest, options?: ClientAddressOptions): string {
    return clientAddress(this, options) ?? 'unknown'
  },

  /**
   * The client's address followed by each trusted proxy that relayed the
   * request (see `clientAddressChain()`). Hops a client wrote to the left of
   * its own address are not included.
   */
  ips(this: EnhancedRequest, options?: ClientAddressOptions): string[] {
    const chain = clientAddressChain(this, options)
    return chain.length > 0 ? chain : ['unknown']
  },

  /**
   * Get user agent
   */
  userAgent(this: EnhancedRequest): string {
    return this.headers.get('user-agent') || ''
  },

  /**
   * Get referer URL
   */
  referer(this: EnhancedRequest): string | null {
    return this.headers.get('referer') || this.headers.get('referrer') || null
  },

  /**
   * Get authorization header
   */
  bearerToken(this: EnhancedRequest): string | null {
    return parseBearerToken(this.headers.get('authorization'))
  },

  /**
   * Get the raw, unparsed request body as a string.
   *
   * The body stream can only be consumed once, so this caches the result on
   * `_rawBody`. Signature-verifying callbacks (Stripe/GitHub/Slack webhooks)
   * need the exact bytes the client sent, before any JSON parsing — a parsed
   * `jsonBody` re-serialized is NOT byte-identical and will fail HMAC checks.
   * A framework body parser that has already read the body may populate
   * `_rawBody` up front so this returns without re-reading.
   */
  async rawBody(this: EnhancedRequest, maxBytes: number = 10 * 1024 * 1024): Promise<string> {
    if (typeof this._rawBody === 'string')
      return this._rawBody
    const text = await readBoundedText(this, maxBytes, true)
    this._rawBody = text
    return text
  },

  /**
   * Get basic auth credentials
   */
  basicAuth(this: EnhancedRequest): { username: string, password: string } | null {
    const auth = this.headers.get('authorization')
    const match = auth ? /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(auth.trim()) : null
    if (match) {
      try {
        const decoded = Buffer.from(match[1]!, 'base64').toString('utf8')
        const colonIdx = decoded.indexOf(':')
        if (colonIdx === -1)
          return null
        return {
          username: decoded.slice(0, colonIdx),
          password: decoded.slice(colonIdx + 1),
        }
      }
      catch {
        return null
      }
    }
    return null
  },

  /**
   * Check if request has specific header (Headers.has is already case-insensitive)
   */
  hasHeader(this: EnhancedRequest, name: string): boolean {
    return this.headers.has(name)
  },

  /**
   * Get header value with default (Headers.get is already case-insensitive)
   */
  header(this: EnhancedRequest, name: string, defaultValue?: string): string | null {
    const val = this.headers.get(name)
    return val !== null ? val : (defaultValue ?? null)
  },

  /**
   * Get all headers as object
   */
  allHeaders(this: EnhancedRequest): Record<string, string> {
    const headers = Object.create(null) as Record<string, string>
    this.headers.forEach((value, key) => {
      if (!UNSAFE_KEYS.has(key))
        headers[key] = value
    })
    return headers
  },

  /**
   * Get input value from query, body, or params
   */
  input(this: EnhancedRequest, key: string, defaultValue?: any): any {
    if (UNSAFE_KEYS.has(key))
      return defaultValue

    // Precedence: validated > route params > formBody > jsonBody > query
    if (this.validated && Object.hasOwn(this.validated, key)) {
      return this.validated[key]
    }

    if (this.params && Object.hasOwn(this.params, key)) {
      return this.params[key]
    }

    if (this.formBody && typeof this.formBody === 'object' && Object.hasOwn(this.formBody, key)) {
      return (this.formBody as Record<string, unknown>)[key]
    }

    if (this.jsonBody && typeof this.jsonBody === 'object' && !Array.isArray(this.jsonBody) && Object.hasOwn(this.jsonBody, key)) {
      return (this.jsonBody as Record<string, unknown>)[key]
    }

    if (this.query && Object.hasOwn(this.query, key)) {
      return this.query[key]
    }

    return defaultValue
  },

  /**
   * Get all input data
   */
  all(this: EnhancedRequest): Record<string, unknown> {
    const result = Object.create(null) as Record<string, unknown>
    const copySafe = (src: unknown): void => {
      if (!src || typeof src !== 'object' || Array.isArray(src))
        return
      for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
        if (!UNSAFE_KEYS.has(k))
          result[k] = v
      }
    }
    copySafe(this.query)
    copySafe(this.jsonBody)
    copySafe(this.formBody)
    copySafe(this.params)
    copySafe(this.validated)
    return result
  },

  /**
   * Get only specified input keys
   */
  only(this: EnhancedRequest, keys: string[]): Record<string, any> {
    const all = this.all()
    const result = Object.create(null) as Record<string, any>

    for (const key of keys) {
      if (!UNSAFE_KEYS.has(key) && Object.hasOwn(all, key)) {
        result[key] = all[key]
      }
    }

    return result
  },

  /**
   * Get all input except specified keys
   */
  except(this: EnhancedRequest, keys: string[]): Record<string, any> {
    const all = this.all()
    const excluded = new Set(keys)
    const result = Object.create(null) as Record<string, any>

    for (const key of Object.keys(all)) {
      if (!excluded.has(key)) {
        result[key] = all[key]
      }
    }

    return result
  },

  /**
   * Check if input has specific key
   */
  has(this: EnhancedRequest, key: string): boolean {
    const value = BuiltInRequestMacros.input.call(this, key)
    return value !== undefined && value !== null && value !== ''
  },

  /**
   * Check if input has any of the specified keys
   */
  hasAny(this: EnhancedRequest, keys: string[]): boolean {
    return keys.some(key => BuiltInRequestMacros.has.call(this, key))
  },

  /**
   * Check if input is missing specific key
   */
  missing(this: EnhancedRequest, key: string): boolean {
    return !BuiltInRequestMacros.has.call(this, key)
  },

  /**
   * Check if input is filled (not empty)
   */
  filled(this: EnhancedRequest, key: string): boolean {
    const value = this.input(key)
    if (value === null || value === undefined)
      return false
    if (typeof value === 'string')
      return value.trim().length > 0
    if (Array.isArray(value))
      return value.length > 0
    if (typeof value === 'object')
      return Object.keys(value).length > 0
    return true
  },

  /**
   * Get query parameter
   */
  getQuery(this: EnhancedRequest, key?: string, defaultValue?: any): any {
    if (!key)
      return this.query || {}
    if (UNSAFE_KEYS.has(key))
      return defaultValue
    const val = this.query && Object.hasOwn(this.query, key) ? this.query[key] : undefined
    return val !== undefined ? val : defaultValue
  },

  /**
   * Get route parameter
   */
  param(this: EnhancedRequest, key: string, defaultValue?: any): any {
    if (UNSAFE_KEYS.has(key))
      return defaultValue
    const val = this.params && Object.hasOwn(this.params, key) ? this.params[key] : undefined
    return val !== undefined ? val : defaultValue
  },

  /**
   * Get cookie value
   */
  cookie(this: EnhancedRequest, name: string, defaultValue?: string): string | null {
    if (UNSAFE_KEYS.has(name))
      return defaultValue ?? null
    const parsed = getParsedCookies(this)
    const value = Object.hasOwn(parsed, name) ? parsed[name] : undefined
    return value !== undefined ? value : (defaultValue ?? null)
  },

  /**
   * Get all cookies
   */
  cookies(this: EnhancedRequest): Record<string, string> {
    return { ...getParsedCookies(this) }
  },

  /**
   * Get file from upload
   */
  file(this: EnhancedRequest, name: string): any {
    return this.files?.find(f => f.fieldName === name) ?? null
  },

  /**
   * Check if request has file upload
   */
  hasFile(this: EnhancedRequest, name: string): boolean {
    return !!this.files?.find(f => f.fieldName === name)
  },

  /**
   * Get request path without query string (avoids allocating `new URL()` on hot path)
   */
  path(this: EnhancedRequest): string {
    const cached = (this as EnhancedRequest & RequestParseCache)._parsedURL
    return cached ? cached.pathname : extractFastPathname(this.url)
  },

  /**
   * Get request URL
   */
  fullUrl(this: EnhancedRequest): string {
    return this.url
  },

  /**
   * Get request root URL
   */
  root(this: EnhancedRequest): string {
    const url = getParsedURL(this)
    return `${url.protocol}//${url.host}`
  },

  /**
   * Check if path matches pattern
   */
  is(this: EnhancedRequest, pattern: string): boolean {
    const cached = (this as EnhancedRequest & RequestParseCache)._parsedURL
    const path = cached ? cached.pathname : extractFastPathname(this.url)
    return matchGlob(pattern, path)
  },

  /**
   * Get route name (if available)
   */
  route(this: EnhancedRequest): string | null {
    return (this as any).routeName || null
  },

  /**
   * Get request fingerprint for caching (UTF-8 safe)
   */
  fingerprint(this: EnhancedRequest): string {
    const url = getParsedURL(this)
    const data = {
      method: this.method,
      path: url.pathname,
      query: url.search,
      ip: BuiltInRequestMacros.ip.call(this),
    }

    return Buffer.from(JSON.stringify(data), 'utf8').toString('base64url')
  },

  /**
   * Get cryptographic HMAC-SHA256 request signature for security
   */
  signature(this: EnhancedRequest, secret: string): string {
    const ip = BuiltInRequestMacros.ip.call(this)
    const canonical = `${this.method.length}:${this.method}|${this.url.length}:${this.url}|${ip.length}:${ip}`
    const hasher = new Bun.CryptoHasher('sha256', secret)
    hasher.update(canonical)
    return hasher.digest('hex')
  },

  /**
   * Merge additional data into request
   */
  merge(this: EnhancedRequest, data: Record<string, any>): void {
    if (!this.validated) {
      this.validated = Object.create(null)
    }
    for (const [k, v] of Object.entries(data)) {
      if (!UNSAFE_KEYS.has(k)) {
        this.validated![k] = v
      }
    }
  },

  /**
   * Replace request data
   */
  replace(this: EnhancedRequest, data: Record<string, any>): void {
    const clean = Object.create(null) as Record<string, any>
    for (const [k, v] of Object.entries(data)) {
      if (!UNSAFE_KEYS.has(k)) {
        clean[k] = v
      }
    }
    this.validated = clean
  },

  /**
   * Get request age in milliseconds
   */
  age(this: EnhancedRequest): number {
    const startTime = (this as any).startTime || Date.now()
    return Date.now() - startTime
  },

  /**
   * Whether the socket peer that delivered the request is one of
   * `trustedProxies` (addresses or CIDR ranges; loopback and private networks
   * by default). Reads the connection, not a header: it used to compare the
   * first `X-Forwarded-For` entry, so a client could claim to be the proxy.
   */
  isFromTrustedProxy(this: EnhancedRequest, trustedProxies?: string[]): boolean {
    return isTrustedProxyPeer(this, trustedProxies)
  },

  /**
   * Get request content length
   */
  contentLength(this: EnhancedRequest): number {
    const length = this.headers.get('content-length')?.trim()
    if (!length || !/^\d+$/.test(length))
      return 0
    const parsed = Number(length)
    return Number.isSafeInteger(parsed) ? parsed : 0
  },

  /**
   * Get request content type
   */
  contentType(this: EnhancedRequest): string | null {
    return this.headers.get('content-type')
  },

  /**
   * Check if request content type matches (case-insensitive against media essence, ignoring parameters)
   */
  isContentType(this: EnhancedRequest, type: string): boolean {
    const contentType = this.contentType()
    if (!contentType || !type)
      return false
    const essence = contentType.split(';')[0]!.trim().toLowerCase()
    const target = type.split(';')[0]!.trim().toLowerCase()
    if (!target)
      return false
    if (essence === target)
      return true
    if (!target.includes('/')) {
      return essence.endsWith(`/${target}`) || essence.endsWith(`+${target}`)
    }
    return false
  },
}

/**
 * Register all built-in macros
 */
export function registerBuiltInRequestMacros(): void {
  Object.entries(BuiltInRequestMacros).forEach(([name, handler]) => {
    RequestWithMacros.macro(name, handler)
  })
}

/**
 * Request macro factory functions
 */
export const RequestMacroFactory = {
  /**
   * Create input validation macro backed by the real Validator (lazy-loaded to keep runtime entry lean)
   */
  validateInput: (rules: Record<string, string>) => {
    let validatorPromise: Promise<{ validate: (data: Record<string, unknown>, rules: Record<string, string>) => Promise<Record<string, unknown>> }> | null = null
    return async function (this: EnhancedRequest): Promise<boolean> {
      if (!validatorPromise) {
        validatorPromise = import('../validation/validator').then(({ Validator }) => new Validator())
      }
      const validator = await validatorPromise
      const data = typeof this.all === 'function' ? this.all() : {}
      const errors = await validator.validate(data as Record<string, unknown>, rules)
      return Object.keys(errors).length === 0
    }
  },

  /**
   * Create custom header checker macro
   */
  hasCustomHeader: (headerName: string) => {
    return function (this: EnhancedRequest): boolean {
      return this.hasHeader(headerName)
    }
  },

  /**
   * Create role checker macro
   */
  hasRole: (role: string) => {
    return function (this: EnhancedRequest): boolean {
      const user = (this as any).user
      return user?.roles?.includes(role) || false
    }
  },

  /**
   * Create permission checker macro
   */
  can: (permission: string) => {
    return function (this: EnhancedRequest): boolean {
      const user = (this as any).user
      return user?.permissions?.includes(permission) || false
    }
  },
}

/**
 * Request helper utilities
 */
export const RequestHelpers = {
  /**
   * Apply macros to request
   */
  withMacros: (request: EnhancedRequest): EnhancedRequest => {
    return RequestWithMacros.applyMacros(request)
  },

  /**
   * Create request from URL and options
   */
  create: (url: string, options: RequestInit = {}): EnhancedRequest => {
    const request = new Request(url, options) as EnhancedRequest
    return RequestWithMacros.applyMacros(request)
  },

  /**
   * Parse query string to object
   */
  parseQuery: (queryString: string): Record<string, string> => {
    const params = new URLSearchParams(queryString)
    const result = Object.create(null) as Record<string, string>

    params.forEach((value, key) => {
      if (!UNSAFE_KEYS.has(key))
        result[key] = value
    })

    return result
  },

  /**
   * Parse cookies from header
   */
  parseCookies: (cookieHeader: string): Record<string, string> => {
    const cookies = Object.create(null) as Record<string, string>

    for (const cookie of cookieHeader.split(';')) {
      const eqIdx = cookie.indexOf('=')
      if (eqIdx === -1)
        continue
      const key = cookie.slice(0, eqIdx).trim()
      if (!key || UNSAFE_KEYS.has(key))
        continue
      const rawValue = cookie.slice(eqIdx + 1).trim()
      if (rawValue.includes('%')) {
        try {
          cookies[key] = decodeURIComponent(rawValue)
        }
        catch {
          cookies[key] = rawValue
        }
      }
      else {
        cookies[key] = rawValue
      }
    }

    return cookies
  },
}

// Auto-register built-in macros
registerBuiltInRequestMacros()

/**
 * `request.query`, built once per request.
 */
export function getParsedQuery(req: EnhancedRequest): Record<string, string | string[]> {
  const cache = req as EnhancedRequest & RequestParseCache
  if (!cache._parsedQuery) {
    const query = Object.create(null) as Record<string, string | string[]>
    // Reuse a URL another helper already exposed, including searchParams edits.
    // Otherwise a query-free request needs only its own empty query cache.
    if (cache._parsedURL || req.url.includes('?')) {
      for (const [key, value] of getParsedURL(req).searchParams) {
        if (UNSAFE_KEYS.has(key))
          continue
        const existing = query[key]
        if (existing === undefined)
          query[key] = value
        else if (Array.isArray(existing))
          existing.push(value)
        else
          query[key] = [existing, value]
      }
    }
    cache._parsedQuery = query
  }
  return cache._parsedQuery
}
