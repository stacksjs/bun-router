import type { EnhancedRequest } from '../src/types'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JWT } from '../src/auth'
import { ValidationException } from '../src/errors/exceptions'
import { Router } from '../src/router'
import {
  clearPrebuiltViewCache,
  DEFAULT_EXCLUDES,
  DEFAULT_EXTENSIONS,
  discoverRoutes,
} from '../src/router/file-based-routing'
import { FluentRouter, RouteFactory, RouterUtils } from '../src/router/fluent-routing'
import {
  EnhancementPresets,
  MiddlewareHelpers,
  RouteBuilder,
  RouteHelpers,
  validate,
  ValidationFluentRouter,
} from '../src/router/validation-integration'
import {
  createSubdomainMiddleware,
  DomainMatcher,
  SubdomainRouter,
} from '../src/routing/subdomain-routing'

function makeEnhanced(url: string, init?: RequestInit): EnhancedRequest {
  const req = new Request(url, init) as EnhancedRequest
  req.params = {}
  return req
}

describe('P3-5: FluentRouter & RouteFactory', () => {
  it('RouteFactory.protected fails closed without verifier and enforces JWT + roles', async () => {
    // No jwtSecret or verify -> fail closed 401
    const closedRoute = RouteFactory.protected('/secret', () => new Response('ok')).build()
    const closedRes = await closedRoute.middleware[0](
      makeEnhanced('http://localhost/secret', { headers: { Authorization: 'Bearer fake.tok.en' } }),
      async () => new Response('ok'),
    )
    expect(closedRes?.status).toBe(401)

    // With JWT secret + roles
    const secret = 'super-secret-jwt-key-for-testing-123456'
    const jwt = new JWT(secret)
    const userToken = await jwt.sign({ sub: 'u1', roles: ['user'] })
    const adminToken = await jwt.sign({ sub: 'a1', roles: ['admin'] })

    const adminRoute = RouteFactory.protected(
      '/admin',
      req => new Response(JSON.stringify(req.user)),
      { jwtSecret: secret, roles: ['admin'] },
    ).build()

    // Missing header -> 401
    const missing = await adminRoute.middleware[0](
      makeEnhanced('http://localhost/admin'),
      async () => new Response('ok'),
    )
    expect(missing?.status).toBe(401)

    // Wrong role -> 403
    const forbidden = await adminRoute.middleware[0](
      makeEnhanced('http://localhost/admin', { headers: { Authorization: `Bearer ${userToken}` } }),
      async () => new Response('ok'),
    )
    expect(forbidden?.status).toBe(403)

    // Valid admin -> 200 & sets req.user
    const adminReq = makeEnhanced('http://localhost/admin', {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    const allowed = await adminRoute.middleware[0](
      adminReq,
      async () => new Response(JSON.stringify(adminReq.user)),
    )
    expect(allowed?.status).toBe(200)
    expect(((await allowed?.json()) as { sub: string }).sub).toBe('a1')

    // Custom verify callback
    const customRoute = RouteFactory.protected(
      '/custom',
      () => new Response('ok'),
      { verify: async token => (token === 'good' ? { id: 1, roles: ['editor'] } : null), roles: ['editor'] },
    ).build()
    const okCustom = await customRoute.middleware[0](
      makeEnhanced('http://localhost/custom', { headers: { Authorization: 'Bearer good' } }),
      async () => new Response('ok'),
    )
    expect(okCustom?.status).toBe(200)
  })

  it('RouteFactory.upload enforces maxSize (413) and allowedTypes (415)', async () => {
    const route = RouteFactory.upload('/upload', () => new Response('uploaded'), {
      maxSize: 100,
      allowedTypes: ['image/png', 'image/*'],
    }).build()

    // Oversized via Content-Length -> 413
    const tooLarge = await route.middleware[0](
      makeEnhanced('http://localhost/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', 'Content-Length': '500' },
        body: 'x',
      }),
      async () => new Response('uploaded'),
    )
    expect(tooLarge?.status).toBe(413)

    // Disallowed Content-Type -> 415
    const wrongType = await route.middleware[0](
      makeEnhanced('http://localhost/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf', 'Content-Length': '10' },
        body: '0123456789',
      }),
      async () => new Response('uploaded'),
    )
    expect(wrongType?.status).toBe(415)

    // Allowed wildcard image/jpeg within size -> 200
    const ok = await route.middleware[0](
      makeEnhanced('http://localhost/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg; charset=binary', 'Content-Length': '5' },
        body: '12345',
      }),
      async () => new Response('uploaded'),
    )
    expect(ok?.status).toBe(200)
  })

  it('FluentRouteBuilder orders middleware [throttle, custom, cache, modelBinding]', async () => {
    const order: string[] = []
    const fr = new FluentRouter()
    const fakeModel = {
      getRouteKeyName: () => 'id',
      resolveRouteBinding: async (id: string) => {
        order.push('model')
        return { id }
      },
      find: async (id: string) => {
        order.push('model')
        return { id }
      },
    }
    const built = fr
      .get('/items/{id}', () => {
        order.push('handler')
        return new Response('ok')
      })
      .model('id', fakeModel as any)
      .cached(['items'], { ttl: 60 })
      .throttle({ maxAttempts: 1, windowMs: 60_000 }, 'order-test')
      .addMiddleware(async (_req, next) => {
        order.push('custom')
        return next()
      })
      .build()

    // 4 middlewares: throttle (0), custom (1), cache (2), modelBinding (3)
    expect(built.middleware.length).toBe(4)

    // Run chain once -> custom -> model -> handler (cache stores response)
    const runChain = async (req: EnhancedRequest): Promise<Response> => {
      let i = 0
      const next = async (): Promise<Response> => {
        if (i < built.middleware.length) {
          const mw = built.middleware[i++]
          const res = await mw(req, next)
          return res ?? new Response(null, { status: 204 })
        }
        return (await built.handler(req)) as Response
      }
      return next()
    }

    const r1 = makeEnhanced('http://localhost/items/42')
    r1.params = { id: '42' }
    const res1 = await runChain(r1)
    expect(res1.status).toBe(200)
    expect(order).toEqual(['custom', 'model', 'handler'])

    // Second request is throttled BEFORE custom/cache/model run
    order.length = 0
    const r2 = makeEnhanced('http://localhost/items/42')
    r2.params = { id: '42' }
    const res2 = await runChain(r2)
    expect(res2.status).toBe(429)
    expect(order).toEqual([])
  })

  it('FluentRouter.group preserves prefix joining, named routes, HEAD fallback, and resource()', async () => {
    const fr = new FluentRouter()
    fr.group({ prefix: '/v1/' }, (r) => {
      r.register(r.get('/users/{id}', req => new Response(`user:${req.params?.id}`)).name('users.show'))
    })

    // Single properly prefixed named route (no unprefixed duplicate!)
    expect(RouterUtils.route('users.show', { id: '42' })).toBe('/v1/users/42')

    const getRes = await fr.handle(makeEnhanced('http://localhost/v1/users/42'))
    expect(getRes?.status).toBe(200)
    expect(await getRes?.text()).toBe('user:42')

    // HEAD falls back to GET with stripped body
    const headRes = await fr.handle(makeEnhanced('http://localhost/v1/users/42', { method: 'HEAD' }))
    expect(headRes?.status).toBe(200)
    expect(await headRes?.text()).toBe('')

    // Resource singularization + PATCH + only/except
    const fr2 = new FluentRouter()
    fr2.resource('categories', {
      index: () => new Response('idx'),
      show: req => new Response(`cat:${req.params?.category}`),
      update: req => new Response(`upd:${req.method}:${req.params?.category}`),
      destroy: () => new Response('del'),
    }, { only: ['index', 'show', 'update'], except: ['index'] })

    expect(await fr2.handle(makeEnhanced('http://localhost/categories'))).toBeNull()
    expect(await (await fr2.handle(makeEnhanced('http://localhost/categories/7')))?.text()).toBe('cat:7')
    expect(await (await fr2.handle(makeEnhanced('http://localhost/categories/7', { method: 'PATCH' })))?.text()).toBe('upd:PATCH:7')

    // RouterUtils.route replaces both :param and {param}
    expect(RouterUtils.route('/posts/{id}/comments/:cid', { id: '1', cid: '2' })).toBe('/posts/1/comments/2')
  })
})

