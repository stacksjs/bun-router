import type { EnhancedRequest, JwtHeader, JwtPayload } from '../types'
import type { JWTTestOptions, SessionTestOptions, TestUser } from './types'
import { mock } from 'bun:test'
import { Buffer } from 'node:buffer'
import { JWT } from '../auth'
import { createInMemoryCookieAccessor } from '../request/cookie-accessor'
import { createMockRequest } from './test-request'

function base64UrlDecode(segment: string): string {
  return Buffer.from(segment, 'base64url').toString('utf8')
}

/**
 * Authentication testing utilities
 */
export class AuthTester {
  private request: EnhancedRequest
  private apiKeyHeaders = new Set<string>(['X-API-Key'])

  constructor(request?: EnhancedRequest) {
    this.request = request || createMockRequest()
  }

  /**
   * Set authenticated user
   */
  as(user: TestUser): AuthTester {
    this.request.user = user
    return this
  }

  /**
   * Set JWT token (mutates Headers directly to preserve Request.prototype methods)
   */
  withJWT(token: string, type: 'Bearer' | 'Basic' = 'Bearer'): AuthTester {
    this.request.headers.set('Authorization', `${type} ${token}`)
    return this
  }

  /**
   * Set session data
   */
  withSession(sessionData: any): AuthTester {
    this.request.session = sessionData
    return this
  }

  /**
   * Set API key (preserves Request.prototype)
   */
  withApiKey(apiKey: string, headerName: string = 'X-API-Key'): AuthTester {
    this.apiKeyHeaders.add(headerName)
    this.request.headers.set(headerName, apiKey)
    return this
  }

  /**
   * Set basic auth credentials (UTF-8 safe via Buffer.from)
   */
  withBasicAuth(username: string, password: string): AuthTester {
    const credentials = Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
    this.request.headers.set('Authorization', `Basic ${credentials}`)
    return this
  }

  /**
   * Set cookies for authentication (synchronizes both req.cookies and Cookie header)
   */
  withAuthCookies(cookies: Record<string, string>): AuthTester {
    const existingCookies = this.request.cookies?.getAll() || {}
    const merged = { ...existingCookies, ...cookies }
    this.request.cookies = createInMemoryCookieAccessor(merged)
    const cookieHeader = Object.entries(merged).map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookieHeader) {
      this.request.headers.set('Cookie', cookieHeader)
    }
    return this
  }

  /**
   * Remove authentication (clears user, session, Authorization, API key headers, and cookies)
   */
  unauthenticated(): AuthTester {
    this.request.user = undefined
    this.request.session = undefined
    if (this.request.headers) {
      this.request.headers.delete('Authorization')
      this.request.headers.delete('Cookie')
      for (const headerName of this.apiKeyHeaders) {
        this.request.headers.delete(headerName)
      }
    }
    this.request.cookies = createInMemoryCookieAccessor({})
    return this
  }

  /**
   * Get the configured request
   */
  getRequest(): EnhancedRequest {
    return this.request
  }
}

/**
 * JWT testing utilities (delegates signing & verification to the real JWT implementation)
 */
export class JWTTester {
  private options: JWTTestOptions
  private jwt: JWT

  constructor(options: JWTTestOptions = {}) {
    this.options = {
      secret: 'test-secret',
      expiresIn: '1h',
      algorithm: 'HS256',
      ...options,
    }
    this.jwt = new JWT(this.options.secret || 'test-secret')
  }

  /**
   * Generate a real cryptographically signed test JWT token
   */
  generateToken(payload: Record<string, any> = {}): string {
    const alg = (this.options.algorithm || 'HS256') as JwtHeader['alg']
    const jwtPayload: JwtPayload = {
      ...this.options.payload,
      ...payload,
    }
    return this.jwt.sign(jwtPayload, {
      algorithm: alg,
      expiresIn: this.options.expiresIn || '1h',
      header: this.options.headers,
    })
  }

  /**
   * Generate an expired cryptographically signed JWT token
   */
  generateExpiredToken(payload: Record<string, any> = {}): string {
    const alg = (this.options.algorithm || 'HS256') as JwtHeader['alg']
    const now = Math.floor(Date.now() / 1000)
    const jwtPayload: JwtPayload = {
      iat: now - 7200, // 2 hours ago
      exp: now - 3600, // 1 hour ago (expired)
      ...this.options.payload,
      ...payload,
    }
    return this.jwt.sign(jwtPayload, {
      algorithm: alg,
      header: this.options.headers,
    })
  }

  /**
   * Verify a JWT token with this tester's key & algorithm
   */
  verifyToken(token: string): JwtPayload | null {
    const alg = (this.options.algorithm || 'HS256') as JwtHeader['alg']
    return this.jwt.verify(token, { algorithms: [alg] })
  }

  /**
   * Generate an invalid token
   */
  generateInvalidToken(): string {
    return 'invalid.jwt.token'
  }

  /**
   * Decode a JWT token (base64url-safe, for testing purposes)
   */
  decodeToken(token: string): { header: any, payload: any, signature: string } {
    const [header, payload, signature] = token.split('.')

    return {
      header: JSON.parse(base64UrlDecode(header)),
      payload: JSON.parse(base64UrlDecode(payload)),
      signature,
    }
  }
}

/**
 * Session testing utilities
 */
export class SessionTester {
  private options: SessionTestOptions

