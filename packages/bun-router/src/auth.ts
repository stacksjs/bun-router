import type { KeyObject } from 'node:crypto'
import type { EnhancedRequest, JwtHeader, JwtPayload } from './types'
import { Buffer } from 'node:buffer'
import { getNodeCrypto } from './crypto'

// Types
export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512' | 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512' | 'PS256' | 'PS384' | 'PS512'

export interface JwtVerifyOptions {
  issuer?: string | string[]
  audience?: string | string[]
  subject?: string
  jwtid?: string
  algorithms?: string[]
  /** Clock skew tolerance in seconds (default 0) */
  clockTolerance?: number
  /** Maximum token age since `iat` (seconds or timespan string like `'15m'`) */
  maxAge?: string | number
  expiresIn?: string | number
  notBefore?: string | number
  ignoreExpiration?: boolean
  allowInvalidAsymmetricKeyTypes?: boolean
}

export interface JwtSignOptions {
  algorithm?: JwtAlgorithm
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

export type JwtKeyInput = string | KeyObject | {
  privateKey?: string | KeyObject
  publicKey?: string | KeyObject
}

export type FetchLike = (_input: string | URL | Request, _init?: RequestInit) => Promise<Response>

export interface JWKSResolverOptions {
  /** Cache TTL in milliseconds (default 5 minutes) */
  cacheTtlMs?: number
  /** Minimum interval between forced refreshes on unknown `kid` (default 30 seconds) */
  minRefreshIntervalMs?: number
  /** HTTP request timeout in milliseconds (default 10 seconds) */
  timeoutMs?: number
  /** Optional custom fetch implementation (useful in tests) */
  fetchFn?: FetchLike
}

export interface JWKSResolver {
  getKey: (kid?: string) => Promise<KeyObject>
  clearCache: () => void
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

export interface OAuth2IntrospectionResponse {
  active: boolean
  scope?: string
  client_id?: string
  username?: string
  token_type?: string
  exp?: number
  iat?: number
  nbf?: number
  sub?: string
  aud?: string | string[]
  iss?: string
  jti?: string
  [key: string]: unknown
}

export interface PKCEPair {
  codeVerifier: string
  codeChallenge: string
  codeChallengeMethod: 'S256'
}

export interface ApiKeyOptions {
  source?: 'header' | 'query' | 'cookie'
  keyName?: string
  keyPrefix?: string
  /** Optional cap on stored keys; expired keys are swept automatically before eviction */
  maxKeys?: number
}

export interface OAuth2Config {
  clientId: string
  /** Optional for public PKCE clients (`tokenAuthMethod: 'none'`) */
  clientSecret?: string
  authorizeUrl: string
  tokenUrl: string
  redirectUri: string
  revocationUrl?: string
  introspectionUrl?: string
  scope?: string
  state?: string
  /** Client authentication mode for token/revocation/introspection endpoints */
  tokenAuthMethod?: 'client_secret_post' | 'client_secret_basic' | 'none'
  /** HTTP request timeout in milliseconds (default 10000) */
  timeoutMs?: number
  /** Optional custom fetch implementation */
  fetchFn?: FetchLike
}

export interface OAuth2AuthUrlOptions {
  state?: string
  scope?: string
  codeChallenge?: string
  codeChallengeMethod?: 'S256'
  additionalParams?: Record<string, string>
}

// Re-export JwtPayload from types for backwards compatibility
export type { JwtPayload }

// UTF-8 safe Base64URL encoding/decoding using native Buffer
function base64UrlEncode(str: string): string {
  return Buffer.from(str, 'utf8').toString('base64url')
}

function isCanonicalBase64Url(str: string): boolean {
  if (!str || str.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(str)) {
    return false
  }
  return Buffer.from(str, 'base64url').toString('base64url') === str
}

function base64UrlDecode(str: string): string {
  if (!str || str.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('Invalid base64url string')
  }
  return Buffer.from(str, 'base64url').toString('utf8')
}

function constantTimeStringEquals(a: string, b: string): boolean {
  const nodeCrypto = getNodeCrypto()
  const digestA = nodeCrypto.createHash('sha256').update(a, 'utf8').digest()
  const digestB = nodeCrypto.createHash('sha256').update(b, 'utf8').digest()
  return nodeCrypto.timingSafeEqual(digestA, digestB)
}

function parseTimespanStrict(timespan: string): number {
  const trimmed = timespan.trim()
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10)
  }
  const match = trimmed.match(/^(\d+)\s*([smhdwy])$/i)
  if (!match) {
    throw new Error(`Invalid JWT timespan: "${timespan}"`)
  }

  const value = Number.parseInt(match[1], 10)
  const unit = match[2].toLowerCase()

