import type { EnhancedRequest, MiddlewareHandler, NextFunction } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { config } from '../src/config'
import FileSecurity from '../src/middleware/file_security'
import {
  csrf,
  jsonBody,
  middleware,
  ResponseCache,
  securityPresets,
  session,
} from '../src/middleware/index'
import {
  Dependencies,
  matchesSkipPath,
  MiddlewareFactory as PipelineMiddlewareFactory,
  MiddlewarePipeline,
  withMiddlewareDependencies,
} from '../src/middleware/pipeline'
import RequestId from '../src/middleware/request_id'
import SecuritySuite, { securitySuite } from '../src/middleware/security_suite'
import { Router } from '../src/router'
import { MiddlewareFactory as IntegrationMiddlewareFactory, registerMiddlewarePipeline } from '../src/router/middleware-integration'

function makeReq(url: string, init?: RequestInit): EnhancedRequest {
  const req = new Request(url, init) as EnhancedRequest
  req.params = {}
  return req
}

describe('P3-7: MiddlewarePipeline, middleware-integration, SecuritySuite, RequestId, FileSecurity, middleware/index', () => {
  it('MiddlewarePipeline uses explicit dependencies (no toString heuristics), deduplicates async singletons, guards double-next, tracks real short-circuits, and scopes skip conditions', async () => {
    const pipeline = new MiddlewarePipeline()
    let factoryCalls = 0
    pipeline.registerDependency({
      name: 'logger',
      singleton: true,
      factory: async () => {
        factoryCalls++
        await Bun.sleep(15)
        return { info: () => {} }
      },
    })

    // Function mentioning "login" and "https://" must NOT falsely trigger logger/httpClient DI
    const loginHandler: MiddlewareHandler = async (_req: EnhancedRequest, next: NextFunction) => {
      const _comment = 'https://login.example.com/database/cache'
      return next()
    }
    pipeline.compileMiddleware('GET:/login', [loginHandler])
    await pipeline.execute('GET:/login', makeReq('http://localhost/login'), async () => new Response('ok'))
    expect(factoryCalls).toBe(0)
    // Pass-through middleware that called next() must NOT count as shortCircuit!
    expect(pipeline.getStats().shortCircuits).toBe(0)

    // Explicit dependency declaration resolves singleton ONCE across concurrent executions
    const withLogger = withMiddlewareDependencies(async (req, next) => {
      const deps = (req as unknown as { dependencies: Map<string, unknown> }).dependencies
      expect(deps.has('logger')).toBe(true)
      return next()
    }, ['logger'])
    pipeline.compileMiddleware('GET:/concurrent', [withLogger])
    await Promise.all([
      pipeline.execute('GET:/concurrent', makeReq('http://localhost/concurrent'), async () => new Response('1')),
      pipeline.execute('GET:/concurrent', makeReq('http://localhost/concurrent'), async () => new Response('2')),
    ])
    expect(factoryCalls).toBe(1)

    // Real short-circuit increments shortCircuits
    pipeline.compileMiddleware('GET:/short', [async () => new Response('denied', { status: 403 })])
    const scRes = await pipeline.execute('GET:/short', makeReq('http://localhost/short'), async () => new Response('never'))
    expect(scRes.status).toBe(403)
    expect(pipeline.getStats().shortCircuits).toBe(1)

    // Double-next guard throws
    pipeline.compileMiddleware('GET:/double', [async (_req, next) => {
      await next()
      return next()
    }])
    await expect(
      pipeline.execute('GET:/double', makeReq('http://localhost/double'), async () => new Response('ok')),
    ).rejects.toThrow(/multiple times/)

    // Per-middleware skip condition does NOT leak to sibling middleware
    let secondRan = false
    const firstMw = async () => new Response('blocked', { status: 401 })
    const secondMw: MiddlewareHandler = async (_req: EnhancedRequest, next: NextFunction) => {
      secondRan = true
      return next()
    }
    pipeline.registerSkipConditions(firstMw, [{ name: 'skip_first', condition: () => true }])
    pipeline.compileMiddleware('GET:/scoped', [firstMw, secondMw])
    const scopedRes = await pipeline.execute('GET:/scoped', makeReq('http://localhost/scoped'), async () => new Response('ok'))
    expect(scopedRes.status).toBe(200)
    expect(secondRan).toBe(true)
  })

  it('matchesSkipPath blocks double-encoded traversal and empty prefixes; Dependencies.cache validates maxSize and updates in place', () => {
    expect(matchesSkipPath('/public', ['/public'])).toBe(true)
    expect(matchesSkipPath('/public/img.png', ['/public'])).toBe(true)
    expect(matchesSkipPath('/public-admin', ['/public'])).toBe(false)
    expect(matchesSkipPath('/public/%252e%252e/admin', ['/public'])).toBe(false)
    expect(matchesSkipPath('/secret', [''])).toBe(false)

    expect(() => Dependencies.cache(0)).toThrow()
    const cache = Dependencies.cache(2).factory({ request: makeReq('http://localhost/') })
    cache.set('a', 1)
    cache.set('b', 2)
    // Updating existing key 'a' must NOT evict 'b'
    cache.set('a', 10)
    expect(cache.size()).toBe(2)
    expect(cache.get('b')).toBe(2)
  })

  it('Pipeline MiddlewareFactory.rateLimit sets Retry-After and cors handles preflight & Vary: Origin', async () => {
    const rl = PipelineMiddlewareFactory.rateLimit({ maxRequests: 1, windowMs: 5000 })
    const ok = await rl(makeReq('http://localhost/x'), async () => new Response('ok'))
    expect(ok?.status).toBe(200)
    const blocked = await rl(makeReq('http://localhost/x'), async () => new Response('ok'))
    expect(blocked?.status).toBe(429)
    expect(Number(blocked?.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)

    const corsMw = PipelineMiddlewareFactory.cors({ origin: ['https://app.test'], credentials: true })
    const preflight = await corsMw(
      makeReq('http://localhost/api', {
        method: 'OPTIONS',
        headers: { 'Origin': 'https://app.test', 'Access-Control-Request-Method': 'POST' },
      }),
      async () => new Response('not-called'),
    )
    expect(preflight?.status).toBe(204)
    expect(preflight?.headers.get('Access-Control-Allow-Origin')).toBe('https://app.test')
    expect(preflight?.headers.get('Access-Control-Allow-Credentials')).toBe('true')
    expect(preflight?.headers.get('Vary')).toContain('Origin')
  })

  it('middleware-integration uses per-Router real pipeline, segment-safe auth skipPaths, fail-closed rate limit, and spec-compliant CORS', async () => {
    registerMiddlewarePipeline(Router)
    const r1 = new Router()
    const r2 = new Router()
    expect((r1 as any)._middlewarePipeline).toBeInstanceOf(MiddlewarePipeline)
    expect((r1 as any)._middlewarePipeline).not.toBe((r2 as any)._middlewarePipeline)
    // Preserves 6-arg addRoute signature on Router
    r1.get('/ping', () => new Response('pong'))
    expect(await (await r1.handleRequest(new Request('http://localhost/ping'))).text()).toBe('pong')

    const factory = new IntegrationMiddlewareFactory((r1 as any)._middlewarePipeline)

    // Segment-boundary skipPaths: /public-admin MUST NOT bypass auth
    const authMw = factory.createAuthMiddleware({
      skipPaths: ['/public'],
      verify: async t => (t === 'ok' ? { id: 1 } : null),
    })
    const bypassed = await authMw(makeReq('http://localhost/public-admin'), async () => new Response('secret'))
    expect(bypassed?.status).toBe(401)
    const allowedPub = await authMw(makeReq('http://localhost/public/doc'), async () => new Response('pub'))
    expect(allowedPub?.status).toBe(200)

    // Rate limit works WITHOUT req.context.cache (never fails open) and respects skipPaths
    const rlMw = factory.createRateLimitMiddleware({ maxRequests: 1, windowMs: 5000, skipPaths: ['/health'] })
    expect((await rlMw(makeReq('http://localhost/api'), async () => new Response('1')))?.status).toBe(200)
    const limited = await rlMw(makeReq('http://localhost/api'), async () => new Response('2'))
    expect(limited?.status).toBe(429)
    expect(Number(limited?.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
    expect((await rlMw(makeReq('http://localhost/health'), async () => new Response('ok')))?.status).toBe(200)

    // CORS rejects * + credentials: true and passes through non-CORS OPTIONS
    const badCors = factory.createCorsMiddleware({ origin: '*', credentials: true })
    const resWildcard = await badCors(
      makeReq('http://localhost/api', { headers: { Origin: 'https://evil.test' } }),
      async () => new Response('ok'),
    )
    expect(resWildcard?.headers.get('Access-Control-Allow-Origin')).toBeNull()
    expect(resWildcard?.headers.get('Access-Control-Allow-Credentials')).toBeNull()

    const strictCors = factory.createCorsMiddleware({ origin: ['https://good.test'], credentials: true })
    const nonCorsOptions = await strictCors(
      makeReq('http://localhost/api', { method: 'OPTIONS' }),
      async () => new Response('from-handler', { status: 200 }),
    )
    expect(nonCorsOptions?.status).toBe(200)
    expect(await nonCorsOptions?.text()).toBe('from-handler')
  })

  it('SecuritySuite honors explicit per-route options over global config, provides destroy(), and securityPresets.api() allows HEAD & OPTIONS', async () => {
    const prevDdos = (config.server as any)?.security?.ddos?.enabled
    try {
      if (config.server?.security) {
        ;(config.server.security as any).ddos = { ...(config.server.security as any).ddos, enabled: false }
      }
      // Explicit per-route ddosProtection: { enabled: true } must STILL activate DDoSProtection
      const suite = new SecuritySuite({
        ddosProtection: { enabled: true, maxRequestsPerMinute: 1, burstLimit: 1 },
        helmet: false,
        security: false,
        contentSecurityPolicy: false,
        inputValidation: false,
      })
      try {
        expect((await suite.handle(makeReq('http://localhost/a'), async () => new Response('1')))?.status).toBe(200)
        expect((await suite.handle(makeReq('http://localhost/a'), async () => new Response('2')))?.status).toBe(429)
      }
      finally {
        suite.destroy()
      }

      // securitySuite() exposes destroy() and { enabled: false } doesn't instantiate DDoSProtection
      const disabledDdos = securitySuite({ ddosProtection: { enabled: false }, helmet: false, security: false, contentSecurityPolicy: false, inputValidation: false })
      disabledDdos.destroy()

      // securityPresets.api() allows OPTIONS & HEAD
      const apiPreset = securityPresets.api()
      const optRes = await apiPreset(makeReq('http://localhost/api/v1', { method: 'OPTIONS' }), async () => new Response(null, { status: 204 }))
      expect(optRes?.status).toBe(204)
      const headRes = await apiPreset(makeReq('http://localhost/api/v1', { method: 'HEAD' }), async () => new Response(null, { status: 200 }))
      expect(headRes?.status).toBe(200)
    }
    finally {
      if (config.server?.security && prevDdos !== undefined) {
        ;(config.server.security as any).ddos.enabled = prevDdos
      }
    }
  })

  it('RequestId mutates headers in place on normal responses, clones immutable responses, skips already-set headers, and attaches ID on 404 fallback', async () => {
    const mw = new RequestId()

    // In-place fast path returns the exact same Response instance
    const original = new Response('hello')
    const out = await mw.handle(makeReq('http://localhost/a'), async () => original)
    expect(out).toBe(original)
    expect(out.headers.get('X-Request-ID')).toBeTruthy()

    // Immutable Response.redirect clones cleanly
    const redir = Response.redirect('https://example.com/next', 302)
    const outRedir = await mw.handle(makeReq('http://localhost/b'), async () => redir)
    expect(outRedir.status).toBe(302)
    expect(outRedir.headers.get('X-Request-ID')).toBeTruthy()

    // Null fallback includes X-Request-ID
    const notFound = await mw.handle(makeReq('http://localhost/c'), async () => null)
    expect(notFound.status).toBe(404)
    expect(notFound.headers.get('X-Request-ID')).toBeTruthy()
  })

  it('FileSecurity preserves extensions on truncation, strips Unicode bidi controls & Windows reserved names, and matches MIME params/wildcards', () => {
    const fs = new FileSecurity({ maxFilenameLength: 12 })

    // Preserves `.html` extension on truncation (instead of chopping to `.htm`/`.sh`)
    const truncated = fs.getSafeFilename('very_long_filename.html')
    expect(truncated.length).toBeLessThanOrEqual(12)
    expect(truncated.endsWith('.html')).toBe(true)

    // Strips RTLO \u202E spoofing
    const noBidi = fs.getSafeFilename('invoice\u202Egpj.exe')
    expect(noBidi).not.toContain('\u202E')

    // Neutralizes Windows reserved device names
    const winReserved = fs.getSafeFilename('CON.txt')
    expect(winReserved.startsWith('_')).toBe(true)
    const nulDevice = fs.getSafeFilename('nul')
    expect(nulDevice.startsWith('_')).toBe(true)

    // Normalizes MIME params and wildcards
    expect(fs.isAllowedFileType('image/png; charset=binary', ['image/*'])).toBe(true)
    expect(fs.isAllowedFileType('IMAGE/JPEG; quality=90', ['image/jpeg'])).toBe(true)
    expect(fs.isAllowedFileType('application/pdf', ['image/*'])).toBe(false)
  })

  it('middleware/index exports ResponseCache & securityPresets, supports Proxy traps (in/set/delete), and accepts config on factories', () => {
    expect(ResponseCache).toBeDefined()
    expect(securityPresets).toBeDefined()
    expect(jsonBody({ maxBodySize: 1024 })).toBeDefined()
    expect(csrf({ skipBearerAuth: false })).toBeDefined()
    expect(session({ enabled: false })).toBeDefined()

    // Proxy `in`, `set`, `delete` traps
    expect('Middleware/RequestId' in middleware).toBe(true)
    expect('Middleware/DoesNotExist' in middleware).toBe(false)
    middleware['Middleware/CustomTest'] = { tag: 123 }
    expect('Middleware/CustomTest' in middleware).toBe(true)
    expect(middleware['Middleware/CustomTest'].tag).toBe(123)
    delete middleware['Middleware/CustomTest']
    expect('Middleware/CustomTest' in middleware).toBe(false)
  })
})
