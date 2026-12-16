/**
 * Named-route URL generation and HMAC-SHA256 signed URLs
 *
 * A module-level registry of `name → path` populated by both `Router` and
 * `FluentRouter` whenever a route is given a name. `url(name, params)`
 * resolves a registered name into a URL with path parameters substituted
 * and unmatched params appended as a query string.
 */

import type { ExtractRouteParams } from './types'
import type { KnownRouteName, PathForRouteName } from './types/registry'
import process from 'node:process'

const namedRouteRegistry: Map<string, string> = new Map()

/**
 * Register a named-route path. Called by Router/FluentRouter when a route
 * gets a `.name()`.
 */
export function registerNamedRoute(name: string, path: string): void {
  namedRouteRegistry.set(name, path)
}

/**
 * Look up a registered named-route path without parameter substitution.
 * Mostly useful for tests and tooling.
 */
export function getNamedRoutePath(name: string): string | undefined {
  return namedRouteRegistry.get(name)
}

/**
 * Returns a snapshot of every registered named-route. The map itself is not
 * exposed so callers can't mutate the registry.
 */
export function getNamedRoutes(): ReadonlyMap<string, string> {
  return new Map(namedRouteRegistry)
}

/**
 * Clear the registry. Provided for tests; production code should not need it.
 */
export function clearNamedRoutes(): void {
  namedRouteRegistry.clear()
}

/**
 * The params a named route needs, plus anything else you want in the query.
 */
export type UrlParams<TName extends string>
  = ParamValues<ExtractRouteParams<PathForRouteName<TName>>> & Record<string, string | number | boolean | undefined>

/**
 * Path params are strings on the wire, but `url()` stringifies whatever it is
 * given - so `url('users.show', { id: 42 })` is correct and should type as
 * correct. Homomorphic, so an optional `{slug?}` stays optional.
 */
type ParamValues<TParams> = { [K in keyof TParams]: string | number | boolean }

/** The keys of `T` that are not optional. */
type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T]

/**
 * `url()` takes no second argument when the route needs no parameters.
 */
export type RequiresParams<TName extends string>
  = [RequiredKeys<ExtractRouteParams<PathForRouteName<TName>>>] extends [never] ? false : true

export interface UrlOptions {
  /**
   * Return a fully-qualified URL using `process.env.APP_URL` (falling back to
   * `http://localhost`) instead of a path. Defaults to `false`.
   */
  absolute?: boolean
  /**
   * Override the base used for `absolute: true`. Wins over `APP_URL`.
   */
  base?: string
}

export interface SignedUrlOptions extends UrlOptions {
  /** HMAC secret used to sign the URL. */
  secret: string
  /** Optional expiration time (`Date` or Unix timestamp in seconds). */
  expiresAt?: Date | number
  /** Query parameter name for the signature (default: `'signature'`). */
  signatureParam?: string
  /** Query parameter name for the expiry timestamp (default: `'expires'`). */
  expiresParam?: string
}

export interface VerifySignatureOptions {
  /** Query parameter name for the signature (default: `'signature'`). */
  signatureParam?: string
  /** Query parameter name for the expiry timestamp (default: `'expires'`). */
  expiresParam?: string
  /**
   * Verify only the path + query string (ignoring protocol/host).
   * Defaults to `true` when given a path-only string starting with `/`,
   * and `false` when given a full URL or `Request`.
   */
  relative?: boolean
  /** Additional query parameters to ignore during signature verification. */
  ignoreQuery?: readonly string[]
  /** Override current time in milliseconds (primarily for tests). */
  now?: number
}

