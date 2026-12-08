import type { EnhancedRequest, JwtHeader, JwtPayload } from './types'
import { getNodeCrypto } from './crypto'

// Types
export interface JwtVerifyOptions {
  issuer?: string
  audience?: string
  subject?: string
  algorithms?: string[]
  expiresIn?: string | number
  notBefore?: string | number
  ignoreExpiration?: boolean
  allowInvalidAsymmetricKeyTypes?: boolean
}

export interface JwtSignOptions {
  algorithm?: 'HS256' | 'HS384' | 'HS512' | 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512' | 'PS256' | 'PS384' | 'PS512'
  expiresIn?: string | number
  notBefore?: string | number
  audience?: string | string[]
  issuer?: string
  subject?: string
  keyid?: string
  jwtid?: string
  noTimestamp?: boolean
  header?: Partial<JwtHeader>
  encoding?: string
}

/**
 * Token endpoint response for the OAuth2 authorization-code flow
 * (RFC 6749 §5.1). Providers may include extra fields — they're preserved
 * under the index signature.
 */
export interface OAuth2TokenResponse {
  access_token: string
  token_type: string
  expires_in?: number
  refresh_token?: string
  scope?: string
  id_token?: string
  [key: string]: string | number | undefined
}

export interface ApiKeyOptions {
  source?: 'header' | 'query' | 'cookie'
  keyName?: string
  keyPrefix?: string
}

export interface OAuth2Config {
  clientId: string
  clientSecret: string
  authorizeUrl: string
  tokenUrl: string
  redirectUri: string
  scope?: string
  state?: string
}

// Re-export JwtPayload from types for backwards compatibility
export type { JwtPayload }

// UTF-8 safe Base64URL encoding/decoding using native Buffer
function base64UrlEncode(str: string): string {
  return Buffer.from(str, 'utf8').toString('base64url')
}

function base64UrlDecode(str: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('Invalid base64url string')
  }
  return Buffer.from(str, 'base64url').toString('utf8')
}

const HMAC_ALGORITHMS: Record<string, string> = {
  HS256: 'sha256',
  HS384: 'sha384',
  HS512: 'sha512',
}

const RSA_ALGORITHMS: Record<string, string> = {
  RS256: 'RSA-SHA256',
  RS384: 'RSA-SHA384',
  RS512: 'RSA-SHA512',
}

const ECDSA_ALGORITHMS: Record<string, string> = {
  ES256: 'SHA256',
  ES384: 'SHA384',
  ES512: 'SHA512',
}

const PSS_ALGORITHMS: Record<string, string> = {
  PS256: 'SHA256',
  PS384: 'SHA384',
  PS512: 'SHA512',
}

const DEFAULT_VERIFY_ALGORITHMS = ['HS256', 'HS384', 'HS512']

/**
 * Cryptographic JWT implementation for signing and verifying tokens
 */
export class JWT {
  private secret: string

  constructor(secret: string) {
    if (!secret) {
      throw new Error('JWT secret or key must be non-empty')
    }
    this.secret = secret
  }

  /**
   * Sign payload into a JWT token
   */
  sign(payload: JwtPayload, options: JwtSignOptions = {}): string {
    const alg = options.algorithm || 'HS256'
    if (String(alg).toLowerCase() === 'none') {
      throw new Error('Unsigned JWT algorithm "none" is not allowed')
    }

    // Default header
    const header: JwtHeader = {
      alg,
      typ: 'JWT',
      ...options.header,
    }
    if (options.keyid) {
      header.kid = options.keyid
    }
    if (String(header.alg).toLowerCase() === 'none') {
      throw new Error('Unsigned JWT algorithm "none" is not allowed')
    }

    // Prepare payload with registered claims
    const now = Math.floor(Date.now() / 1000)

    const jwtPayload: JwtPayload = {
      ...payload,
    }

    if (!options.noTimestamp && jwtPayload.iat === undefined) {
      jwtPayload.iat = now
    }

    // Add registered claims from options
    if (options.expiresIn !== undefined) {
      const expiresIn = typeof options.expiresIn === 'string'
        ? this.parseTimespan(options.expiresIn)
        : options.expiresIn

      jwtPayload.exp = now + expiresIn
    }

    if (options.notBefore !== undefined) {
      const notBefore = typeof options.notBefore === 'string'
        ? this.parseTimespan(options.notBefore)
        : options.notBefore

      jwtPayload.nbf = now + notBefore
    }

    if (options.issuer)
      jwtPayload.iss = options.issuer
    if (options.subject)
      jwtPayload.sub = options.subject
    if (options.audience)
      jwtPayload.aud = options.audience
    if (options.jwtid)
      jwtPayload.jti = options.jwtid

    // Encode header and payload
    const encodedHeader = base64UrlEncode(JSON.stringify(header))
    const encodedPayload = base64UrlEncode(JSON.stringify(jwtPayload))

    const data = `${encodedHeader}.${encodedPayload}`
    const signature = this.createSignature(data, this.secret, header.alg)

    return `${data}.${signature}`
  }

