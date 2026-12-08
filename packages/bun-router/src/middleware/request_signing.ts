/**
 * Request Signing Middleware
 *
 * Provides HMAC-based request signature verification for secure API authentication.
 * Supports multiple algorithms, timestamp validation, and replay attack prevention.
 */

import type { EnhancedRequest, Middleware, NextFunction } from '../types'
import { getNodeCrypto } from '../crypto'
import { BodyTooLargeError, readBoundedText } from '../request/bounded-body'

const DEFAULT_SIGNED_PARTS: SignedPart[] = ['method', 'path', 'query', 'timestamp', 'body']
const DEFAULT_MAX_SIGNING_BODY_SIZE = 10 * 1024 * 1024 // 10 MiB

export type SignatureAlgorithm = 'sha256' | 'sha384' | 'sha512'

export interface RequestSigningOptions {
  /**
   * Secret key(s) for HMAC verification.
   * Can be a single key or a function that returns the key based on key ID.
   */
  secret: string | ((_keyId: string) => string | Promise<string | null> | null)

  /**
   * HMAC algorithm to use
   * @default 'sha256'
   */
  algorithm?: SignatureAlgorithm

  /**
   * Header name containing the signature
   * @default 'X-Signature'
   */
  signatureHeader?: string

  /**
   * Header name containing the timestamp
   * @default 'X-Timestamp'
   */
  timestampHeader?: string

  /**
   * Header name containing the key ID (for multi-key setups)
   * @default 'X-Key-Id'
   */
  keyIdHeader?: string

  /**
   * Header name containing the nonce (for replay protection)
   * @default 'X-Nonce'
   */
  nonceHeader?: string

  /**
   * Maximum age of request in seconds (timestamp validation)
   * @default 300 (5 minutes)
   */
  maxAge?: number

  /**
   * Whether to require timestamp validation
   * @default true
   */
  requireTimestamp?: boolean

  /**
   * Whether to require nonce for replay protection
   * @default false
   */
  requireNonce?: boolean

  /**
   * Custom function to check if nonce has been used (for replay protection)
   */
  nonceStore?: NonceStore

  /**
   * Parts of the request to include in signature
   * @default ['method', 'path', 'timestamp', 'body']
   */
  signedParts?: SignedPart[]

  /**
   * Custom function to build the string to sign
   */
  stringToSign?: (req: EnhancedRequest, timestamp: string, nonce?: string) => Promise<string> | string

  /**
   * Custom error handler
   */
  onError?: (error: SignatureError, req: EnhancedRequest) => Response | Promise<Response>

  /**
   * Skip signature verification for certain paths
   */
  exclude?: string[] | ((_req: EnhancedRequest) => boolean)

  /**
   * Additional headers to include in signature
   */
  signedHeaders?: string[]

  /**
   * Signature encoding format
   * @default 'hex'
   */
  encoding?: 'hex' | 'base64'

  /**
   * Maximum request body bytes buffered for signature verification.
   * @default 10485760 (10 MiB)
   */
  maxBodySize?: number
}

export type SignedPart = 'method' | 'path' | 'query' | 'timestamp' | 'body' | 'nonce' | 'headers'

export interface NonceStore {
  /**
   * Check if nonce exists (has been used)
   */
  has: (nonce: string) => Promise<boolean> | boolean

  /**
   * Store a nonce
   */
  set: (nonce: string, expiry?: number) => Promise<void> | void

  /**
   * Atomically claim a nonce if absent. Returns true if claimed, false if already seen.
   */
  addIfAbsent?: (nonce: string, expiry?: number) => Promise<boolean> | boolean
}

export type SignatureErrorCode =
  | 'MISSING_SIGNATURE'
  | 'MISSING_TIMESTAMP'
  | 'MISSING_NONCE'
  | 'MISSING_KEY_ID'
  | 'INVALID_KEY'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED_TIMESTAMP'
  | 'FUTURE_TIMESTAMP'
  | 'NONCE_REUSED'
  | 'SIGNATURE_MISMATCH'

export class SignatureError extends Error {
  public readonly code: SignatureErrorCode
  public readonly statusCode: number

  constructor(code: SignatureErrorCode, message: string, statusCode: number = 401) {
    super(message)
    this.name = 'SignatureError'
    this.code = code
    this.statusCode = statusCode
  }
}

/**
 * In-memory nonce store with automatic expiry
 */