  switch (unit) {
    case 's': return value
    case 'm': return value * 60
    case 'h': return value * 60 * 60
    case 'd': return value * 24 * 60 * 60
    case 'w': return value * 7 * 24 * 60 * 60
    case 'y': return value * 365 * 24 * 60 * 60
    default:
      throw new Error(`Invalid JWT timespan unit: "${unit}"`)
  }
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

const ECDSA_ALGORITHMS: Record<string, { digest: string, namedCurve: string, sigLength: number }> = {
  ES256: { digest: 'SHA256', namedCurve: 'prime256v1', sigLength: 64 },
  ES384: { digest: 'SHA384', namedCurve: 'secp384r1', sigLength: 96 },
  ES512: { digest: 'SHA512', namedCurve: 'secp521r1', sigLength: 132 },
}

const PSS_ALGORITHMS: Record<string, string> = {
  PS256: 'SHA256',
  PS384: 'SHA384',
  PS512: 'SHA512',
}

const DEFAULT_VERIFY_ALGORITHMS = ['HS256', 'HS384', 'HS512']

function isPemString(value: unknown): value is string {
  return typeof value === 'string' && value.trimStart().startsWith('-----BEGIN ')
}

function isKeyObject(value: unknown): value is KeyObject {
  return typeof value === 'object' && value !== null && 'type' in value && typeof (value as KeyObject).export === 'function'
}

/**
 * Create a caching JWKS (RFC 7517) public-key resolver with automatic refresh on unknown `kid`
 */
export function createJWKSResolver(jwksUri: string, options: JWKSResolverOptions = {}): JWKSResolver {
  const cacheTtlMs = options.cacheTtlMs ?? 5 * 60 * 1000
  const minRefreshIntervalMs = options.minRefreshIntervalMs ?? 30 * 1000
  const timeoutMs = options.timeoutMs ?? 10 * 1000
  const fetchImpl = options.fetchFn ?? fetch

  let keyCache = new Map<string, KeyObject>()
  let fallbackKey: KeyObject | null = null
  let cachedAt = 0
  let inFlightRefresh: Promise<void> | null = null

  const refresh = async (): Promise<void> => {
    if (inFlightRefresh) {
      return inFlightRefresh
    }

    inFlightRefresh = (async () => {
      const response = await fetchImpl(jwksUri, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        throw new Error(`JWKS fetch failed: ${response.status} ${response.statusText}`)
      }
      const data = await response.json() as { keys?: Array<Record<string, unknown>> }
      if (!data || !Array.isArray(data.keys)) {
        throw new Error('Invalid JWKS payload: missing keys array')
      }

      const nodeCrypto = getNodeCrypto()
      const nextCache = new Map<string, KeyObject>()
      let nextFallback: KeyObject | null = null

      for (const jwk of data.keys) {
        if (!jwk || typeof jwk !== 'object')
          continue
        if (jwk.use && jwk.use !== 'sig')
          continue
        try {
          const keyObj = nodeCrypto.createPublicKey({ key: jwk as any, format: 'jwk' })
          if (typeof jwk.kid === 'string' && jwk.kid) {
            nextCache.set(jwk.kid, keyObj)
          }
          else if (!nextFallback) {
            nextFallback = keyObj
          }
        }
        catch {
          // Skip unsupported JWK entries rather than failing the whole key set
        }
      }

      keyCache = nextCache
      fallbackKey = nextFallback
      cachedAt = Date.now()
    })().finally(() => {
      inFlightRefresh = null
    })

    return inFlightRefresh
  }

  return {
    async getKey(kid?: string): Promise<KeyObject> {
      const now = Date.now()
      const isExpired = cachedAt === 0 || (now - cachedAt) >= cacheTtlMs
      if (isExpired) {
        await refresh()
      }

      let found = kid ? keyCache.get(kid) : (fallbackKey ?? keyCache.values().next().value)
      if (!found && !isExpired && (Date.now() - cachedAt) >= minRefreshIntervalMs) {
        await refresh()
        found = kid ? keyCache.get(kid) : (fallbackKey ?? keyCache.values().next().value)
      }

      if (!found) {
        throw new Error(kid ? `JWKS key not found for kid "${kid}"` : 'No signing key available in JWKS')
      }
      return found
    },
    clearCache(): void {
      keyCache.clear()
      fallbackKey = null
      cachedAt = 0
    },
  }
}

/**
 * Cryptographic JWT implementation for signing and verifying tokens
 */
export class JWT {
  private signKeyRaw?: string | KeyObject
  private verifyKeyRaw?: string | KeyObject
  private cachedSignKeyObj?: KeyObject
  private cachedVerifyKeyObj?: KeyObject