  /**
   * Verify a JWT token and return the decoded payload
   */
  verify(token: string, options: JwtVerifyOptions = {}): JwtPayload | null {
    try {
      const parts = token.split('.')

      if (parts.length !== 3) {
        throw new Error('Token structure invalid')
      }

      const [encodedHeader, encodedPayload, signature] = parts
      if (!encodedHeader || !encodedPayload || !signature) {
        throw new Error('Token structure invalid')
      }

      // Decode header and payload
      const header = JSON.parse(base64UrlDecode(encodedHeader)) as JwtHeader
      const payload = JSON.parse(base64UrlDecode(encodedPayload)) as JwtPayload

      if (!header || typeof header !== 'object' || Array.isArray(header)
        || typeof header.alg !== 'string' || header.alg.toLowerCase() === 'none') {
        throw new Error('Algorithm "none" is not allowed')
      }

      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Invalid JWT payload')
      }

      // Enforce algorithm allowlist (never allow 'none' even if caller passed it)
      const allowedAlgorithms = (options.algorithms ?? DEFAULT_VERIFY_ALGORITHMS)
        .filter(a => a.toLowerCase() !== 'none')
      if (!allowedAlgorithms.includes(header.alg)) {
        throw new Error(`Algorithm ${header.alg} not allowed`)
      }

      // Verify cryptographic signature
      const data = `${encodedHeader}.${encodedPayload}`
      if (!this.verifySignature(data, signature, this.secret, header.alg)) {
        throw new Error('Invalid signature')
      }

      // Verify time-based claims strictly (reject non-numeric / NaN / Infinity claims)
      const now = Math.floor(Date.now() / 1000)

      if (payload.exp !== undefined) {
        if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
          throw new Error('Invalid exp claim')
        }
        if (!options.ignoreExpiration && now >= payload.exp) {
          throw new Error('Token expired')
        }
      }