export class InMemoryNonceStore implements NonceStore {
  private nonces = new Map<string, number>()
  private cleanupInterval: ReturnType<typeof setInterval> | null = null

  constructor(cleanupIntervalMs: number = 60000) {
    this.cleanupInterval = setInterval(() => this.cleanup(), cleanupIntervalMs)
    // Background housekeeping must not keep the process alive
    this.cleanupInterval.unref?.()
  }

  has(nonce: string): boolean {
    const expiry = this.nonces.get(nonce)
    if (expiry === undefined)
      return false
    if (Date.now() > expiry) {
      this.nonces.delete(nonce)
      return false
    }
    return true
  }

  set(nonce: string, expirySeconds: number = 300): void {
    this.nonces.set(nonce, Date.now() + expirySeconds * 1000)
  }

  addIfAbsent(nonce: string, expirySeconds: number = 300): boolean {
    if (this.has(nonce)) {
      return false
    }
    this.set(nonce, expirySeconds)
    return true
  }

  private cleanup(): void {
    const now = Date.now()
    for (const [nonce, expiry] of this.nonces.entries()) {
      if (now > expiry) {
        this.nonces.delete(nonce)
      }
    }
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }
    this.nonces.clear()
  }
}

/**
 * Request Signing Middleware
 */
export default class RequestSigning implements Middleware {
  private options: Required<Omit<RequestSigningOptions, 'onError' | 'exclude' | 'nonceStore' | 'stringToSign'>> & {
    onError?: RequestSigningOptions['onError']
    exclude?: RequestSigningOptions['exclude']
    nonceStore?: NonceStore
    stringToSign?: RequestSigningOptions['stringToSign']
  }