  constructor(secretOrKeys: JwtKeyInput) {
    if (!secretOrKeys) {
      throw new Error('JWT secret or key must be non-empty')
    }
    if (typeof secretOrKeys === 'string') {
      this.signKeyRaw = secretOrKeys
      this.verifyKeyRaw = secretOrKeys
    }
    else if (isKeyObject(secretOrKeys)) {
      this.signKeyRaw = secretOrKeys
      this.verifyKeyRaw = secretOrKeys
      this.cachedSignKeyObj = secretOrKeys
      this.cachedVerifyKeyObj = secretOrKeys
    }
    else {
      if (!secretOrKeys.privateKey && !secretOrKeys.publicKey) {
        throw new Error('JWT key pair must include privateKey and/or publicKey')
      }
      this.signKeyRaw = secretOrKeys.privateKey
      this.verifyKeyRaw = secretOrKeys.publicKey ?? secretOrKeys.privateKey
    }
  }

  private getAsymmetricSignKey(): KeyObject {
    if (this.cachedSignKeyObj)
      return this.cachedSignKeyObj
    if (!this.signKeyRaw) {
      throw new Error('JWT private key is not configured for signing')
    }
    if (isKeyObject(this.signKeyRaw)) {
      this.cachedSignKeyObj = this.signKeyRaw
      return this.signKeyRaw
    }
    const keyObj = getNodeCrypto().createPrivateKey(this.signKeyRaw)
    this.cachedSignKeyObj = keyObj
    return keyObj
  }

  private getAsymmetricVerifyKey(overrideKey?: string | KeyObject): KeyObject {
    if (overrideKey) {
      if (isKeyObject(overrideKey))
        return overrideKey
      return getNodeCrypto().createPublicKey(overrideKey)
    }
    if (this.cachedVerifyKeyObj)
      return this.cachedVerifyKeyObj
    if (!this.verifyKeyRaw) {
      throw new Error('JWT public key is not configured for verification')
    }
    if (isKeyObject(this.verifyKeyRaw)) {
      this.cachedVerifyKeyObj = this.verifyKeyRaw
      return this.verifyKeyRaw
    }
    const nodeCrypto = getNodeCrypto()
    const keyObj = nodeCrypto.createPublicKey(this.verifyKeyRaw)
    this.cachedVerifyKeyObj = keyObj
    return keyObj
  }

  /**
   * Sign payload into a JWT token
   */
  sign(payload: JwtPayload, options: JwtSignOptions = {}): string {
    const alg = options.algorithm || 'HS256'
    if (String(alg).toLowerCase() === 'none') {
      throw new Error('Unsigned JWT algorithm "none" is not allowed')
    }

    // Place `alg` AFTER `...options.header` so custom header fields cannot override the algorithm
    const header: JwtHeader = {
      typ: 'JWT',
      ...options.header,
      alg,
    }
    if (options.keyid) {
      header.kid = options.keyid
    }

    // Prepare payload with registered claims
    const now = Math.floor(Date.now() / 1000)

    const jwtPayload: JwtPayload = {
      ...payload,
    }

    if (!options.noTimestamp && jwtPayload.iat === undefined) {
      jwtPayload.iat = now
    }

    if (options.expiresIn !== undefined) {
      const expiresIn = typeof options.expiresIn === 'string'
        ? parseTimespanStrict(options.expiresIn)
        : options.expiresIn
      jwtPayload.exp = now + expiresIn
    }

    if (options.notBefore !== undefined) {
      const notBefore = typeof options.notBefore === 'string'
        ? parseTimespanStrict(options.notBefore)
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

    const encodedHeader = base64UrlEncode(JSON.stringify(header))
    const encodedPayload = base64UrlEncode(JSON.stringify(jwtPayload))

    const data = `${encodedHeader}.${encodedPayload}`
    const signature = this.createSignature(data, header.alg)

    return `${data}.${signature}`
  }

  /**
   * Verify a JWT token and return the decoded payload
   */
  verify(token: string, options: JwtVerifyOptions = {}): JwtPayload | null {
    return this.verifyInternal(token, options)
  }

  /**
   * Verify an asymmetric JWT token against a remote JWKS endpoint resolver
   */
  static async verifyWithJWKS(
    token: string,
    resolver: JWKSResolver,
    options: JwtVerifyOptions = {},
  ): Promise<JwtPayload | null> {
    try {
      const parts = token.split('.')
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        return null
      }
      const header = JSON.parse(base64UrlDecode(parts[0])) as JwtHeader
      if (!header || typeof header !== 'object' || typeof header.alg !== 'string') {
        return null
      }
      // JWKS only supports asymmetric algorithms (never HMAC with a public key!)
      if (HMAC_ALGORITHMS[header.alg] || header.alg.toLowerCase() === 'none') {
        return null
      }
      const publicKey = await resolver.getKey(typeof header.kid === 'string' ? header.kid : undefined)
      const verifier = new JWT({ publicKey })
      const defaultAsymAlgs = Object.keys(RSA_ALGORITHMS)
        .concat(Object.keys(ECDSA_ALGORITHMS))
        .concat(Object.keys(PSS_ALGORITHMS))
      return verifier.verifyInternal(token, {
        algorithms: options.algorithms ?? defaultAsymAlgs,
        ...options,
      }, publicKey)
    }
    catch {
      return null
    }
  }

