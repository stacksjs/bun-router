import { describe, expect, test } from 'bun:test'
import DDoSProtection from '../src/middleware/ddos_protection'
import InputValidation from '../src/middleware/input_validation'
import JsonBody from '../src/middleware/json_body'
import { MiddlewarePipeline, SkipConditions, withMiddlewareDependencies } from '../src/middleware/pipeline'
import RateLimit from '../src/middleware/rate_limit'
import RequestId from '../src/middleware/request_id'
import RequestSigning, { InMemoryNonceStore, signRequest } from '../src/middleware/request_signing'

describe('Middleware hardening & regression guards', () => {
  test('RateLimit invokes downstream next() only once when handler throws', async () => {
    const rl = new RateLimit({ maxRequests: 10, windowMs: 60000 })
    let calls = 0
    const req = new Request('http://localhost/pay', { method: 'POST' }) as any
    await expect(
      rl.handle(req, async () => {
        calls++
        throw new Error('payment failed')
      }),
    ).rejects.toThrow('payment failed')
    expect(calls).toBe(1)
  })

  test('DDoSProtection does not extend blockExpires on retries and clamps skipped counts', async () => {
    const ddos = new DDoSProtection({
      burstLimit: 2,
      maxRequestsPerMinute: 10,
      blockDuration: 5000,
    })
    try {
      const mkReq = () => new Request('http://localhost/test') as any
      expect((await ddos.handle(mkReq(), async () => new Response('ok'))).status).toBe(200)
      expect((await ddos.handle(mkReq(), async () => new Response('ok'))).status).toBe(200)
      const blocked1 = await ddos.handle(mkReq(), async () => new Response('ok'))
      expect(blocked1.status).toBe(429)
      const reset1 = Number(blocked1.headers.get('X-RateLimit-Reset'))

      await new Promise(r => setTimeout(r, 1100))
      const blocked2 = await ddos.handle(mkReq(), async () => new Response('ok'))
      expect(blocked2.status).toBe(429)
      const reset2 = Number(blocked2.headers.get('X-RateLimit-Reset'))
      // Retry must NOT push reset time forward
      expect(reset2).toBeLessThanOrEqual(reset1)
    }
    finally {
      ddos.destroy()
    }
  })

  test('RequestSigning protects query parameters, validates numeric timestamps, and signs nonces', async () => {
    const secret = 'signing-secret-xyz'
    const nonceStore = new InMemoryNonceStore(60000)
    try {
      const signer = new RequestSigning({ secret })
      const signed = await signRequest(new Request('http://localhost/transfer?amount=10'), secret)

      // Tampering with query parameter invalidates the signature
      const tampered = new Request('http://localhost/transfer?amount=999999', {
        headers: signed.headers,
      }) as any
      const tamperedRes = await signer.handle(tampered, async () => new Response('ok'))
      expect(tamperedRes?.status).toBe(401)

      // Trailing garbage on timestamp rejected
      const badTsHeaders = new Headers(signed.headers)
      badTsHeaders.set('X-Timestamp', `${Math.floor(Date.now() / 1000)}abc`)
      const badTsRes = await signer.handle(
        new Request('http://localhost/transfer?amount=10', { headers: badTsHeaders }) as any,
        async () => new Response('ok'),
      )
      expect(badTsRes?.status).toBe(401)

      // With requireNonce: true, nonce is signed so swapping X-Nonce fails
      const replayProtected = new RequestSigning({ secret, requireNonce: true, nonceStore })
      const signedWithNonce = await signRequest(new Request('http://localhost/once'), secret, {
        signedParts: ['method', 'path', 'query', 'timestamp', 'body', 'nonce'],
      })
      const swappedHeaders = new Headers(signedWithNonce.headers)
      swappedHeaders.set('X-Nonce', 'brand-new-nonce')
      const swappedRes = await replayProtected.handle(
        new Request('http://localhost/once', { headers: swappedHeaders }) as any,
        async () => new Response('ok'),
      )
      expect(swappedRes?.status).toBe(401)

      // First valid request passes, second replay fails
      expect((await replayProtected.handle(signedWithNonce.clone() as any, async () => new Response('ok')))?.status).toBe(200)
      expect((await replayProtected.handle(signedWithNonce.clone() as any, async () => new Response('ok')))?.status).toBe(401)
    }
    finally {
      nonceStore.destroy()
    }
  })

  test('InputValidation clones body, rejects non-string emails/javascript URLs, and honors sanitize: false', async () => {
    const validator = new InputValidation({
      sanitizeByDefault: true,
      schemas: {
        body: {
          email: { type: 'email', required: true },
          website: { type: 'url', required: true },
          password: { type: 'string', required: true, sanitize: false },
          profile: {
            bio: { type: 'string', required: true },
          },
        },
      },
    })

    // Non-string email & javascript: URL & missing nested required field must fail
    const badReq = new Request('http://localhost/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: { $ne: '' }, website: 'javascript:alert(1)', password: 'a<b>c' }),
    }) as any
    const badRes = await validator.handle(badReq, async () => new Response('ok'))
    expect(badRes.status).toBe(400)
    const errJson = await badRes.json() as any
    const fields = errJson.errors.map((e: any) => e.field)
    expect(fields).toContain('email')
    expect(fields).toContain('website')
    expect(fields).toContain('profile.bio')

    // Valid body: downstream handler can STILL read req.json() and password wasn't HTML-escaped
    const goodReq = new Request('http://localhost/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'a@b.com',
        website: 'https://example.com',
        password: 'p<w>&d',
        profile: { bio: '<b>hi</b>' },
      }),
    }) as any
    let downstreamBody: any = null
    const goodRes = await validator.handle(goodReq, async () => {
      downstreamBody = await goodReq.json()
      return new Response('ok')
    })
    expect(goodRes.status).toBe(200)
    expect(downstreamBody.email).toBe('a@b.com')
    expect(goodReq.validatedBody.password).toBe('p<w>&d')
    expect(goodReq.validatedBody.profile.bio).toBe('&lt;b&gt;hi&lt;/b&gt;')
  })

  test('JsonBody enforces maxBodySize and RequestId validates incoming IDs & allows re-entry', async () => {
    const jsonMw = new JsonBody({ maxBodySize: 32 })
    const bigReq = new Request('http://localhost/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: 'x'.repeat(100) }),
    }) as any
    const bigRes = await jsonMw.handle(bigReq, async () => new Response('ok'))
    expect(bigRes.status).toBe(413)

    const ridMw = new RequestId()
    const badIdReq = new Request('http://localhost/id', {
      headers: { 'X-Request-ID': 'bad id with spaces\r\n' },
    }) as any
    const res1 = await ridMw.handle(badIdReq, async () => new Response('ok'))
    expect(res1.headers.get('X-Request-ID')).not.toContain('bad id')
    // Re-running RequestId on same request must not throw Cannot redefine property
    const res2 = await ridMw.handle(badIdReq, async () => new Response('ok'))
    expect(res2.status).toBe(200)
  })

  test('MiddlewarePipeline applies SkipConditions properly and exposes resolved dependencies', async () => {
    const pipeline = new MiddlewarePipeline()
    pipeline.registerDependency({
      name: 'logger',
      factory: () => ({ tag: 'ok' }),
      singleton: true,
    })

    let ran = false
    let depSeen: any = null
    const mw = withMiddlewareDependencies(async (req: any, next: any) => {
      const logger = req.dependencies?.get('logger')
      depSeen = logger
      ran = true
      return next()
    }, ['logger'])

    pipeline.compileMiddleware('r1', [mw], [SkipConditions.skipForRoles(['admin'])])

    // Admin user SHOULD skip the middleware
    const adminReq = new Request('http://localhost/r1') as any
    adminReq.user = { roles: ['admin'] }
    await pipeline.execute('r1', adminReq, async () => new Response('done'))
    expect(ran).toBe(false)

    // Non-admin user SHOULD run middleware and receive resolved logger dependency
    const userReq = new Request('http://localhost/r1') as any
    userReq.user = { roles: ['member'] }
    await pipeline.execute('r1', userReq, async () => new Response('done'))
    expect(ran).toBe(true)
    expect(depSeen).toEqual({ tag: 'ok' })
  })
})