function encodeWildcard(value: string): string {
  return value.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

/**
 * Generate a URL for a named route.
 *
 * Supports `{param}`, `{param?}`, `{param:pattern}`, `{param}*`, `:param`, `:param?`, and `*`.
 */
// eslint-disable-next-line pickier/no-unused-vars -- overload parameters describe the public call signature
export function url<TName extends KnownRouteName>(
  name: TName,
  ...rest: RequiresParams<TName> extends true
    ? [params: UrlParams<TName>, options?: UrlOptions]
    : [params?: UrlParams<TName>, options?: UrlOptions]
): string
export function url(
  name: string,
  params: Record<string, string | number | boolean | undefined> = {},
  options: UrlOptions = {},
): string {
  const path = namedRouteRegistry.get(name)
  if (!path) {
    const known = [...namedRouteRegistry.keys()].sort().join(', ') || '(none registered)'
    throw new Error(`Named route '${name}' is not defined. Known routes: ${known}`)
  }

  const consumed = new Set<string>()
  let resolved = path

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined)
      continue

    const strValue = String(value)

    // Unnamed wildcard `*` (matches both `{ '*': ... }` and `{ wildcard: ... }`)
    if (key === '*' || key === 'wildcard') {
      if (/(?<!\})\*/.test(resolved)) {
        const encodedWildcard = encodeWildcard(strValue)
        resolved = resolved.replace(/(?<!\})\*/g, () => encodedWildcard)
        consumed.add(key)
        if (key === '*')
          continue
      }
    }

    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const encoded = encodeURIComponent(strValue)

    // Support {key}*, {key}, {key?}, {key:pattern}, {key:pattern?}, :key, :key?
    const wildcardRe = new RegExp(`\\{${escapedKey}\\}\\*`, 'g')
    const placeholderRe = new RegExp(`\\{${escapedKey}(?::[^}]*)?\\??\\}`, 'g')
    const colonRe = new RegExp(`:${escapedKey}\\??(?![A-Za-z0-9_])`, 'g')

    if (wildcardRe.test(resolved)) {
      const encodedWildcard = encodeWildcard(strValue)
      resolved = resolved.replace(wildcardRe, () => encodedWildcard)
      consumed.add(key)
    }
    if (placeholderRe.test(resolved)) {
      resolved = resolved.replace(placeholderRe, () => encoded)
      consumed.add(key)
    }
    if (colonRe.test(resolved)) {
      resolved = resolved.replace(colonRe, () => encoded)
      consumed.add(key)
    }
  }

  // Strip any unfilled optional placeholders (`{slug?}` or `:slug?`) and tidy slashes
  if (resolved.includes('?')) {
    resolved = resolved
      .replace(/\/?\{[^}]+\?\}/g, '')
      .replace(/\/?:[A-Za-z_][A-Za-z0-9_]*\?(?![A-Za-z0-9_])/g, '')
      .replace(/\/{2,}/g, '/')
    if (resolved === '')
      resolved = '/'
    if (resolved.length > 1 && resolved.endsWith('/'))
      resolved = resolved.slice(0, -1)
  }

  // Throw on unfilled required placeholders so the caller sees the bug.
  const missingBrace = resolved.match(/\{([^}?]+)\}(?:\*)?/g) ?? []
  const missingColon = resolved.match(/(?:^|\/):[A-Za-z_][A-Za-z0-9_]*/g)?.map(s => s.replace(/^\//, '')) ?? []
  const missingWildcard = resolved.includes('*') ? ['*'] : []
  const missing = [...missingBrace, ...missingColon, ...missingWildcard]
  if (missing.length > 0)
    throw new Error(`Missing required params for route '${name}': ${missing.join(', ')}`)

  // Append leftover defined params as query string.
  const leftover = Object.entries(params).filter(([k, v]) => !consumed.has(k) && v !== undefined)
  if (leftover.length > 0) {
    const qs = new URLSearchParams()
    for (const [k, v] of leftover) qs.set(k, String(v))
    resolved += `?${qs.toString()}`
  }

  if (options.absolute) {
    const base = (options.base ?? process.env.APP_URL ?? 'http://localhost').replace(/\/$/, '')
    const prefixed = /^https?:\/\//i.test(base) ? base : `https://${base}`
    return `${prefixed}${resolved.startsWith('/') ? resolved : `/${resolved}`}`
  }

  return resolved
}

function computeHmacSha256Hex(payload: string, secret: string): string {
  return new Bun.CryptoHasher('sha256', secret).update(payload).digest('hex')
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0)
    return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

function canonicalizeForSigning(
  parsed: URL,
  relative: boolean,
  signatureParam: string,
  ignoreQuery?: readonly string[],
): string {
  const ignored = new Set<string>([signatureParam, ...(ignoreQuery ?? [])])
  const entries: Array<[string, string]> = []
  parsed.searchParams.forEach((value, key) => {
    if (!ignored.has(key)) {
      entries.push([key, value])
    }
  })
  entries.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)))

  const qs = new URLSearchParams()
  for (const [k, v] of entries) {
    qs.append(k, v)
  }
  const queryString = qs.toString()
  const basePath = relative ? parsed.pathname : `${parsed.origin}${parsed.pathname}`
  return queryString ? `${basePath}?${queryString}` : basePath
}

/**
 * Generate an HMAC-SHA256 signed URL for a named route.
 *
 * @example
 * ```ts
 * const link = signedUrl('invoices.download', { id: 42 }, {
 *   secret: process.env.APP_KEY!,
 *   absolute: true,
 *   base: 'https://app.example.com',
 * })
 * ```
 */