  private verifyInternal(
    token: string,
    options: JwtVerifyOptions = {},
    overrideVerifyKey?: string | KeyObject,
  ): JwtPayload | null {
    try {
      const parts = token.split('.')

      if (parts.length !== 3) {
        throw new Error('Token structure invalid')
      }

      const [encodedHeader, encodedPayload, signature] = parts
      if (!encodedHeader || !encodedPayload || !signature) {
        throw new Error('Token structure invalid')
      }

      // Enforce canonical base64url signature encoding for ALL algorithms (RFC 4648 §3.5)
      if (!isCanonicalBase64Url(signature)) {
        throw new Error('Non-canonical signature encoding')
      }

      const header = JSON.parse(base64UrlDecode(encodedHeader)) as JwtHeader & { crit?: unknown }
      const payload = JSON.parse(base64UrlDecode(encodedPayload)) as JwtPayload

      if (!header || typeof header !== 'object' || Array.isArray(header)
        || typeof header.alg !== 'string' || header.alg.toLowerCase() === 'none') {
        throw new Error('Algorithm "none" is not allowed')
      }

      // RFC 7515 §4.1.11: reject tokens containing unsupported critical (`crit`) header extensions
      if (header.crit !== undefined) {
        throw new Error('Unsupported critical header extension')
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
      if (!this.verifySignature(data, signature, header.alg, overrideVerifyKey)) {
        throw new Error('Invalid signature')
      }

      // Verify time-based claims strictly (reject non-numeric / NaN / Infinity claims)
      const now = Math.floor(Date.now() / 1000)
      const clockTolerance = Math.max(0, options.clockTolerance ?? 0)

      if (payload.exp !== undefined) {
        if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
          throw new Error('Invalid exp claim')
        }
        if (!options.ignoreExpiration && now >= payload.exp + clockTolerance) {
          throw new Error('Token expired')
        }
      }

      if (payload.nbf !== undefined) {
        if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
          throw new Error('Invalid nbf claim')
        }
        if (now + clockTolerance < payload.nbf) {
          throw new Error('Token not active yet')
        }
      }

      if (payload.iat !== undefined) {
        if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
          throw new Error('Invalid iat claim')
        }
        if (payload.iat > now + clockTolerance) {
          throw new Error('Token used before issued')
        }
      }

      if (options.maxAge !== undefined) {
        if (payload.iat === undefined) {
          throw new Error('maxAge requires iat claim')
        }
        const maxAgeSec = typeof options.maxAge === 'string'
          ? parseTimespanStrict(options.maxAge)
          : options.maxAge
        if (now - payload.iat > maxAgeSec + clockTolerance) {
          throw new Error('Token exceeds maxAge')
        }
      }

      // Verify issuer (string or string[])
      if (options.issuer !== undefined) {
        const expectedIssuers = Array.isArray(options.issuer) ? options.issuer : [options.issuer]
        if (typeof payload.iss !== 'string' || !expectedIssuers.includes(payload.iss)) {
          throw new Error('Invalid issuer')
        }
      }

      // Verify audience (supports string or string[] on both options and payload per RFC 7519)
      if (options.audience !== undefined) {
        const expectedAuds = Array.isArray(options.audience) ? options.audience : [options.audience]
        const tokenAuds = Array.isArray(payload.aud)
          ? payload.aud
          : (typeof payload.aud === 'string' ? [payload.aud] : [])
        const audMatches = expectedAuds.some(aud => tokenAuds.includes(aud))
        if (!audMatches) {
          throw new Error('Invalid audience')
        }
      }

      // Verify subject
      if (options.subject !== undefined && payload.sub !== options.subject) {
        throw new Error('Invalid subject')
      }