  constructor(options: RequestSigningOptions) {
    const requireNonce = options.requireNonce ?? false
    let signedParts = options.signedParts ? [...options.signedParts] : [...DEFAULT_SIGNED_PARTS]
    if (requireNonce && !options.signedParts && !signedParts.includes('nonce')) {
      signedParts = [...signedParts, 'nonce']
    }

    this.options = {
      secret: options.secret,
      algorithm: options.algorithm ?? 'sha256',
      signatureHeader: options.signatureHeader ?? 'X-Signature',
      timestampHeader: options.timestampHeader ?? 'X-Timestamp',
      keyIdHeader: options.keyIdHeader ?? 'X-Key-Id',
      nonceHeader: options.nonceHeader ?? 'X-Nonce',
      maxAge: options.maxAge ?? 300,
      requireTimestamp: options.requireTimestamp ?? true,
      requireNonce,
      signedParts,
      signedHeaders: options.signedHeaders ?? [],
      encoding: options.encoding ?? 'hex',
      onError: options.onError,
      exclude: options.exclude,
      nonceStore: options.nonceStore,
      stringToSign: options.stringToSign,
      maxBodySize: options.maxBodySize ?? DEFAULT_MAX_SIGNING_BODY_SIZE,
    } as any
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response | null> {
    // Check exclusions
    if (this.shouldSkip(req)) {
      return next()
    }

    try {
      await this.verifySignature(req)
      return next()
    }
    catch (error) {
      if (error instanceof SignatureError) {
        if (this.options.onError) {
          return this.options.onError(error, req)
        }
        return this.defaultErrorResponse(error)
      }
      throw error
    }
  }

  private shouldSkip(req: EnhancedRequest): boolean {
    if (!this.options.exclude)
      return false

    if (typeof this.options.exclude === 'function') {
      return this.options.exclude(req)
    }

    // Normalize path before checking exclusions to prevent /public/../secret bypasses
    const url = new URL(req.url)
    let normalizedPath = url.pathname
    try {
      normalizedPath = decodeURIComponent(url.pathname)
    }
    catch {
      return false
    }
    if (normalizedPath.includes('..') || normalizedPath.includes('\0') || normalizedPath.includes('\\')) {
      return false
    }
    return this.options.exclude.some(path =>
      normalizedPath === path || normalizedPath.startsWith(`${path}/`),
    )
  }

  private async verifySignature(req: EnhancedRequest): Promise<void> {
    // Get signature from header
    const signature = req.headers.get(this.options.signatureHeader)
    if (!signature) {
      throw new SignatureError('MISSING_SIGNATURE', `Missing ${this.options.signatureHeader} header`)
    }

    // Get and validate timestamp
    const timestamp = req.headers.get(this.options.timestampHeader)
    if (this.options.requireTimestamp) {
      if (!timestamp) {
        throw new SignatureError('MISSING_TIMESTAMP', `Missing ${this.options.timestampHeader} header`)
      }
      this.validateTimestamp(timestamp)
    }

    // Get and pre-validate nonce presence
    const nonce = req.headers.get(this.options.nonceHeader)
    if (this.options.requireNonce) {
      if (!nonce) {
        throw new SignatureError('MISSING_NONCE', `Missing ${this.options.nonceHeader} header`)
      }
      await this.validateNonce(nonce)
    }

    // Get secret key
    const secret = await this.getSecret(req)
    if (!secret) {
      throw new SignatureError('INVALID_KEY', 'Invalid or missing API key')
    }

    // Build string to sign
    const stringToSign = await this.buildStringToSign(req, timestamp || '', nonce || undefined)

    // Calculate expected signature
    const expectedSignature = await this.calculateSignature(stringToSign, secret)

    // Compare signatures (timing-safe)
    if (!this.timingSafeEqual(signature, expectedSignature)) {
      throw new SignatureError('SIGNATURE_MISMATCH', 'Invalid signature')
    }

    // Atomically claim nonce AFTER signature verification with TTL covering maxAge + future clock skew
    if (this.options.requireNonce && nonce && this.options.nonceStore) {
      const nonceTtlSeconds = this.options.maxAge + 60
      if (typeof this.options.nonceStore.addIfAbsent === 'function') {
        const claimed = await this.options.nonceStore.addIfAbsent(nonce, nonceTtlSeconds)
        if (!claimed) {
          throw new SignatureError('NONCE_REUSED', 'Nonce has already been used (possible replay attack)')
        }
      }
      else {
        const alreadyUsed = await this.options.nonceStore.has(nonce)
        if (alreadyUsed) {
          throw new SignatureError('NONCE_REUSED', 'Nonce has already been used (possible replay attack)')
        }
        await this.options.nonceStore.set(nonce, nonceTtlSeconds)
      }
    }
  }

  private async getSecret(req: EnhancedRequest): Promise<string | null> {
    if (typeof this.options.secret === 'string') {
      return this.options.secret
    }

    const keyId = req.headers.get(this.options.keyIdHeader)
    if (!keyId) {
      throw new SignatureError('MISSING_KEY_ID', `Missing ${this.options.keyIdHeader} header`)
    }

    return this.options.secret(keyId)
  }

  private validateTimestamp(timestamp: string): void {
    if (!/^\d+$/.test(timestamp)) {
      throw new SignatureError('EXPIRED_TIMESTAMP', 'Invalid timestamp format')
    }

    const requestTime = Number.parseInt(timestamp, 10)
    if (!Number.isSafeInteger(requestTime)) {
      throw new SignatureError('EXPIRED_TIMESTAMP', 'Invalid timestamp format')
    }

    const now = Math.floor(Date.now() / 1000)
    const age = now - requestTime

    if (age > this.options.maxAge) {
      throw new SignatureError('EXPIRED_TIMESTAMP', `Request timestamp expired (${age}s old, max ${this.options.maxAge}s)`)
    }

    // Check for future timestamps (with small tolerance)
    if (age < -30) {
      throw new SignatureError('FUTURE_TIMESTAMP', 'Request timestamp is in the future')
    }
  }

  private async validateNonce(nonce: string): Promise<void> {
    if (!this.options.nonceStore) {
      return
    }

    const exists = await this.options.nonceStore.has(nonce)
    if (exists) {
      throw new SignatureError('NONCE_REUSED', 'Nonce has already been used (possible replay attack)')
    }
  }

  private async buildStringToSign(req: EnhancedRequest, timestamp: string, nonce?: string): Promise<string> {
    // Use custom string builder if provided
    if (this.options.stringToSign) {
      return this.options.stringToSign(req, timestamp, nonce)
    }

    const url = new URL(req.url)
    const parts: string[] = []

    for (const part of this.options.signedParts) {
      switch (part) {
        case 'method':
          parts.push(req.method.toUpperCase())
          break
        case 'path':
          parts.push(url.pathname)
          break
        case 'query':
          parts.push(url.search)
          break
        case 'timestamp':
          parts.push(timestamp)
          break
        case 'nonce':
          parts.push(nonce ?? '')
          break
        case 'body':
          if (req.body) {
            const maxBodySize = (this.options as any).maxBodySize ?? DEFAULT_MAX_SIGNING_BODY_SIZE
            try {
              const body = await readBoundedText(req, maxBodySize)
              parts.push(body)
            }
            catch (err) {
              if (err instanceof BodyTooLargeError) {
                throw new SignatureError('INVALID_SIGNATURE', 'Request body exceeds maximum signing size', 413)
              }
              throw err
            }
          }
          else {
            parts.push('')
          }
          break
        case 'headers':
          for (const header of this.options.signedHeaders) {
            const value = req.headers.get(header) ?? ''
            parts.push(`${header.toLowerCase()}:${value}`)
          }
          break
      }
    }

    return parts.join('\n')
  }

  private async calculateSignature(data: string, secret: string): Promise<string> {
    return getNodeCrypto()
      .createHmac(this.options.algorithm, secret)
      .update(data)
      .digest(this.options.encoding)
  }

  private timingSafeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8')
    const bufB = Buffer.from(b, 'utf8')
    if (bufA.length !== bufB.length) {
      return false
    }
    return getNodeCrypto().timingSafeEqual(bufA, bufB)
  }