export function signedUrl<TName extends KnownRouteName>(
  name: TName,
  params: UrlParams<TName>,
  options: SignedUrlOptions,
): string
export function signedUrl(
  name: KnownRouteName,
  params: Record<string, string | number | boolean | undefined> = {},
  options: SignedUrlOptions,
): string {
  if (!options?.secret) {
    throw new Error('signedUrl requires a non-empty `secret` option')
  }

  const signatureParam = options.signatureParam ?? 'signature'
  const expiresParam = options.expiresParam ?? 'expires'

  if (signatureParam in params && params[signatureParam] !== undefined) {
    throw new Error(`Route params cannot include reserved signature parameter '${signatureParam}'`)
  }
  if (options.expiresAt !== undefined && expiresParam in params && params[expiresParam] !== undefined) {
    throw new Error(`Route params cannot include reserved expiration parameter '${expiresParam}'`)
  }

  const generated = url(name as KnownRouteName, params as any, {
    absolute: options.absolute,
    base: options.base,
  })
  const isRelative = !options.absolute
  const parsed = new URL(generated, 'http://signed.local')

  if (options.expiresAt !== undefined) {
    const expiresSec = options.expiresAt instanceof Date
      ? Math.floor(options.expiresAt.getTime() / 1000)
      : Math.floor(options.expiresAt)
    parsed.searchParams.set(expiresParam, String(expiresSec))
  }

  const canonical = canonicalizeForSigning(parsed, isRelative, signatureParam)
  const signature = computeHmacSha256Hex(canonical, options.secret)
  parsed.searchParams.set(signatureParam, signature)

  return isRelative
    ? `${parsed.pathname}${parsed.search}`
    : parsed.toString()
}

/**
 * Generate a time-limited HMAC-SHA256 signed URL for a named route.
 *
 * @param name Named route identifier
 * @param expiration Lifetime in seconds (e.g. `3600`) or an explicit `Date`
 * @param params Route and query parameters
 * @param options Signing and URL formatting options
 */
export function temporarySignedUrl<TName extends KnownRouteName>(
  name: TName,
  expiration: number | Date,
  params: UrlParams<TName>,
  options: Omit<SignedUrlOptions, 'expiresAt'>,
): string
export function temporarySignedUrl(
  name: KnownRouteName,
  expiration: number | Date,
  params: Record<string, string | number | boolean | undefined> = {},
  options: Omit<SignedUrlOptions, 'expiresAt'>,
): string {
  const expiresAt = expiration instanceof Date
    ? expiration
    : Math.floor(Date.now() / 1000) + Math.floor(expiration)
  return signedUrl(name, params, { ...options, expiresAt })
}

/**
 * Verify an HMAC-SHA256 signed URL (from a `Request`, `URL`, or string).
 * Checks constant-time signature equality and (when present) expiration.
 */
export function hasValidSignature(
  requestOrUrl: Request | URL | string,
  secret: string,
  options: VerifySignatureOptions = {},
): boolean {
  if (!secret)
    return false

  const signatureParam = options.signatureParam ?? 'signature'
  const expiresParam = options.expiresParam ?? 'expires'

  let rawUrl: string
  let inferredRelative = false

  if (typeof requestOrUrl === 'string') {
    rawUrl = requestOrUrl
    inferredRelative = rawUrl.startsWith('/')
  }
  else if (requestOrUrl instanceof URL) {
    rawUrl = requestOrUrl.toString()
  }
  else if (requestOrUrl && typeof requestOrUrl.url === 'string') {
    rawUrl = requestOrUrl.url
  }
  else {
    return false
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl, 'http://signed.local')
  }
  catch {
    return false
  }

  const providedSignature = parsed.searchParams.get(signatureParam)
  if (!providedSignature || !/^[0-9a-f]{64}$/i.test(providedSignature)) {
    return false
  }

  const expiresRaw = parsed.searchParams.get(expiresParam)
  if (expiresRaw !== null) {
    if (!/^\d+$/.test(expiresRaw))
      return false
    const expiresSec = Number(expiresRaw)
    const nowSec = Math.floor((options.now ?? Date.now()) / 1000)
    if (!Number.isFinite(expiresSec) || nowSec > expiresSec) {
      return false
    }
  }

  const relative = options.relative ?? inferredRelative
  const canonical = canonicalizeForSigning(parsed, relative, signatureParam, options.ignoreQuery)
  const expectedSignature = computeHmacSha256Hex(canonical, secret)
  return constantTimeEqualHex(providedSignature.toLowerCase(), expectedSignature.toLowerCase())
}