      // Verify jwtid (jti)
      if (options.jwtid !== undefined && payload.jti !== options.jwtid) {
        throw new Error('Invalid jwtid')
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
  private createSignature(data: string, algorithm: string): string {
    const nodeCrypto = getNodeCrypto()

    if (HMAC_ALGORITHMS[algorithm]) {
      if (typeof this.signKeyRaw !== 'string' || isPemString(this.signKeyRaw)) {
        throw new Error('HMAC signing requires a symmetric secret string (asymmetric PEM keys are forbidden)')
      }
      return nodeCrypto
        .createHmac(HMAC_ALGORITHMS[algorithm], this.signKeyRaw)
        .update(data)
        .digest('base64url')
    }

    if (RSA_ALGORITHMS[algorithm]) {
      const key = this.getAsymmetricSignKey()
      return nodeCrypto
        .createSign(RSA_ALGORITHMS[algorithm])
        .update(data)
        .sign(key, 'base64url')
    }

    const ecdsaSpec = ECDSA_ALGORITHMS[algorithm]
    if (ecdsaSpec) {
      const key = this.getAsymmetricSignKey()
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== ecdsaSpec.namedCurve) {
        throw new Error(`Key curve mismatch for ${algorithm}: expected ${ecdsaSpec.namedCurve}`)
      }
      return nodeCrypto
        .createSign(ecdsaSpec.digest)
        .update(data)
        .sign({ key, dsaEncoding: 'ieee-p1363' }, 'base64url')
    }

    if (PSS_ALGORITHMS[algorithm]) {
      const key = this.getAsymmetricSignKey()
      // RFC 7518 §3.5 mandates saltLength equal to the hash digest length
      return nodeCrypto
        .createSign(PSS_ALGORITHMS[algorithm])
        .update(data)
        .sign({
          key,
          padding: nodeCrypto.constants.RSA_PKCS1_PSS_PADDING,
          saltLength: nodeCrypto.constants.RSA_PSS_SALTLEN_DIGEST,
        }, 'base64url')
    }

    throw new Error(`Unsupported JWT algorithm: ${algorithm}`)
  }

  /**
   * Verify a cryptographic JWT signature in constant time
   */
  private verifySignature(
    data: string,
    signature: string,
    algorithm: string,
    overrideVerifyKey?: string | KeyObject,
  ): boolean {
    const nodeCrypto = getNodeCrypto()

    if (HMAC_ALGORITHMS[algorithm]) {
      const secret = overrideVerifyKey ?? this.verifyKeyRaw
      // Block asymmetric PEM public-key -> HMAC algorithm confusion attacks
      if (typeof secret !== 'string' || isPemString(secret)) {
        return false
      }
      const expectedB64 = nodeCrypto
        .createHmac(HMAC_ALGORITHMS[algorithm], secret)
        .update(data)
        .digest('base64url')
      const expectedBuf = Buffer.from(expectedB64, 'utf8')
      const actualBuf = Buffer.from(signature, 'utf8')
      return actualBuf.length === expectedBuf.length && nodeCrypto.timingSafeEqual(actualBuf, expectedBuf)
    }

    if (RSA_ALGORITHMS[algorithm]) {
      const key = this.getAsymmetricVerifyKey(overrideVerifyKey)
      return nodeCrypto
        .createVerify(RSA_ALGORITHMS[algorithm])
        .update(data)
        .verify(key, signature, 'base64url')
    }

    const ecdsaSpec = ECDSA_ALGORITHMS[algorithm]
    if (ecdsaSpec) {
      const key = this.getAsymmetricVerifyKey(overrideVerifyKey)
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== ecdsaSpec.namedCurve) {
        return false
      }
      const sigBytes = Buffer.from(signature, 'base64url')
      if (sigBytes.length !== ecdsaSpec.sigLength) {
        return false
      }
      return nodeCrypto
        .createVerify(ecdsaSpec.digest)
        .update(data)
        .verify({ key, dsaEncoding: 'ieee-p1363' }, sigBytes)
    }

    if (PSS_ALGORITHMS[algorithm]) {
      const key = this.getAsymmetricVerifyKey(overrideVerifyKey)
      // RFC 7518 §3.5 mandates saltLength equal to the hash digest length
      return nodeCrypto
        .createVerify(PSS_ALGORITHMS[algorithm])
        .update(data)
        .verify({
          key,
          padding: nodeCrypto.constants.RSA_PKCS1_PSS_PADDING,
          saltLength: nodeCrypto.constants.RSA_PSS_SALTLEN_DIGEST,
        }, signature, 'base64url')
    }

    return false
  }
}

interface StoredApiKey {
  digest: Buffer
  owner: string
  scopes: string[]
  expiresAt?: Date
}

function defaultKeyNameForSource(source: 'header' | 'query' | 'cookie'): string {
  return source === 'header' ? 'X-API-Key' : 'api_key'
}

function extractCookieFromHeader(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader)
    return null
  const pairs = cookieHeader.split(';')
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=')
    if (eqIdx === -1)
      continue
    const key = pair.slice(0, eqIdx).trim()
    if (key === name) {
      const rawVal = pair.slice(eqIdx + 1).trim()
      try {
        return decodeURIComponent(rawVal)
      }
      catch {
        return rawVal
      }
    }
  }
  return null
}

/**
 * API Key manager using peppered HMAC-SHA256 digests and constant-time comparison
 * (never stores plaintext keys in memory).
 */
export class ApiKeyManager {
  private keys: Map<string, StoredApiKey> = new Map()
  private pepper?: Buffer
  private options: Required<Pick<ApiKeyOptions, 'source' | 'keyName' | 'keyPrefix'>> & { maxKeys?: number }
  private writeCounter = 0