      if (payload.nbf !== undefined) {
        if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
          throw new Error('Invalid nbf claim')
        }
        if (now < payload.nbf) {
          throw new Error('Token not active yet')
        }
      }

      if (payload.iat !== undefined) {
        if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
          throw new Error('Invalid iat claim')
        }
        if (payload.iat > now) {
          throw new Error('Token used before issued')
        }
      }

      // Verify issuer
      if (options.issuer && payload.iss !== options.issuer) {
        throw new Error('Invalid issuer')
      }

      // Verify audience (supports string or string[] aud claim per RFC 7519)
      if (options.audience) {
        const audMatches = Array.isArray(payload.aud)
          ? payload.aud.includes(options.audience)
          : payload.aud === options.audience
        if (!audMatches) {
          throw new Error('Invalid audience')
        }
      }

      // Verify subject
      if (options.subject && payload.sub !== options.subject) {
        throw new Error('Invalid subject')
      }

      return payload
    }
    catch {
      return null
    }
  }

  /**
   * Decode a JWT token without verifying the signature
   */
  decode(token: string): { header: JwtHeader, payload: JwtPayload } | null {
    try {
      const parts = token.split('.')

      if (parts.length !== 3) {
        return null
      }

      const [encodedHeader, encodedPayload] = parts

      return {
        header: JSON.parse(base64UrlDecode(encodedHeader)),
        payload: JSON.parse(base64UrlDecode(encodedPayload)),
      }
    }
    catch {
      return null
    }
  }

  /**
   * Create a cryptographic JWT signature using HMAC or asymmetric keys
   */
  private createSignature(data: string, secret: string, algorithm: string): string {
    const nodeCrypto = getNodeCrypto()

    if (HMAC_ALGORITHMS[algorithm]) {
      return nodeCrypto
        .createHmac(HMAC_ALGORITHMS[algorithm], secret)
        .update(data)
        .digest('base64url')
    }

    if (RSA_ALGORITHMS[algorithm]) {
      return nodeCrypto
        .createSign(RSA_ALGORITHMS[algorithm])
        .update(data)
        .sign(secret, 'base64url')
    }

    if (ECDSA_ALGORITHMS[algorithm]) {
      return nodeCrypto
        .createSign(ECDSA_ALGORITHMS[algorithm])
        .update(data)
        .sign({ key: secret, dsaEncoding: 'ieee-p1363' }, 'base64url')
    }

    if (PSS_ALGORITHMS[algorithm]) {
      return nodeCrypto
        .createSign(PSS_ALGORITHMS[algorithm])
        .update(data)
        .sign({ key: secret, padding: nodeCrypto.constants.RSA_PKCS1_PSS_PADDING }, 'base64url')
    }

    throw new Error(`Unsupported JWT algorithm: ${algorithm}`)
  }

  /**
   * Verify a cryptographic JWT signature in constant time
   */
  private verifySignature(data: string, signature: string, secret: string, algorithm: string): boolean {
    const nodeCrypto = getNodeCrypto()

    if (HMAC_ALGORITHMS[algorithm]) {
      // Block asymmetric PEM public-key -> HMAC algorithm confusion attacks
      if (secret.trimStart().startsWith('-----BEGIN ')) {
        return false
      }
      const expectedB64 = nodeCrypto
        .createHmac(HMAC_ALGORITHMS[algorithm], secret)
        .update(data)
        .digest('base64url')
      if (!/^[A-Za-z0-9_-]+$/.test(signature)) {
        return false
      }
      // Compare canonical base64url encodings in constant time to reject
      // non-zero trailing base64url padding bit malleability (RFC 4648 §3.5)
      const expectedBuf = Buffer.from(expectedB64, 'utf8')
      const actualBuf = Buffer.from(signature, 'utf8')
      return actualBuf.length === expectedBuf.length && nodeCrypto.timingSafeEqual(actualBuf, expectedBuf)
    }

    if (RSA_ALGORITHMS[algorithm]) {
      return nodeCrypto
        .createVerify(RSA_ALGORITHMS[algorithm])
        .update(data)
        .verify(secret, signature, 'base64url')
    }

    if (ECDSA_ALGORITHMS[algorithm]) {
      return nodeCrypto
        .createVerify(ECDSA_ALGORITHMS[algorithm])
        .update(data)
        .verify({ key: secret, dsaEncoding: 'ieee-p1363' }, signature, 'base64url')
    }

    if (PSS_ALGORITHMS[algorithm]) {
      return nodeCrypto
        .createVerify(PSS_ALGORITHMS[algorithm])
        .update(data)
        .verify({ key: secret, padding: nodeCrypto.constants.RSA_PKCS1_PSS_PADDING }, signature, 'base64url')
    }

    return false
  }

  /**
   * Parse timespan string to seconds
   */
  private parseTimespan(timespan: string): number {
    const match = timespan.match(/^(\d+)\s*([smhd])$/i)

    if (!match) {
      return Number.parseInt(timespan, 10) || 0
    }

    const value = Number.parseInt(match[1], 10)
    const unit = match[2].toLowerCase()

    switch (unit) {
      case 's': return value
      case 'm': return value * 60
      case 'h': return value * 60 * 60
      case 'd': return value * 24 * 60 * 60
      default: return value
    }
  }
}

/**
 * API Key manager to generate, validate and handle API keys
 */
export class ApiKeyManager {
  private keys: Map<string, { owner: string, scopes: string[], expiresAt?: Date }>
  private options: ApiKeyOptions

  constructor(options: ApiKeyOptions = {}) {
    this.keys = new Map()
    this.options = {
      source: 'header',
      keyName: 'X-API-Key',
      keyPrefix: 'bun_',
      ...options,
    }
  }

  /**
   * Generate a new API key
   */
  generateKey(owner: string, scopes: string[] = [], expiresIn?: number): string {
    // In a real implementation, use a secure random generator
    const key = `${this.options.keyPrefix}${this.randomString(32)}`

    // Store key information
    this.keys.set(key, {
      owner,
      scopes,
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : undefined,
    })

    return key
  }