describe('P3-5: validation-integration', () => {
  it('RouteBuilder applies macros before preValidation and validation', async () => {
    const steps: string[] = []
    const built = new RouteBuilder('POST', '/items', () => {
      steps.push('handler')
      return new Response('created', { status: 201 })
    })
      .beforeValidation(async (req, next) => {
        steps.push(typeof req.expectsJson === 'function' ? 'has-macros' : 'no-macros')
        return next()
      })
      .validate({ name: 'required|string' })
      .build()

    const req = makeEnhanced('http://localhost/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'widget' }),
    })
    req.jsonBody = { name: 'widget' }

    let idx = 0
    const mws = built.middleware ?? []
    const dispatch = async (): Promise<Response> => {
      if (idx < mws.length) {
        const mw = mws[idx++]
        const res = await mw(req, dispatch)
        return res ?? new Response(null, { status: 204 })
      }
      return (await built.handler(req)) as Response
    }
    const res = await dispatch()
    expect(res.status).toBe(201)
    expect(steps).toEqual(['has-macros', 'handler'])
  })

  it('RouteHelpers.apiRoute checks 406 Accept before running validation', async () => {
    const built = RouteHelpers.apiRoute(
      'POST',
      '/api/items',
      () => new Response('ok'),
      { name: 'required|string' },
    ).build()

    const req = makeEnhanced('http://localhost/api/items', {
      method: 'POST',
      headers: { Accept: 'text/html', 'Content-Type': 'application/json' },
      body: JSON.stringify({}), // invalid body - should still get 406 first!
    })

    let idx = 0
    const mws = built.middleware ?? []
    const dispatch = async (): Promise<Response> => {
      if (idx < mws.length) {
        const mw = mws[idx++]
        const res = await mw(req, dispatch)
        return res ?? new Response(null, { status: 204 })
      }
      return (await built.handler(req)) as Response
    }
    const res = await dispatch()
    expect(res.status).toBe(406)
  })

  it('EnhancementPresets.web preserves existing req.session and api() preserves RouterException & elapsed ms', async () => {
    const webMws = EnhancementPresets.web()
    const webReq = makeEnhanced('http://localhost/dash')
    webReq.session = { userId: 99 } as any

    let wi = 0
    const runWeb = async (): Promise<Response> => {
      if (wi < webMws.length) {
        return webMws[wi++](webReq, runWeb)
      }
      return new Response(String((webReq.session as any).userId))
    }
    const webRes = await runWeb()
    expect(await webRes.text()).toBe('99')

    // api() preserves ValidationException (422) and puts numeric ms in X-Response-Time
    const apiMws = EnhancementPresets.api()
    const apiReq = makeEnhanced('http://localhost/api/test')
    let ai = 0
    const runApi = async (): Promise<Response> => {
      if (ai < apiMws.length) {
        return apiMws[ai++](apiReq, runApi)
      }
      throw new ValidationException('Validation failed', { email: ['Invalid email'] })
    }
    const apiErrRes = await runApi()
    expect(apiErrRes.status).toBe(422)

    const apiReqOk = makeEnhanced('http://localhost/api/ok')
    let ao = 0
    const runApiOk = async (): Promise<Response> => {
      if (ao < apiMws.length) {
        return apiMws[ao++](apiReqOk, runApiOk)
      }
      return new Response('ok')
    }
    const apiOkRes = await runApiOk()
    expect(apiOkRes.headers.get('X-Response-Time')).toMatch(/^\d+(\.\d+)?ms$/)
  })

  it('ValidationMiddlewareBuilder merges & clones, ValidationFluentRouter returns this, MiddlewareHelpers guards double-next & async when()', async () => {
    const builder = validate().field('a', 'required').fields({ b: 'required' })
    const mw1 = builder.build()
    // Mutating builder after build() must not affect mw1
    builder.field('c', 'required')
    expect(mw1).toBeFunction()

    const req = makeEnhanced('http://localhost/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: '1', b: '2' }),
    })
    req.jsonBody = { a: '1', b: '2' }
    const res = await mw1(req, async () => new Response('ok'))
    expect(res?.status).toBe(200)

    const vfr = new ValidationFluentRouter()
    const rb = vfr.get('/a', () => new Response('a'))
    expect(vfr.register(rb)).toBe(vfr)
    const routesCopy = vfr.getRoutes()
    routesCopy.push({} as any)
    expect(vfr.getRoutes().length).toBe(1)

    // Double-next guard
    const doubleNext = MiddlewareHelpers.compose(
      async (_req, next) => {
        await next()
        return next()
      },
    )
    await expect(doubleNext(makeEnhanced('http://localhost/'), async () => new Response('ok'))).rejects.toThrow(/multiple times/)

    // Async when()
    let ran = false
    const asyncWhen = MiddlewareHelpers.when(
      async () => true,
      async (_req, next) => {
        ran = true
        return next()
      },
    )
    await asyncWhen(makeEnhanced('http://localhost/'), async () => new Response('ok'))
    expect(ran).toBe(true)
  })
})