  private defaultErrorResponse(error: SignatureError): Response {
    return new Response(
      JSON.stringify({
        error: {
          code: error.code,
          message: error.message,
        },
      }),
      {
        status: error.statusCode,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `HMAC-${this.options.algorithm.toUpperCase()}`,
        },
      },
    )
  }
}

/**
 * Factory function to create request signing middleware
 */
export function requestSigning(options: RequestSigningOptions): RequestSigning {
  return new RequestSigning(options)
}

/**
 * Helper to sign a request (for clients)
 */
export async function signRequest(
  request: Request,
  secret: string,
  options: {
    algorithm?: SignatureAlgorithm
    signedParts?: SignedPart[]
    signedHeaders?: string[]
    signatureHeader?: string
    timestampHeader?: string
    nonceHeader?: string
    keyId?: string
    keyIdHeader?: string
    encoding?: 'hex' | 'base64'
  } = {},
): Promise<Request> {
  const {
    algorithm = 'sha256',
    signedParts = [...DEFAULT_SIGNED_PARTS],
    signedHeaders = [],
    signatureHeader = 'X-Signature',
    timestampHeader = 'X-Timestamp',
    nonceHeader = 'X-Nonce',
    keyId,
    keyIdHeader = 'X-Key-Id',
    encoding = 'hex',
  } = options

  const timestamp = Math.floor(Date.now() / 1000).toString()
  const nonce = crypto.randomUUID()

  const url = new URL(request.url)
  const parts: string[] = []

  for (const part of signedParts) {
    switch (part) {
      case 'method':
        parts.push(request.method.toUpperCase())
        break
      case 'path':
        parts.push(url.pathname)
        break
      case 'query':
        parts.push(url.search)
        break
      case 'timestamp':
        parts.push(timestamp)
        break
      case 'nonce':
        parts.push(nonce)
        break
      case 'body':
        if (request.body) {
          const body = await request.clone().text()
          parts.push(body)
        }
        else {
          parts.push('')
        }
        break
      case 'headers':
        for (const header of signedHeaders) {
          const value = request.headers.get(header) ?? ''
          parts.push(`${header.toLowerCase()}:${value}`)
        }
        break
    }
  }

  const stringToSign = parts.join('\n')

  // Calculate signature using native HMAC
  const signature = getNodeCrypto()
    .createHmac(algorithm, secret)
    .update(stringToSign)
    .digest(encoding)

  // Create new request with signature headers
  const headers = new Headers(request.headers)
  headers.set(signatureHeader, signature)
  headers.set(timestampHeader, timestamp)
  headers.set(nonceHeader, nonce)

  if (keyId) {
    headers.set(keyIdHeader, keyId)
  }

  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    redirect: request.redirect,
    integrity: request.integrity,
    signal: request.signal,
  })
}

/**
 * Verify a signature (utility function)
 */
export async function verifySignature(
  stringToSign: string,
  signature: string,
  secret: string,
  algorithm: SignatureAlgorithm = 'sha256',
  encoding: 'hex' | 'base64' = 'hex',
): Promise<boolean> {
  const expectedSignature = getNodeCrypto()
    .createHmac(algorithm, secret)
    .update(stringToSign)
    .digest(encoding)

  const bufA = Buffer.from(signature, 'utf8')
  const bufB = Buffer.from(expectedSignature, 'utf8')
  if (bufA.length !== bufB.length) {
    return false
  }
  return getNodeCrypto().timingSafeEqual(bufA, bufB)
}