  constructor(options: SessionTestOptions = {}) {
    this.options = {
      sessionId: `test-session-${Date.now()}`,
      maxAge: 3600000, // 1 hour
      secure: false,
      httpOnly: true,
      ...options,
    }
  }

  /**
   * Create a test session
   */
  createSession(data: Record<string, any> = {}): {
    sessionId: string
    data: Record<string, any>
    cookie: string
  } {
    const sessionData = {
      ...this.options.data,
      ...data,
    }

    const cookie = this.generateSessionCookie()

    return {
      sessionId: this.options.sessionId!,
      data: sessionData,
      cookie,
    }
  }

  /**
   * Generate session cookie string
   */
  generateSessionCookie(name: string = 'session'): string {
    const options = []

    if (this.options.maxAge !== undefined) {
      options.push(`Max-Age=${Math.floor(this.options.maxAge / 1000)}`)
    }

    if (this.options.secure) {
      options.push('Secure')
    }

    if (this.options.httpOnly) {
      options.push('HttpOnly')
    }

    const optionsStr = options.length > 0 ? `; ${options.join('; ')}` : ''
    return `${name}=${this.options.sessionId}${optionsStr}`
  }

  /**
   * Create an expired session
   */
  createExpiredSession(): {
    sessionId: string
    data: Record<string, any>
    cookie: string
  } {
    const expiredOptions = {
      ...this.options,
      maxAge: -1, // Expired
    }

    const tester = new SessionTester(expiredOptions)
    return tester.createSession()
  }
}

/**
 * Authentication mock factories
 */
export const authMocks = {
  /**
   * Create a mock user
   */
  user: (overrides: Partial<TestUser> = {}): TestUser => ({
    id: 1,
    email: 'test@example.com',
    username: 'testuser',
    roles: ['user'],
    permissions: ['read'],
    ...overrides,
  }),

  /**
   * Create an admin user
   */
  adminUser: (overrides: Partial<TestUser> = {}): TestUser => ({
    id: 1,
    email: 'admin@example.com',
    username: 'admin',
    roles: ['admin'],
    permissions: ['read', 'write', 'delete'],
    ...overrides,
  }),

  /**
   * Create a guest user
   */
  guestUser: (): TestUser => ({
    id: 0,
    email: 'guest@example.com',
    username: 'guest',
    roles: ['guest'],
    permissions: [],
  }),

  /**
   * Mock authentication middleware
   */
  authMiddleware: (user?: TestUser): any => mock(async (req: EnhancedRequest, next: any): Promise<Response> => {
    if (user) {
      req.user = user
      return await next()
    }
    return new Response('Unauthorized', { status: 401 })
  }),

  /**
   * Mock role-based middleware
   */
  roleMiddleware: (requiredRoles: string[]): any => mock(async (req: EnhancedRequest, next: any): Promise<Response> => {
    if (!req.user) {
      return new Response('Unauthorized', { status: 401 })
    }

    const userRoles = req.user.roles || []
    const hasRole = requiredRoles.some(role => userRoles.includes(role))

    if (!hasRole) {
      return new Response('Forbidden', { status: 403 })
    }

    return await next()
  }),

  /**
   * Mock permission-based middleware
   */
  permissionMiddleware: (requiredPermissions: string[]): any => mock(async (req: EnhancedRequest, next: any): Promise<Response> => {
    if (!req.user) {
      return new Response('Unauthorized', { status: 401 })
    }

    const userPermissions = req.user.permissions || []
    const hasPermission = requiredPermissions.every(permission =>
      userPermissions.includes(permission),
    )

    if (!hasPermission) {
      return new Response('Forbidden', { status: 403 })
    }

    return await next()
  }),
}

/**
 * Helper functions
 */
export const authHelpers = {
  /**
   * Create an authenticated request
   */
  authenticatedRequest: (user: TestUser, request?: EnhancedRequest): EnhancedRequest => {
    return new AuthTester(request).as(user).getRequest()
  },

  /**
   * Create a request with JWT
   */
  jwtRequest: (payload: Record<string, any> = {}, request?: EnhancedRequest): EnhancedRequest => {
    const jwt = new JWTTester()
    const token = jwt.generateToken(payload)
    return new AuthTester(request).withJWT(token).getRequest()
  },

  /**
   * Create a request with session
   */
  sessionRequest: (sessionData: Record<string, any> = {}, request?: EnhancedRequest): EnhancedRequest => {
    return new AuthTester(request).withSession(sessionData).getRequest()
  },

  /**
   * Verify JWT token structure
   */
  verifyJWTStructure: (token: string): boolean => {
    const parts = token.split('.')
    return parts.length === 3 && parts.every(part => part.length > 0)
  },

  /**
   * Extract payload from JWT (for testing)
   */
  extractJWTPayload: (token: string): any => {
    try {
      const [, payload] = token.split('.')
      return JSON.parse(base64UrlDecode(payload))
    }
    catch {
      return null
    }
  },
}

/**
 * Factory functions
 */
export function createAuthTester(request?: EnhancedRequest): AuthTester {
  return new AuthTester(request)
}

export function createJWTTester(options?: JWTTestOptions): JWTTester {
  return new JWTTester(options)
}

export function createSessionTester(options?: SessionTestOptions): SessionTester {
  return new SessionTester(options)
}
