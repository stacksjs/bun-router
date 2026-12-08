import { describe, expect, test } from 'bun:test'
import type { EnhancedRequest } from '../src/types'
import { applyRequestEnhancements, Router } from '../src/router'
import { compileMiddlewareChain } from '../src/router/middleware-chain'

describe('P3-3: staticResponses, conditionalMiddleware, nativeRoutes, draining & middleware-chain', () => {
  test('chained .middleware() on static Response route is NEVER bypassed by Bun native static routes', async () => {
    const router = new Router()
    ;(router as any).namedMiddleware.set('deny', () => async () => new Response('Forbidden', { status: 403 }))
    ;(router.get('/secret', new Response('top-secret')) as any).middleware('deny')

    const server = await router.serve({ port: 0 })
    try {
      const res = await fetch(`http://localhost:${server.port}/secret`)
      expect(res.status).toBe(403)
      expect(await res.text()).toBe('Forbidden')
    }
    finally {
      await router.stop(true)
    }
  })

  test('static Response GET route does NOT make sibling POST route on same path unreachable', async () => {
    const router = new Router()
    router.get('/items', new Response('[]', { headers: { 'Content-Type': 'application/json' } }))
    router.post('/items', () => new Response('created', { status: 201 }))

    const server = await router.serve({ port: 0 })
    try {
      const getRes = await fetch(`http://localhost:${server.port}/items`)
      expect(getRes.status).toBe(200)
      expect(await getRes.text()).toBe('[]')

      const postRes = await fetch(`http://localhost:${server.port}/items`, { method: 'POST' })
      expect(postRes.status).toBe(201)
      expect(await postRes.text()).toBe('created')
    }
    finally {
      await router.stop(true)
    }
  })

  test('router.when(cond).middleware(...) executes matching conditional middleware', async () => {
    const router = new Router()
    router.when((req: EnhancedRequest) => req.headers.get('x-block') === '1')
      .middleware(async () => new Response('Blocked', { status: 403 }))
    router.get('/open', () => new Response('ok'))

    const ok = await router.fetch(new Request('http://localhost/open'))
    expect(ok.status).toBe(200)

    const blocked = await router.fetch(new Request('http://localhost/open', { headers: { 'x-block': '1' } }))
    expect(blocked.status).toBe(403)
  })

  test('nativeRoutes does not allow broad param/wildcard routes to shadow constrained or opt-out routes', async () => {
    const router = new Router()
    router.get('/items/{id}', (req: EnhancedRequest) => new Response(`num:${req.params.id}`)).whereNumber('id')
    router.get('/items/{slug}', (req: EnhancedRequest) => new Response(`slug:${req.params.slug}`))
    router.get('/files/special', () => new Response('special')).withoutNativeDispatch()
    router.get('/files/*', (req: EnhancedRequest) => new Response(`wild:${req.params.wildcard}`))

    const server = await router.serve({ port: 0, nativeRoutes: true })
    try {
      const base = `http://localhost:${server.port}`
      expect(await (await fetch(`${base}/items/123`)).text()).toBe('num:123')
      expect(await (await fetch(`${base}/items/hello`)).text()).toBe('slug:hello')
      expect(await (await fetch(`${base}/files/special`)).text()).toBe('special')
      expect(await (await fetch(`${base}/files/a%20b/c`)).text()).toBe('wild:a b/c')
    }
    finally {
      await router.stop(true)
    }
  })

  test('nativeRoutes tracks in-flight requests during graceful drain and rejects new requests with 503', async () => {
    const router = new Router()
    let releaseHandler!: () => void
    const entered = new Promise<void>((resolve) => {
      router.get('/slow', async () => {
        resolve()
        await new Promise<void>(r => { releaseHandler = r })
        return new Response('finished')
      })
    })

    const server = await router.serve({ port: 0, nativeRoutes: true })
    const base = `http://localhost:${server.port}`

    const inFlightPromise = fetch(`${base}/slow`)
    await entered

    let shutdownRanAfterFinish = false
    let handlerDone = false
    const stopPromise = router.stop({
      drainTimeoutMs: 2000,
      onShutdown: () => {
        shutdownRanAfterFinish = handlerDone
      },
    })

    // While draining, new requests immediately receive 503 Service Unavailable
    const rejected = await fetch(`${base}/slow`)
    expect(rejected.status).toBe(503)

    // Complete the in-flight request and let drain finish cleanly
    handlerDone = true
    releaseHandler()
    const slowRes = await inFlightPromise
    expect(slowRes.status).toBe(200)
    expect(await slowRes.text()).toBe('finished')

    await stopPromise
    expect(shutdownRanAfterFinish).toBe(true)
  })

  test('compileMiddlewareChain guards against calling next() multiple times', async () => {
    const chain = compileMiddlewareChain([
      async (_req, next) => {
        await next()
        return await next()
      },
      async () => new Response('ok'),
    ])

    await expect(chain(new Request('http://localhost/') as EnhancedRequest)).rejects.toThrow('next() called multiple times')
  })

  test('RouteGroupBuilder, MiddlewareBuilder, redirectRoute(308 + params), router.route(), whereUuid/whereIn & applyRequestEnhancements', async () => {
    const router = new Router()
    ;(router as any).namedMiddleware.set('tag', (val?: string) => async (_req: EnhancedRequest, next: any) => {
      const res = await next()
      const h = new Headers(res?.headers)
      h.set('X-Tag', val ?? '')
      return new Response(res?.body, { status: res?.status ?? 200, headers: h })
    })
    // Colon inside middleware parameter value is preserved
    router.middlewareGroup('tagged', ['tag:https://example.com:8443'])
    router.middlewareGroupRoutes('tagged').get('/grouped', () => new Response('ok'))

    const groupedRes = await router.fetch(new Request('http://localhost/grouped'))
    expect(groupedRes.status).toBe(200)
    expect(groupedRes.headers.get('x-tag')).toBe('https://example.com:8443')

    // Unknown middleware throws in middlewareGroup
    expect(() => router.middlewareGroup('bad', ['nonexistent_mw'])).toThrow('Unknown middleware')

    // redirectRoute interpolates params and handles POST for 308
    router.redirectRoute('/old/{id}', '/new/{id}', 308)
    const redir = await router.fetch(new Request('http://localhost/old/42', { method: 'POST' }))
    expect(redir.status).toBe(308)
    expect(redir.headers.get('location')).toBe('/new/42')

    // router.route throws on missing required param
    router.get('/users/{id}', () => new Response('u'), 'web', 'users.show')
    expect(() => router.route('users.show', {})).toThrow('Missing required route parameter "id"')
    expect(router.route('users.show', { id: '7' })).toBe('/users/7')

    // whereUuid accepts uppercase UUIDs and whereIn([]) matches nothing
    router.get('/uuid/{id}', () => new Response('uuid-ok')).whereUuid('id')
    router.get('/empty-in/{val}', () => new Response('nope')).whereIn('val', [])
    expect((await router.fetch(new Request('http://localhost/uuid/550E8400-E29B-41D4-A716-446655440000'))).status).toBe(200)
    expect((await router.fetch(new Request('http://localhost/empty-in/anything'))).status).toBe(404)

    // applyRequestEnhancements updates params on already-enhanced request
    const req = applyRequestEnhancements(new Request('http://localhost/x'), { a: '1' })
    applyRequestEnhancements(req, { b: '2' })
    expect(req.params).toEqual({ a: '1', b: '2' })
  })
})
