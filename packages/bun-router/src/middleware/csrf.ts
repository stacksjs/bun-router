import type { EnhancedRequest, NextFunction, SecurityConfig } from '../types'
import { config } from '../config'
import { getNodeCrypto } from '../crypto'

/** Token lifetime in milliseconds. */
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000 // 2 hours

export default class Csrf {
  // Per-process ephemeral fallback secret (never a static hardcoded string)
  private static ephemeralSecret: string | null = null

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
   * immune to global map eviction DoS.
   */
  private generateSignedToken(secret: string): string {
    const { createHmac, randomBytes } = getNodeCrypto()
    const nonce = randomBytes(16).toString('hex')
    const ts = Date.now().toString(36)
    const payload = `${nonce}.${ts}`
    const mac = createHmac('sha256', secret).update(payload).digest('hex')
    return `${payload}.${mac}`
  }

  private static verifySignedToken(token: string, secret: string): boolean {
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
    const expectedMac = getNodeCrypto()
      .createHmac('sha256', secret)
      .update(`${nonce}.${tsStr}`)
      .digest('hex')
    return Csrf.safeCompare(mac, expectedMac)
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    const csrfConfig: Partial<SecurityConfig['csrf']> = config.server?.security?.csrf ?? {}
    const secret = Csrf.getSecret(csrfConfig.secret)
    const cookieName = csrfConfig?.cookie?.name || 'csrf-token'

    const method = req.method.toUpperCase()
    const ignoredMethods = ['GET', 'HEAD', 'OPTIONS', ...(csrfConfig?.ignoreMethods || [])]

    if (ignoredMethods.includes(method)) {
      const existingCookies = this.parseCookies(req)
      const existingCookieToken = existingCookies[cookieName]
      const hasValidExisting = Boolean(existingCookieToken && Csrf.verifySignedToken(existingCookieToken, secret))

      // Continue to next middleware
      const response = await next()
      if (!response) {
        return new Response('Not Found', { status: 404 })
      }

      // Reuse an existing valid token cookie so concurrent tabs / background GETs
      // don't race and invalidate each other's forms.
      if (hasValidExisting) {
        return response
      }

      const token = this.generateSignedToken(secret)
      const cookieOptions = [`${cookieName}=${token}`, 'Path=/']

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

    // Bearer-authed requests can't be CSRF'd — the token doesn't
    // ride on cookies, so a hostile origin can't trick a browser into
    // sending it.
    const authHeader = req.headers.get('authorization') ?? req.headers.get('Authorization')
    if (authHeader && /^Bearer\s+\S/i.test(authHeader)) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    // For unsafe methods, verify the CSRF token from headers, jsonBody, or formBody
    const rawToken = req.headers.get('X-CSRF-TOKEN')
      || req.jsonBody?.csrf_token
      || req.jsonBody?._token
      || req.formBody?.csrf_token
      || req.formBody?._token
      || null
    const token = typeof rawToken === 'string' ? rawToken : null

    // Get token from cookies for comparison
    const cookies = this.parseCookies(req)
    const cookieToken = cookies[cookieName]

    // Verify the token: double-submit value must match the cookie
    // (constant-time comparison) and carry a valid HMAC + non-expired timestamp
    if (!token || !cookieToken
      || !Csrf.safeCompare(token, cookieToken)
      || !Csrf.verifySignedToken(token, secret)) {
      return new Response(
        JSON.stringify({ error: 'CSRF token validation failed' }),
        {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    // Continue to next middleware if token is valid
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