describe('P3-5: view-rendering, file-streaming, file-based-routing, subdomain-routing', () => {
  let tmpDir: string

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'bun-router-p3-5-'))
    await mkdir(join(tmpDir, 'views', 'layouts'), { recursive: true })
    await mkdir(join(tmpDir, 'files'), { recursive: true })
    await mkdir(join(tmpDir, 'pages', 'docs'), { recursive: true })

    await writeFile(
      join(tmpDir, 'views', 'layouts', 'main.html'),
      '<!doctype html><html><body><script>const x = 1</script>{{ content }}</body></html>',
    )
    await writeFile(
      join(tmpDir, 'views', 'secret.html'),
      'SECRET_OUTSIDE_LAYOUTS',
    )
    await writeFile(
      join(tmpDir, 'views', 'xss.html'),
      '<div><span>Hello</span> <b>{{ msg }}</b></div>',
    )
    await writeFile(join(tmpDir, 'files', 'sample.txt'), '0123456789abcdef')
    await writeFile(join(tmpDir, 'outside.txt'), 'DO_NOT_LEAK')
    await writeFile(join(tmpDir, 'pages', 'docs', '[[...slug]].html'), '<h1>Docs</h1>')
    await writeFile(
      join(tmpDir, 'pages', 'server-page.stx'),
      '<script server lang="ts">\nconst a = 1\n</script><script server>\nconst b = 2\n</script><p>hi</p>',
    )
  })

  afterAll(async () => {
    clearPrebuiltViewCache()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('view-rendering prevents placeholder XSS, preserves inline spacing, confines layouts/, and supports layout opt-out', async () => {
    const r = new Router({
      views: {
        viewsPath: join(tmpDir, 'views'),
        extensions: ['.html', '.stx'],
        engine: 'auto',
        defaultLayout: 'main',
        minify: { enabled: true },
        cache: true,
      },
    })

    // User input containing the old deterministic placeholder token must NOT restore <script>
    const xssHtml = await r.renderView('xss', { msg: '\0BUN_PRESERVE_0\0' })
    expect(xssHtml).toContain('<span>Hello</span> <b>')
    expect(xssHtml).not.toContain('<b><script>')

    // Layout path traversal attempt (`../secret`) must throw "not found" instead of loading views/secret.html
    await expect(r.renderView('xss', { msg: 'ok' }, { layout: '../secret' })).rejects.toThrow(/not found/i)

    // Explicit layout: '' opts out of defaultLayout
    const noLayoutHtml = await r.renderView('xss', { msg: 'bare' }, { layout: '' })
    expect(noLayoutHtml).not.toContain('<!doctype html>')
    expect(noLayoutHtml).toContain('bare')

    // 3-arg router.view with data containing status outside HTTP range treated as data, not options
    r.view('/status-data', 'xss', { msg: 'active', status: 'active' } as any)
    const statusDataRes = await r.handleRequest(new Request('http://localhost/status-data'))
    expect(statusDataRes.status).toBe(200)
    expect(await statusDataRes.text()).toContain('active')
  })

  it('file-streaming enforces root in streamFileWithRanges, returns 404 on missing root/dir, fixes health(), transformStream 400, generator cleanup, and SSE headers', async () => {
    const r = new Router({ apiPrefix: '/api', webPrefix: '/web' })

    // streamFileWithRanges with root blocks traversal
    const blocked = await r.streamFileWithRanges(
      '../outside.txt',
      new Request('http://localhost/f', { headers: { Range: 'bytes=0-3' } }),
      { root: join(tmpDir, 'files') },
    )
    expect(blocked.status).toBe(403)

    // streamFileWithRanges with valid relative file under root serves 206
    const ranged = await r.streamFileWithRanges(
      'sample.txt',
      new Request('http://localhost/f', { headers: { Range: 'bytes=0-3' } }),
      { root: join(tmpDir, 'files') },
    )
    expect(ranged.status).toBe(206)
    expect(await ranged.text()).toBe('0123')

    // Missing root returns 404 (not unhandled ENOENT crash)
    const missingRoot = await r.streamFile('sample.txt', new Request('http://localhost/f'), {
      root: join(tmpDir, 'does-not-exist'),
    })
    expect(missingRoot.status).toBe(404)

    // Directory path returns 404
    const dirRes = await r.streamFile(join(tmpDir, 'files'), new Request('http://localhost/f'))
    expect(dirRes.status).toBe(404)

    // health() is registered at /api/health (NOT /web/api/health)
    r.health()
    const healthRes = await r.handleRequest(new Request('http://localhost/api/health'))
    expect(healthRes.status).toBe(200)

    // transformStream returns 400 on null body
    const transformHandler = r.transformStream(c => c)
    const emptyRes = transformHandler(new Request('http://localhost/t', { method: 'POST' }))
    expect(emptyRes.status).toBe(400)

    // Generator cleanup (iterator.return()) called on error
    let cleanedUp = false
    const errStream = r.stream(async function* () {
      try {
        yield 'part1'
        throw new Error('boom')
      }
      finally {
        cleanedUp = true
      }
    })
    const reader = errStream.body!.getReader()
    await reader.read()
    await expect(reader.read()).rejects.toThrow('boom')
    expect(cleanedUp).toBe(true)

    // eventStream does NOT set HTTP/2-forbidden Connection: keep-alive
    const sse = r.eventStream(async function* () {
      yield { data: 'ping' }
    })
    expect(sse.headers.get('Connection')).toBeNull()
    expect(sse.headers.get('Content-Type')).toBe('text/event-stream')
  })

  it('file-based-routing supports [[...slug]] optional catch-all', () => {
    const pagesDir = join(tmpDir, 'pages')
    const routes = discoverRoutes(pagesDir, pagesDir, DEFAULT_EXTENSIONS, DEFAULT_EXCLUDES)
    const docsRoute = routes.find(rt => rt.filePath.endsWith('[[...slug]].html'))
    expect(docsRoute).toBeDefined()
    expect(docsRoute?.routePath).toBe('/docs/{slug?}*')
  })

  it('subdomain-routing supports multiple groups per domain, IPv4, *.localhost, and non-overwriting middleware', async () => {
    expect(DomainMatcher.extractSubdomainInfo('127.0.0.1')).toEqual({
      domain: '127.0.0.1',
      rootDomain: '127.0.0.1',
      parameters: {},
    })
    expect(DomainMatcher.extractSubdomainInfo('app.localhost')).toEqual({
      subdomain: 'app',
      domain: 'app.localhost',
      rootDomain: 'localhost',
      parameters: { subdomain: 'app' },
    })

    const sr = new SubdomainRouter()
    sr.domain('api.example.com').routes((g) => {
      g.get('/one', () => new Response('one'))
    })
    sr.domain('api.example.com').routes((g) => {
      g.get('/two', () => new Response('two'))
    })

    const groups = sr.findDomainGroups('api.example.com')
    expect(groups.length).toBe(2)

    // Routes in BOTH groups are reachable (second group is not shadowed!)
    const allPaths = groups.flatMap(g => g.group.getRoutes().map(rt => rt.path))
    expect(allPaths).toContain('/one')
    expect(allPaths).toContain('/two')

    // Middleware does not overwrite existing route params
    const mw = createSubdomainMiddleware(sr)
    const req = makeEnhanced('http://api.example.com/two')
    req.params = { id: 'keep-me' }
    await mw(req, async () => new Response('ok'))
    expect(req.params.id).toBe('keep-me')
  })
})