  constructor(options: ApiKeyOptions = {}) {
    const source = options.source ?? 'header'
    this.options = {
      source,
      keyName: options.keyName ?? defaultKeyNameForSource(source),
      keyPrefix: options.keyPrefix ?? 'bun_',
      maxKeys: options.maxKeys,
    }
  }

  private getPepper(): Buffer {
    if (!this.pepper) {
      this.pepper = getNodeCrypto().randomBytes(32)
    }
    return this.pepper
  }

  private hashKey(key: string): { hex: string, digest: Buffer } {
    const digest = getNodeCrypto().createHmac('sha256', this.getPepper()).update(key, 'utf8').digest()
    return { hex: digest.toString('hex'), digest }
  }

  private lookup(key: string): { hex: string, record: StoredApiKey } | null {
    if (!key)
      return null
    const { hex, digest } = this.hashKey(key)
    const record = this.keys.get(hex)
    if (!record)
      return null
    if (!getNodeCrypto().timingSafeEqual(digest, record.digest)) {
      return null
    }
    return { hex, record }
  }

  /**
   * Generate a new API key (plaintext is returned once; only its peppered HMAC digest is stored)
   */
  generateKey(owner: string, scopes: string[] = [], expiresIn?: number): string {
    // Opportunistic expired-key sweep so expired entries don't accumulate unboundedly
    if (++this.writeCounter % 64 === 0 || (this.options.maxKeys && this.keys.size >= this.options.maxKeys)) {
      this.cleanupExpired()
    }
    if (this.options.maxKeys && this.keys.size >= this.options.maxKeys) {
      const oldest = this.keys.keys().next().value
      if (oldest !== undefined)
        this.keys.delete(oldest)
    }

    const key = `${this.options.keyPrefix}${this.randomString(32)}`
    const { hex, digest } = this.hashKey(key)

    let expiresAt: Date | undefined
    if (expiresIn !== undefined) {
      expiresAt = expiresIn <= 0
        ? new Date(Date.now() - 1)
        : new Date(Date.now() + expiresIn * 1000)
    }

    this.keys.set(hex, {
      digest,
      owner,
      scopes: [...scopes],
      expiresAt,
    })

    return key
  }

  /**
   * Validate an API key in constant time
   */
  validateKey(key: string, requiredScopes: string[] = []): boolean {
    const found = this.lookup(key)
    if (!found)
      return false

    const { hex, record } = found
    if (record.expiresAt && record.expiresAt <= new Date()) {
      this.keys.delete(hex)
      return false
    }

    if (requiredScopes.length > 0) {
      return requiredScopes.every(scope => record.scopes.includes(scope))
    }

    return true
  }

  /**
   * Remove all expired keys from memory
   */
  cleanupExpired(): number {
    const now = new Date()
    let removed = 0
    for (const [hex, info] of this.keys) {
      if (info.expiresAt && info.expiresAt <= now) {
        this.keys.delete(hex)
        removed++
      }
    }
    return removed
  }

  /**
   * Get a defensive copy of key information
   */
  getKeyInfo(key: string): { owner: string, scopes: string[], expiresAt?: Date } | null {
    const found = this.lookup(key)
    if (!found)
      return null

    const { hex, record } = found
    if (record.expiresAt && record.expiresAt <= new Date()) {
      this.keys.delete(hex)
      return null
    }

    return {
      owner: record.owner,
      scopes: [...record.scopes],
      ...(record.expiresAt ? { expiresAt: new Date(record.expiresAt.getTime()) } : {}),
    }
  }

  /**
   * Revoke an API key
   */
  revokeKey(key: string): boolean {
    const found = this.lookup(key)
    if (!found)
      return false
    return this.keys.delete(found.hex)
  }

