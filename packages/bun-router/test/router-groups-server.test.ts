import { describe, expect, it } from 'bun:test'
import { Router } from '../src/router'
import { FluentRouter } from '../src/router/fluent-routing'
import { createRouteCacheMiddleware, RouteCacheFactory, RouteCacheManager } from '../src/routing/route-caching'
import { parseThrottleString, RateLimitUtils } from '../src/routing/route-throttling'
import { DomainMatcher, SubdomainRouter } from '../src/routing/subdomain-routing'
import { url } from '../src/url'

describe('Router groups, named routes, middleware, and server hardening', () => {
  it('resolves string middleware aliases passed to router.group()', async () => {
    const router = new Router()
    let seen = false
    ;(router as any).namedMiddleware.set('customTag', () => async (_req: any, next: any) => {
      seen = true
      const res = await next()
      if (res) {
        const headers = new Headers(res.headers)
        headers.set('X-Group-Mw', 'ok')
        return new Response(res.body, { status: res.status, headers })
      }
      return res
    })

    router.group({ prefix: '/v1', middleware: ['customTag'] }, () => {
      router.get('/ping', () => new Response('pong'))
    })

    const res = await router.handleRequest(new Request('http://localhost/v1/ping'))
    expect(res.status).toBe(200)
    expect(seen).toBe(true)
    expect(res.headers.get('X-Group-Mw')).toBe('ok')
  })

  it('applies router.name() prefix into namedRoutes, router.route(), and url()', () => {
    const router = new Router()
    router.name('admin', () => {
      router.get('/users/{id:\\d+}', () => new Response('ok'), 'web', 'users.show')
      router.get('/posts/{id}', () => new Response('ok'), 'web', 'posts.show')
    })

    expect(router.namedRoutes.has('admin.users.show')).toBe(true)
    expect(router.route('admin.users.show', { id: '42' })).toBe('/users/42')
    expect(url('admin.posts.show', { id: '7' })).toBe('/posts/7')
  })

  it('restores group, name, controller, and domain state when callback throws', () => {
    const router = new Router()
    expect(() => {
      router.group({ prefix: '/broken' }, () => {
        throw new Error('boom')
      })
    }).toThrow('boom')
    expect(router.currentGroup).toBeNull()

    expect(() => {
      router.domain('api.example.com', () => {
        throw new Error('domain boom')
      })
    }).toThrow('domain boom')
    expect(router.currentDomain).toBeNull()

    router.get('/after', () => new Response('ok'))
    expect(router.routes.at(-1)?.path).toBe('/after')
  })

  it('rejects path-traversal middleware names and fails closed on missing dynamic middleware', async () => {
    const router = new Router()
    expect(() => router.resolveMiddleware('../../etc/passwd')).toThrow(/Invalid middleware name/i)

    const mw = router.resolveMiddleware('nonexistentMiddlewareXyz')
    expect(mw).not.toBeNull()
    const nextCalled = { value: false }
    await expect(
      mw!(new Request('http://localhost/') as any, async () => {
        nextCalled.value = true
        return new Response('should-not-run')
      }),
    ).rejects.toThrow()
    expect(nextCalled.value).toBe(false)
  })

  it('does not execute dynamic route handlers during buildBunServeRoutes()', () => {
    const router = new Router()
    let invocations = 0
    router.get('/dynamic', () => {
      invocations++
      return new Response('hello')
    })

    const routes = router.buildBunServeRoutes()
    expect(invocations).toBe(0)
    expect(routes['/dynamic']).toBeDefined()
  })

  it('runs fallbackHandler through globalMiddleware and strips HEAD response bodies', async () => {
    const router = new Router()
    router.use(async (_req, next) => {
      const res = await next()
      if (!res)
        return res
      const headers = new Headers(res.headers)
      headers.set('X-Global', 'yes')
      return new Response(res.body, { status: res.status, headers })
    })

    router.get('/hello', () => new Response('body-content'))
    router.fallback(() => new Response('custom fallback', { status: 404 }))

    const fallbackRes = await router.handleRequest(new Request('http://localhost/missing'))
    expect(fallbackRes.status).toBe(404)
    expect(fallbackRes.headers.get('X-Global')).toBe('yes')
    expect(await fallbackRes.text()).toBe('custom fallback')

    const headRes = await router.handleRequest(new Request('http://localhost/hello', { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe('')
  })

  it('does not leak wildcard CORS header on default 404/405/500 responses', async () => {
    const router = new Router()
    router.get('/only-get', () => new Response('ok'))
    router.get('/boom', () => {
      throw new Error('secret-db-password')
    })

    const res404 = await router.handleRequest(new Request('http://localhost/nope'))
    expect(res404.status).toBe(404)
    expect(res404.headers.get('Access-Control-Allow-Origin')).toBeNull()

    const res405 = await router.handleRequest(new Request('http://localhost/only-get', { method: 'POST' }))
    expect(res405.status).toBe(405)
    expect(res405.headers.get('Access-Control-Allow-Origin')).toBeNull()

    const res500 = await router.handleRequest(new Request('http://localhost/boom'))
    expect(res500.status).toBe(500)
    expect(res500.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('handles cookies safely against prototype keys and malformed percent encoding', async () => {
    const router = new Router()
    let cookieResult: Record<string, any> = {}

    router.get('/cookies', (req) => {
      cookieResult = {
        normal: req.cookies.get('session'),
        malformed: req.cookies.get('bad'),
        protoIgnored: req.cookies.get('__proto__'),
        callFnIntact: typeof req.cookies.get,
      }
      return new Response('ok')
    })

    const res = await router.handleRequest(new Request('http://localhost/cookies', {
      headers: { Cookie: 'session=abc; bad=%E0%A4%A; __proto__=evil; call=evil' },
    }))
    expect(res.status).toBe(200)
    expect(cookieResult.normal).toBe('abc')
    expect(cookieResult.malformed).toBe('%E0%A4%A')
    expect(cookieResult.protoIgnored).toBeUndefined()
    expect(cookieResult.callFnIntact).toBe('function')
  })

  it('sanitizes Set-Cookie attributes and enforces Secure when SameSite=None', () => {
    const router = new Router()
    const header = router.serializeCookie('sid', 'val', {
      path: '/app; HttpOnly\r\nX-Injected: 1',
      domain: 'example.com\r\nEvil: 1',
      sameSite: 'none',
    })
    expect(header).not.toContain('\r')
    expect(header).not.toContain('\n')
    expect(header).toContain('; Secure')
    expect(header).toContain('; SameSite=None')
  })

  it('supports nativeRoutes OPTIONS preflight and router.stop() / reload() lifecycle', async () => {
    const router = new Router()
    router.get('/users', () => new Response('users'))

    const server = await router.serve({ port: 0, nativeRoutes: true })
    try {
      const base = `http://127.0.0.1:${server.port}`
      const getRes = await fetch(`${base}/users`)
      expect(getRes.status).toBe(200)
      expect(await getRes.text()).toBe('users')

      const optRes = await fetch(`${base}/users`, { method: 'OPTIONS' })
      expect(optRes.status).toBe(204)
    }
    finally {
      await router.stop(true)
    }
  })

  it('fixes FluentRouter.group({ domain }) multi-route dispatch and SubdomainRouter wildcard patterns', async () => {
    const parsed = DomainMatcher.parseDomainPattern('*.example.com')
    expect(parsed.regex.test('blog.example.com')).toBe(true)
    expect(parsed.regex.test('example.com')).toBe(false)

    const subRouter = new SubdomainRouter()
    subRouter.domain('*.example.com').routes((g) => {
      g.get('/info', () => new Response('sub-ok'))
    })
    expect(subRouter.findDomainGroup('api.example.com')).not.toBeNull()
    expect(subRouter.findDomainGroup('example.com')).toBeNull()
    expect(subRouter.findDomainGroup('other.org')).toBeNull()

    const fluent = new FluentRouter()
    fluent.group({ domain: 'api.example.com' }, (r) => {
      r.register(r.get('/one', () => new Response('one')))
      r.register(r.get('/two', () => new Response('two')))
    })

    const r1 = await fluent.handle(new Request('http://api.example.com/one') as any)
    const r2 = await fluent.handle(new Request('http://api.example.com/two') as any)
    expect(await r1!.text()).toBe('one')
    expect(await r2!.text()).toBe('two')
  })

  it('RouteCacheManager hashes Authorization, hides X-Cache-Key, cleans tagIndex on evict, and skips private/Set-Cookie', async () => {
    const manager = new RouteCacheManager(2)
    await manager.set('k1', {
      response: new Response('1'),
      headers: {},
      status: 200,
      body: new Uint8Array([1]),
      timestamp: Date.now(),
      ttl: 60000,
      tags: ['tagA'],
    })
    await manager.set('k2', {
      response: new Response('2'),
      headers: {},
      status: 200,
      body: new Uint8Array([2]),
      timestamp: Date.now(),
      ttl: 60000,
      tags: ['tagB'],
    })
    // Trigger LRU eviction of k1
    await manager.set('k3', {
      response: new Response('3'),
      headers: {},
      status: 200,
      body: new Uint8Array([3]),
      timestamp: Date.now(),
      ttl: 60000,
      tags: ['tagC'],
    })
    expect(manager.invalidateByTags(['tagA'])).toBe(0)

    const mw = createRouteCacheMiddleware(RouteCacheFactory.api(['items']))
    const authReq = new Request('http://example.com/items', {
      headers: { Authorization: 'Bearer super-secret-jwt-token' },
    }) as any

    const missRes = await mw(authReq, async () => new Response('secret-data', { status: 200 }))
    expect(missRes.headers.get('X-Cache')).toBe('MISS')
    expect(missRes.headers.get('X-Cache-Key')).toBeNull()

    // Private and Set-Cookie responses must not be cached
    let calls = 0
    const privReq = new Request('http://example.com/private-item') as any
    await mw(privReq, async () => {
      calls++
      return new Response('priv', { headers: { 'Cache-Control': 'private', 'Set-Cookie': 'a=1' } })
    })
    await mw(privReq, async () => {
      calls++
      return new Response('priv2', { headers: { 'Cache-Control': 'private' } })
    })
    expect(calls).toBe(2)
  })

  it('parses trimmed time strings and peeks rate limit without incrementing', async () => {
    expect(parseThrottleString('60, 5m ' as any).windowMs).toBe(5 * 60 * 1000)
    const req = new Request('http://localhost/api') as any
    const info = await RateLimitUtils.getInfo(req, { maxAttempts: 10, windowMs: 60000 })
    expect(info.totalHits).toBe(0)
    expect(info.remaining).toBe(10)
  })
})