  /**
   * Validate an API key
   */
  validateKey(key: string, requiredScopes: string[] = []): boolean {
    const keyInfo = this.keys.get(key)

    if (!keyInfo) {
      return false
    }

    // Check expiration and prune expired keys
    if (keyInfo.expiresAt && keyInfo.expiresAt <= new Date()) {
      this.keys.delete(key)
      return false
    }

    // Check scopes
    if (requiredScopes.length > 0) {
      return requiredScopes.every(scope => keyInfo.scopes.includes(scope))
    }

    return true
  }

  /**
   * Remove all expired keys from memory
   */
  cleanupExpired(): number {
    const now = new Date()
    let removed = 0
    for (const [key, info] of this.keys) {
      if (info.expiresAt && info.expiresAt <= now) {
        this.keys.delete(key)
        removed++
      }
    }
    return removed
  }

  /**
   * Get key information
   */
  getKeyInfo(key: string): { owner: string, scopes: string[], expiresAt?: Date } | null {
    const info = this.keys.get(key)
    if (!info)
      return null
    if (info.expiresAt && info.expiresAt <= new Date()) {
      this.keys.delete(key)
      return null
    }
    return info
  }

  /**
   * Revoke an API key
   */
  revokeKey(key: string): boolean {
    return this.keys.delete(key)
  }

  /**
   * Extract API key from request based on configured source
   */
  extractFromRequest(req: EnhancedRequest): string | null {
    const { source, keyName } = this.options

    switch (source) {
      case 'header':
        return req.headers.get(keyName || 'X-API-Key') || null
      case 'query':
        return new URL(req.url).searchParams.get(keyName || 'api_key') || null
      case 'cookie':
        // Handle both Map-like cookies (with .get()) and plain object cookies
        if (req.cookies) {
          const key = keyName || 'api_key'
          if (typeof req.cookies.get === 'function') {
            return req.cookies.get(key) || null
          }
          return (req.cookies as unknown as Record<string, string>)[key] || null
        }
        return null
      default:
        return null
    }
  }

  /**
   * Generate a cryptographically secure random alphanumeric string for keys
   */
  private randomString(length: number): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    const maxUnbiased = 256 - (256 % chars.length) // 248 (62 * 4)
    const nodeCrypto = getNodeCrypto()
    let result = ''

    while (result.length < length) {
      const bytes = nodeCrypto.randomBytes(Math.max(length - result.length, 32))
      for (let i = 0; i < bytes.length && result.length < length; i++) {
        const byte = bytes[i]
        if (byte < maxUnbiased) {
          result += chars.charAt(byte % chars.length)
        }
      }
    }

    return result
  }
}

/**
 * OAuth2 helper for authorization code flow
 */
export class OAuth2Helper {
  private config: OAuth2Config

  constructor(config: OAuth2Config) {
    this.config = config
  }

  /**
   * Generate authorization URL for redirect
   */
  getAuthorizationUrl(additionalParams: Record<string, string> = {}): string {
    const url = new URL(this.config.authorizeUrl)
    url.searchParams.set('client_id', this.config.clientId)
    url.searchParams.set('redirect_uri', this.config.redirectUri)
    url.searchParams.set('response_type', 'code')

    if (this.config.scope) {
      url.searchParams.set('scope', this.config.scope)
    }

    if (this.config.state) {
      url.searchParams.set('state', this.config.state)
    }

    for (const [key, value] of Object.entries(additionalParams)) {
      url.searchParams.set(key, value)
    }

    return url.toString()
  }

  /**
   * Exchange authorization code for access token
   */
  async exchangeCodeForToken(code: string): Promise<OAuth2TokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    })

    const response = await fetch(this.config.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    })

    if (!response.ok) {
      throw new Error(`OAuth token exchange failed: ${response.status} ${response.statusText}`)
    }

    return await response.json() as OAuth2TokenResponse
  }

  /**
   * Refresh an access token using a refresh token
   */
  async refreshToken(refreshToken: string): Promise<OAuth2TokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    })

    const response = await fetch(this.config.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    })

    if (!response.ok) {
      throw new Error(`OAuth token refresh failed: ${response.status} ${response.statusText}`)
    }

    return await response.json() as OAuth2TokenResponse
  }
}

/**
 * Authentication helpers namespace
 */
const Auth: {
  JWT: typeof JWT
  ApiKeyManager: typeof ApiKeyManager
  OAuth2Helper: typeof OAuth2Helper
} = {
  JWT,
  ApiKeyManager,
  OAuth2Helper,
}

export default Auth