  /**
   * Extract API key from request based on configured source
   */
  extractFromRequest(req: EnhancedRequest): string | null {
    const { source, keyName } = this.options

    switch (source) {
      case 'header':
        return req.headers.get(keyName) || null
      case 'query':
        return new URL(req.url, 'http://localhost').searchParams.get(keyName) || null
      case 'cookie': {
        if (req.cookies) {
          if (typeof req.cookies.get === 'function') {
            const val = req.cookies.get(keyName)
            if (val)
              return val
          }
          else if (Object.hasOwn(req.cookies, keyName)) {
            const val = (req.cookies as unknown as Record<string, string>)[keyName]
            if (val)
              return val
          }
        }
        return extractCookieFromHeader(req.headers.get('Cookie'), keyName)
      }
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

const RESERVED_OAUTH_AUTH_PARAMS = new Set(['client_id', 'redirect_uri', 'response_type'])

/**
 * OAuth2 helper for authorization code flow with PKCE (RFC 7636),
 * state CSRF protection, token revocation (RFC 7009), and introspection (RFC 7662).
 */
export class OAuth2Helper {
  private config: OAuth2Config

  constructor(config: OAuth2Config) {
    this.config = config
  }

  /**
   * Generate a cryptographically random PKCE verifier and S256 challenge (RFC 7636)
   */
  static generatePKCE(byteLength: number = 32): PKCEPair {
    const nodeCrypto = getNodeCrypto()
    const codeVerifier = nodeCrypto.randomBytes(Math.max(32, byteLength)).toString('base64url')
    const codeChallenge = nodeCrypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
    return {
      codeVerifier,
      codeChallenge,
      codeChallengeMethod: 'S256',
    }
  }

  /**
   * Instance alias for `OAuth2Helper.generatePKCE()`
   */
  generatePKCE(byteLength: number = 32): PKCEPair {
    return OAuth2Helper.generatePKCE(byteLength)
  }

  /**
   * Generate a cryptographically random per-request OAuth2 `state` parameter
   */
  static generateState(byteLength: number = 32): string {
    return getNodeCrypto().randomBytes(Math.max(16, byteLength)).toString('base64url')
  }

  /**
   * Verify OAuth2 `state` in constant time
   */
  static verifyState(expectedState: string, returnedState: string | null | undefined): boolean {
    if (!expectedState || !returnedState)
      return false
    return constantTimeStringEquals(expectedState, returnedState)
  }

  generateState(byteLength: number = 32): string {
    return OAuth2Helper.generateState(byteLength)
  }

  verifyState(expectedState: string, returnedState: string | null | undefined): boolean {
    return OAuth2Helper.verifyState(expectedState, returnedState)
  }

  /**
   * Generate authorization URL for redirect (supports PKCE & per-request state;
   * rejects overriding reserved parameters `client_id`, `redirect_uri`, `response_type`).
   */
  getAuthorizationUrl(optionsOrParams: OAuth2AuthUrlOptions | Record<string, string> = {}): string {
    const url = new URL(this.config.authorizeUrl)
    url.searchParams.set('client_id', this.config.clientId)
    url.searchParams.set('redirect_uri', this.config.redirectUri)
    url.searchParams.set('response_type', 'code')

    const isStructured = 'codeChallenge' in optionsOrParams
      || 'codeChallengeMethod' in optionsOrParams
      || 'additionalParams' in optionsOrParams

    const opts = isStructured ? (optionsOrParams as OAuth2AuthUrlOptions) : null
    const extraParams = opts ? (opts.additionalParams ?? {}) : (optionsOrParams as Record<string, string>)

    const scope = opts?.scope ?? this.config.scope
    if (scope) {
      url.searchParams.set('scope', scope)
    }

    const state = opts?.state ?? this.config.state
    if (state) {
      url.searchParams.set('state', state)
    }

    if (opts?.codeChallenge) {
      url.searchParams.set('code_challenge', opts.codeChallenge)
      url.searchParams.set('code_challenge_method', opts.codeChallengeMethod ?? 'S256')
    }

    for (const [key, value] of Object.entries(extraParams)) {
      if (RESERVED_OAUTH_AUTH_PARAMS.has(key.toLowerCase())) {
        throw new Error(`Cannot override reserved OAuth2 parameter "${key}"`)
      }
      if (value !== undefined) {
        url.searchParams.set(key, value)
      }
    }

    return url.toString()
  }

  private buildEndpointAuth(params: URLSearchParams): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    }
    const mode = this.config.tokenAuthMethod
      ?? (this.config.clientSecret ? 'client_secret_post' : 'none')

    if (mode === 'client_secret_basic') {
      if (!this.config.clientSecret) {
        throw new Error('clientSecret is required for client_secret_basic authentication')
      }
      const basic = BasicAuth.encode(
        encodeURIComponent(this.config.clientId),
        encodeURIComponent(this.config.clientSecret),
      )
      headers.Authorization = basic
    }
    else if (mode === 'client_secret_post') {
      params.set('client_id', this.config.clientId)
      if (this.config.clientSecret) {
        params.set('client_secret', this.config.clientSecret)
      }
    }
    else {
      // Public PKCE client (`none`)
      params.set('client_id', this.config.clientId)
    }

    return headers
  }

  private async postTokenEndpoint(url: string, params: URLSearchParams, actionLabel: string): Promise<OAuth2TokenResponse> {
    const headers = this.buildEndpointAuth(params)
    const timeoutMs = this.config.timeoutMs ?? 10_000
    const fetchImpl = this.config.fetchFn ?? fetch

    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: params.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!response.ok) {
      throw new Error(`OAuth ${actionLabel} failed: ${response.status} ${response.statusText}`)
    }

    const data = await response.json() as Record<string, unknown>
    if (!data || typeof data !== 'object') {
      throw new Error(`OAuth ${actionLabel} returned invalid JSON payload`)
    }
    if (data.error) {
      const desc = typeof data.error_description === 'string' ? `: ${data.error_description}` : ''
      throw new Error(`OAuth ${actionLabel} error (${String(data.error)})${desc}`)
    }
    if (typeof data.access_token !== 'string' || !data.access_token) {
      throw new Error(`OAuth ${actionLabel} response missing access_token`)
    }

    return data as OAuth2TokenResponse
  }

