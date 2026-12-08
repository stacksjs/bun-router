import type { EnhancedRequest, NextFunction, SecurityConfig } from '../types'
import { getCurrentConfig } from '../config'
import { getNodeCrypto } from '../crypto'

/** Token lifetime in milliseconds. */
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000 // 2 hours

export interface CsrfOptions {
  /**
   * When true, requests carrying an `Authorization: Bearer <token>` header bypass
   * CSRF verification. Disabled by default so cookie-auth routes cannot be
   * bypassed by injecting an arbitrary unverified Bearer header.
   */
  skipBearerAuth?: boolean
}

export default class Csrf {
  // Per-process ephemeral fallback secret (never a static hardcoded string)
  private static ephemeralSecret: string | null = null
  private options: CsrfOptions

  constructor(options: CsrfOptions = {}) {
    this.options = options
  }

  private static getSecret(configured?: string): string {
    if (configured && configured.length > 0) {
      return configured
    }
    if (!Csrf.ephemeralSecret) {
      Csrf.ephemeralSecret = getNodeCrypto().randomBytes(32).toString('hex')
    }
    return Csrf.ephemeralSecret
  }

  /**
   * Generate a stateless HMAC-signed CSRF token (`<nonce>.<timestamp>.<hmac>`)
   * optionally bound to the active session ID.
   */
  private generateSignedToken(secret: string, sessionId = ''): string {
    const { createHmac, randomBytes } = getNodeCrypto()
    const nonce = randomBytes(16).toString('hex')
    const ts = Date.now().toString(36)
    const payload = `${nonce}.${ts}`
    const macInput = sessionId ? `${sessionId}.${payload}` : payload
    const mac = createHmac('sha256', secret).update(macInput).digest('hex')
    return `${payload}.${mac}`
  }

  private static verifySignedToken(token: string, secret: string, sessionId = ''): boolean {
    const parts = token.split('.')
    if (parts.length !== 3) {
      return false
    }
    const [nonce, tsStr, mac] = parts
    if (!nonce || !tsStr || !mac) {
      return false
    }
    const issuedAt = Number.parseInt(tsStr, 36)
    if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > TOKEN_TTL_MS || issuedAt > Date.now() + 60_000) {
      return false
    }
    const macInput = sessionId ? `${sessionId}.${nonce}.${tsStr}` : `${nonce}.${tsStr}`
    const expectedMac = getNodeCrypto()
      .createHmac('sha256', secret)
      .update(macInput)
      .digest('hex')
    return Csrf.safeCompare(mac, expectedMac)
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    const csrfConfig: Partial<SecurityConfig['csrf']> = getCurrentConfig().server?.security?.csrf ?? {}
    if (csrfConfig.enabled === false) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    const secret = Csrf.getSecret(csrfConfig.secret)
    const cookieName = csrfConfig?.cookie?.name || 'csrf-token'
    const sessionId = typeof req.session?.id === 'string' ? req.session.id : ''

    const method = req.method.toUpperCase()
    const ignoredMethods = ['GET', 'HEAD', 'OPTIONS', ...(csrfConfig?.ignoreMethods || [])]

    if (ignoredMethods.includes(method)) {
      const existingCookies = this.parseCookies(req)
      const existingCookieToken = existingCookies[cookieName]
      const hasValidExisting = Boolean(existingCookieToken && Csrf.verifySignedToken(existingCookieToken, secret, sessionId))

      // Expose token BEFORE next() so handlers/views can embed it on the first GET
      const activeToken = hasValidExisting
        ? existingCookieToken!
        : this.generateSignedToken(secret, sessionId)
      req.csrfToken = activeToken

      const response = await next()
      if (!response) {
        return new Response('Not Found', { status: 404 })
      }

      if (hasValidExisting) {
        return response
      }

      const cookieOptions = [`${cookieName}=${activeToken}`, 'Path=/']

      if (csrfConfig?.cookie?.options?.httpOnly) {
        cookieOptions.push('HttpOnly')
      }

      if (csrfConfig?.cookie?.options?.secure) {
        cookieOptions.push('Secure')
      }

      const sameSite = csrfConfig?.cookie?.options?.sameSite || 'lax'
      cookieOptions.push(`SameSite=${sameSite}`)

      const newHeaders = new Headers(response.headers)
      newHeaders.append('Set-Cookie', cookieOptions.join('; '))

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      })
    }

    // Opt-in Bearer skip (disabled by default to prevent arbitrary Authorization header bypass)
    const skipBearer = this.options.skipBearerAuth ?? Boolean((csrfConfig as any).skipBearerAuth)
    if (skipBearer) {
      const authHeader = req.headers.get('authorization')
      if (authHeader && /^Bearer\s+\S/i.test(authHeader)) {
        const response = await next()
        return response || new Response('Not Found', { status: 404 })
      }
    }

    // For unsafe methods, verify the CSRF token from headers, jsonBody, or formBody
    const jsonObj = req.jsonBody && typeof req.jsonBody === 'object' && !Array.isArray(req.jsonBody)
      ? req.jsonBody as Record<string, unknown>
      : null
    const rawToken = req.headers.get('X-CSRF-TOKEN')
      || jsonObj?.csrf_token
      || jsonObj?._token
      || req.formBody?.csrf_token
      || req.formBody?._token
      || null
    const token = typeof rawToken === 'string' ? rawToken : null

    // Get token from cookies for comparison
    const cookies = this.parseCookies(req)
    const cookieToken = cookies[cookieName]

    // Verify double-submit value + constant-time match + session-bound HMAC + TTL
    if (!token || !cookieToken
      || !Csrf.safeCompare(token, cookieToken)
      || !Csrf.verifySignedToken(token, secret, sessionId)) {
      return new Response(
        JSON.stringify({ error: 'CSRF token validation failed' }),
        {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    req.csrfToken = token

    const response = await next()
    return response || new Response('Not Found', { status: 404 })
  }

  /**
   * Constant-time string comparison — a plain `!==` leaks how many leading
   * characters of the token were correct through response timing.
   */
  private static safeCompare(a: string, b: string): boolean {
    const bufA = Buffer.from(a)
    const bufB = Buffer.from(b)
    if (bufA.length !== bufB.length) {
      return false
    }
    return getNodeCrypto().timingSafeEqual(bufA, bufB)
  }

  private parseCookies(req: Request): Record<string, string> {
    const cookieHeader = req.headers.get('cookie')
    const cookies: Record<string, string> = Object.create(null)
    if (!cookieHeader)
      return cookies

    for (const cookie of cookieHeader.split(';')) {
      const eqIndex = cookie.indexOf('=')
      if (eqIndex === -1)
        continue
      const name = cookie.slice(0, eqIndex).trim()
      if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype')
        continue
      cookies[name] = cookie.slice(eqIndex + 1).trim()
    }
    return cookies
  }
}
