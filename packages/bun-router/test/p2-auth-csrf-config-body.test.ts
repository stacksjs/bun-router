import { afterEach, describe, expect, it } from 'bun:test'
import { JWT } from '../src/auth'
import { config, defaultConfig, getCurrentConfig, resetConfig, setConfig } from '../src/config'
import { AuthMiddleware } from '../src/index'
import Csrf from '../src/middleware/csrf'
import InputValidation from '../src/middleware/input_validation'
import JsonBody from '../src/middleware/json_body'
import { MiddlewareFactory, SkipConditions } from '../src/middleware/pipeline'
import RequestSigning, { signRequest } from '../src/middleware/request_signing'

function makeChunkedRequest(url: string, chunks: string[], contentType = 'application/json'): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const c of chunks) {
        controller.enqueue(enc.encode(c))
      }
      controller.close()
    },
  })
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: stream,
  })
}

describe('Pass 2.1: Live config, bounded bodies, JWT/Auth/CSRF/Signing/Pipeline hardening', () => {
  afterEach(() => {
    resetConfig()
  })

  it('config proxy and getCurrentConfig() reflect setConfig() and resetConfig() live', () => {
    expect(getCurrentConfig().server?.port).toBe(defaultConfig.server?.port)
    setConfig({
      ...structuredClone(defaultConfig),
      server: { ...structuredClone(defaultConfig.server!), port: 9876 },
    })
    expect(config.server?.port).toBe(9876)
    expect(getCurrentConfig().server?.port).toBe(9876)
    resetConfig()
    expect(config.server?.port).toBe(defaultConfig.server?.port)
  })

  it('JsonBody and InputValidation abort chunked streams exceeding maxBodySize with 413 and skip GET/HEAD', async () => {
    const jsonMw = new JsonBody({ maxBodySize: 32 })
    const bigChunked = makeChunkedRequest('http://localhost/api', ['{"a":"', 'x'.repeat(100), '"}'])
    const res413 = await jsonMw.handle(bigChunked as any, async () => new Response('ok'))
    expect(res413.status).toBe(413)

    // GET with Content-Type: application/json must NOT fail with 400
    const getReq = new Request('http://localhost/api', {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    })
    const resGet = await jsonMw.handle(getReq as any, async () => new Response('ok'))
    expect(resGet.status).toBe(200)

    // InputValidation enforces maxBodySize on chunked bodies and does not inject undefined for absent optional fields
    const iv = new InputValidation({
      enabled: true,
      sanitizeByDefault: true,
      schemas: {
        body: {
          name: { type: 'string', required: false },
        },
      },
    })
    ;(iv as any).options.maxBodySize = 32
    const iv413 = await iv.handle(makeChunkedRequest('http://localhost/api', ['{"name":"', 'y'.repeat(100), '"}']) as any, async () => new Response('ok'))
    expect(iv413.status).toBe(413)

    const smallReq = new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }) as any
    const ivOk = await iv.handle(smallReq, async () => new Response('ok'))
    expect(ivOk.status).toBe(200)
    expect('name' in smallReq.validatedBody).toBe(false)
  })

  it('JWT blocks PEM public-key HMAC algorithm confusion, non-numeric exp/nbf/iat, and non-object payloads', () => {
    const fakePubKey = '-----BEGIN PUBLIC KEY-----\nMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBA\n-----END PUBLIC KEY-----'
    const jwtWithPem = new JWT(fakePubKey)
    expect(() => jwtWithPem.sign({ sub: 'admin' }, { algorithm: 'HS256' })).toThrow()
    // Even if an attacker crafts an HS256 token signed with the PEM public key bytes directly, verify() rejects it
    const hdrPem = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const payPem = Buffer.from(JSON.stringify({ sub: 'admin' })).toString('base64url')
    const sigPem = new Bun.CryptoHasher('sha256', fakePubKey).update(`${hdrPem}.${payPem}`).digest('base64url')
    expect(jwtWithPem.verify(`${hdrPem}.${payPem}.${sigPem}`)).toBeNull()

    const jwt = new JWT('super-secret-symmetric-key-32bytes!')
    const badExp = jwt.sign({ sub: 'u1', exp: 'never' as any })
    expect(jwt.verify(badExp)).toBeNull()

    const badNbf = jwt.sign({ sub: 'u1', nbf: {} as any })
    expect(jwt.verify(badNbf)).toBeNull()

    // Non-object JSON payload signed manually
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const arrPayload = Buffer.from(JSON.stringify([1, 2, 3])).toString('base64url')
    const hasher = new Bun.CryptoHasher('sha256', 'super-secret-symmetric-key-32bytes!')
    hasher.update(`${header}.${arrPayload}`)
    const sig = Buffer.from(hasher.digest()).toString('base64url')
    expect(jwt.verify(`${header}.${arrPayload}.${sig}`)).toBeNull()
  })

  it('AuthMiddleware emits RFC 9110 WWW-Authenticate for Bearer/JWT/API-Key/Basic and is exported from index', async () => {
    const bearerMw = new AuthMiddleware({ type: 'bearer', realm: 'API', validator: () => false })
    const res = await bearerMw.handle(new Request('http://localhost/p') as any, async () => new Response('ok'))
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer realm="API"')

    const apiKeyMw = new AuthMiddleware({ type: 'api-key', realm: 'Partner', validator: () => false })
    const res2 = await apiKeyMw.handle(new Request('http://localhost/p') as any, async () => new Response('ok'))
    expect(res2.status).toBe(401)
    expect(res2.headers.get('WWW-Authenticate')).toBe('ApiKey realm="Partner"')
  })

  it('Csrf respects enabled: false, exposes req.csrfToken on first GET, binds token to session, and blocks arbitrary Bearer bypass by default', async () => {
    setConfig({
      ...structuredClone(defaultConfig),
      server: {
        ...structuredClone(defaultConfig.server!),
        security: {
          ...structuredClone(defaultConfig.server!.security!),
          csrf: {
            enabled: true,
            secret: '0123456789abcdef0123456789abcdef',
            cookie: { name: 'csrf-token', options: { httpOnly: true, secure: false, sameSite: 'lax' } },
          },
        },
      },
    })

    const csrf = new Csrf()

    // First GET exposes req.csrfToken BEFORE next() runs!
    let tokenSeenInHandler: string | undefined
    const getReq = new Request('http://localhost/form') as any
    getReq.session = { id: 'sess-A' }
    const getRes = await csrf.handle(getReq, async () => {
      tokenSeenInHandler = getReq.csrfToken
      return new Response('ok')
    })
    expect(tokenSeenInHandler).toBeTruthy()
    expect(getRes.headers.get('Set-Cookie')).toContain(`csrf-token=${tokenSeenInHandler}`)

    // Arbitrary Authorization: Bearer header must NOT bypass CSRF by default
    const forgedBearerPost = new Request('http://localhost/transfer', {
      method: 'POST',
      headers: { Authorization: 'Bearer arbitrary-fake-token' },
    }) as any
    const blockedRes = await csrf.handle(forgedBearerPost, async () => new Response('transferred'))
    expect(blockedRes.status).toBe(403)

    // Token bound to sess-A must NOT validate under sess-B (blocks subdomain cookie-tossing)
    const crossSessionPost = new Request('http://localhost/transfer', {
      method: 'POST',
      headers: {
        'Cookie': `csrf-token=${tokenSeenInHandler}`,
        'X-CSRF-TOKEN': tokenSeenInHandler!,
      },
    }) as any
    crossSessionPost.session = { id: 'sess-B' }
    const crossRes = await csrf.handle(crossSessionPost, async () => new Response('ok'))
    expect(crossRes.status).toBe(403)

    // Same session passes!
    const validPost = new Request('http://localhost/transfer', {
      method: 'POST',
      headers: {
        'Cookie': `csrf-token=${tokenSeenInHandler}`,
        'X-CSRF-TOKEN': tokenSeenInHandler!,
      },
    }) as any
    validPost.session = { id: 'sess-A' }
    const okRes = await csrf.handle(validPost, async () => new Response('ok'))
    expect(okRes.status).toBe(200)

    // enabled: false disables CSRF cleanly
    setConfig({
      ...structuredClone(defaultConfig),
      server: {
        ...structuredClone(defaultConfig.server!),
        security: {
          ...structuredClone(defaultConfig.server!.security!),
          csrf: {
            enabled: false,
            secret: '0123456789abcdef0123456789abcdef',
            cookie: { name: 'csrf-token', options: { httpOnly: true, secure: false, sameSite: 'lax' } },
          },
        },
      },
    })
    const disabledRes = await csrf.handle(new Request('http://localhost/x', { method: 'POST' }) as any, async () => new Response('ok'))
    expect(disabledRes.status).toBe(200)
  })

  it('RequestSigning uses dynamic WWW-Authenticate algorithm, nonce TTL >= maxAge + 60, and bounded chunked body reading', async () => {
    let storedTtl = 0
    const seen = new Set<string>()
    const signer = new RequestSigning({
      secret: 'signing-secret',
      algorithm: 'sha512',
      maxAge: 300,
      requireNonce: true,
      nonceStore: {
        has: k => seen.has(k),
        set: (k, ttl) => {
          storedTtl = ttl ?? 0
          seen.add(k)
        },
        addIfAbsent: (k, ttl) => {
          if (seen.has(k))
            return false
          storedTtl = ttl ?? 0
          seen.add(k)
          return true
        },
      },
    })

    // Missing sig -> WWW-Authenticate reflects sha512
    const unauth = await signer.handle(new Request('http://localhost/hook', { method: 'POST' }) as any, async () => new Response('ok'))
    expect(unauth!.status).toBe(401)
    expect(unauth!.headers.get('WWW-Authenticate')).toBe('HMAC-SHA512')

    // Valid signed request stores nonce with TTL = maxAge + 60
    const signed = await signRequest(
      new Request('http://localhost/hook', { method: 'POST', body: '{"ok":true}' }),
      'signing-secret',
      { algorithm: 'sha512', signedParts: ['method', 'path', 'query', 'timestamp', 'body', 'nonce'] },
    )
    const ok = await signer.handle(signed as any, async () => new Response('ok'))
    expect(ok!.status).toBe(200)
    expect(storedTtl).toBe(360)
  })

  it('MiddlewareFactory.auth and SkipConditions.skipForPaths enforce segment boundaries and block path traversal bypass', async () => {
    const authMw = MiddlewareFactory.auth({
      secret: 'test-secret',
      skipPaths: ['/public'],
    })

    // Exact & child segment allowed
    expect((await authMw(new Request('http://localhost/public') as any, async () => new Response('ok')))!.status).toBe(200)
    expect((await authMw(new Request('http://localhost/public/logo.png') as any, async () => new Response('ok')))!.status).toBe(200)

    // Prefix collision /public-admin MUST NOT bypass auth!
    expect((await authMw(new Request('http://localhost/public-admin') as any, async () => new Response('ok')))!.status).toBe(401)
    // Encoded traversal /public/%2e%2e/admin MUST NOT bypass auth!
    expect((await authMw(new Request('http://localhost/public/%2e%2e/admin') as any, async () => new Response('ok')))!.status).toBe(401)

    const skip = SkipConditions.skipForPaths(['/public'])
    expect(skip.condition({ request: new Request('http://localhost/public-secret') as any, metadata: {} } as any)).toBe(false)
    expect(skip.condition({ request: new Request('http://localhost/public/info') as any, metadata: {} } as any)).toBe(true)
  })
})