  /**
   * Exchange authorization code for access token (with optional PKCE `codeVerifier`)
   */
  async exchangeCodeForToken(
    code: string,
    options: { codeVerifier?: string } = {},
  ): Promise<OAuth2TokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.config.redirectUri,
    })
    if (options.codeVerifier) {
      params.set('code_verifier', options.codeVerifier)
    }

    return this.postTokenEndpoint(this.config.tokenUrl, params, 'token exchange')
  }

  /**
   * Refresh an access token using a refresh token
   */
  async refreshToken(refreshToken: string, options: { scope?: string } = {}): Promise<OAuth2TokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    })
    if (options.scope) {
      params.set('scope', options.scope)
    }

    return this.postTokenEndpoint(this.config.tokenUrl, params, 'token refresh')
  }

  /**
   * Revoke an access or refresh token (RFC 7009)
   */
  async revokeToken(
    token: string,
    options: { tokenTypeHint?: 'access_token' | 'refresh_token', revocationUrl?: string } = {},
  ): Promise<void> {
    const url = options.revocationUrl ?? this.config.revocationUrl
    if (!url) {
      throw new Error('OAuth2 revocationUrl is not configured')
    }
    const params = new URLSearchParams({ token })
    if (options.tokenTypeHint) {
      params.set('token_type_hint', options.tokenTypeHint)
    }
    const headers = this.buildEndpointAuth(params)
    const timeoutMs = this.config.timeoutMs ?? 10_000
    const fetchImpl = this.config.fetchFn ?? fetch

    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: params.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!response.ok) {
      throw new Error(`OAuth token revocation failed: ${response.status} ${response.statusText}`)
    }
  }

  /**
   * Introspect an access or refresh token (RFC 7662)
   */
  async introspectToken(
    token: string,
    options: { tokenTypeHint?: 'access_token' | 'refresh_token', introspectionUrl?: string } = {},
  ): Promise<OAuth2IntrospectionResponse> {
    const url = options.introspectionUrl ?? this.config.introspectionUrl
    if (!url) {
      throw new Error('OAuth2 introspectionUrl is not configured')
    }
    const params = new URLSearchParams({ token })
    if (options.tokenTypeHint) {
      params.set('token_type_hint', options.tokenTypeHint)
    }
    const headers = this.buildEndpointAuth(params)
    const timeoutMs = this.config.timeoutMs ?? 10_000
    const fetchImpl = this.config.fetchFn ?? fetch

    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: params.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!response.ok) {
      throw new Error(`OAuth token introspection failed: ${response.status} ${response.statusText}`)
    }

    const data = await response.json() as OAuth2IntrospectionResponse
    if (!data || typeof data.active !== 'boolean') {
      throw new Error('OAuth token introspection response missing boolean active field')
    }
    return data
  }
}

/**
 * HTTP Basic Authentication helper (RFC 7617) with constant-time verification
 */
export const BasicAuth = {
  encode(username: string, password: string): string {
    return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
  },

  decode(headerValue: string | null | undefined): { username: string, password: string } | null {
    if (!headerValue)
      return null
    const match = headerValue.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i)
    if (!match)
      return null
    try {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8')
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
  },

  verify(
    headerValue: string | null | undefined,
    expectedUsername: string,
    expectedPassword: string,
  ): boolean {
    const parsed = BasicAuth.decode(headerValue)
    if (!parsed)
      return false
    // Evaluate both comparisons unconditionally to prevent timing oracles
    const userOk = constantTimeStringEquals(parsed.username, expectedUsername)
    const passOk = constantTimeStringEquals(parsed.password, expectedPassword)
    return userOk && passOk
  },

  challenge(realm: string = 'Restricted'): string {
    const safeRealm = realm.replace(/[\r\n"\\]/g, '')
    return `Basic realm="${safeRealm}", charset="UTF-8"`
  },
}

/**
 * Authentication helpers namespace
 */
const Auth: {
  JWT: typeof JWT
  ApiKeyManager: typeof ApiKeyManager
  OAuth2Helper: typeof OAuth2Helper
  BasicAuth: typeof BasicAuth
  createJWKSResolver: typeof createJWKSResolver
} = {
  JWT,
  ApiKeyManager,
  OAuth2Helper,
  BasicAuth,
  createJWKSResolver,
}

export default Auth
