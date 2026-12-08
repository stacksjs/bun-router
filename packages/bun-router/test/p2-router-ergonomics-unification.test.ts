import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NotFoundException } from '../src/errors/exceptions'
import PerformanceAlerting from '../src/middleware/performance_alerting'
import RequestTracer from '../src/middleware/request_tracer'
import { Router } from '../src/router'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Pass 2.5: Core router unification, sync dispatch, ergonomics & lifecycle', () => {
  it('sync route handlers return Response synchronously from handleRequest with zero Promise overhead', () => {
    const router = new Router({ compression: { enabled: false } })
    router.get('/ping', () => new Response('pong'))

    const res = router.fetch(new Request('http://localhost/ping'))
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(200)
  })

  it('router.fetch works detached (WinterCG) and router.mount() composes sub-routers with middleware & constraints', async () => {
    const users = new Router()
    users.use(async (req, next) => {
      const res = await next()
      const h = new Headers(res?.headers)
      h.set('X-Sub-Mw', 'applied')
      return new Response(res?.body, { status: res?.status, headers: h })
    })
    users.get('/{id}', req => new Response(`user:${req.params.id}`)).whereNumber('id')

    const app = new Router()
    app.mount('/api/v1/users', users)

    // Detached WinterCG fetch
    const { fetch: handler } = app
    const ok = await handler(new Request('http://localhost/api/v1/users/42'))
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe('user:42')
    expect(ok.headers.get('X-Sub-Mw')).toBe('applied')

    // Constraint preserved across mount()
    const bad = await handler(new Request('http://localhost/api/v1/users/not-a-number'))
    expect(bad.status).toBe(404)
  })

  it('supports automatic RouterException.toResponse(), onError(err, req), onNotFound, and onMethodNotAllowed', async () => {
    const router = new Router()
    router.get('/boom-exc', () => {
      throw new NotFoundException('Item missing')
    })
    router.get('/only-get', () => new Response('ok'))

    // Automatic RouterException -> 404 JSON response
    const excRes = await router.handleRequest(new Request('http://localhost/boom-exc'))
    expect(excRes.status).toBe(404)

    // Custom onNotFound & onMethodNotAllowed hooks (flow through globalMiddleware)
    router.use(async (_req, next) => {
      const res = await next()
      const h = new Headers(res?.headers)
      h.set('X-Global', 'yes')
      return new Response(res?.body, { status: res?.status, headers: h })
    })
    router.onNotFound(req => new Response(`custom-404:${new URL(req.url).pathname}`, { status: 404 }))
    router.onMethodNotAllowed((_req, allowed) => new Response(`allowed:${allowed.join(',')}`, {
      status: 405,
      headers: { Allow: allowed.join(', ') },
    }))

    const nf = await router.handleRequest(new Request('http://localhost/nope'))
    expect(nf.status).toBe(404)
    expect(await nf.text()).toBe('custom-404:/nope')
    expect(nf.headers.get('X-Global')).toBe('yes')

    const mna = await router.handleRequest(new Request('http://localhost/only-get', { method: 'DELETE' }))
    expect(mna.status).toBe(405)
    expect(mna.headers.get('Allow')).toContain('GET')
    expect(mna.headers.get('X-Global')).toBe('yes')

    // Custom onError receives (error, req)
    let capturedUrl = ''
    router.onError((err, req) => {
      capturedUrl = req?.url ?? ''
      return new Response(`caught:${err.message}`, { status: 502 })
    })
    router.get('/throw', () => {
      throw new Error('explode')
    })
    const errRes = await router.handleRequest(new Request('http://localhost/throw'))
    expect(errRes.status).toBe(502)
    expect(await errRes.text()).toBe('caught:explode')
    expect(capturedUrl).toBe('http://localhost/throw')
  })

  it('static Response routes do NOT bypass global or route middleware, and nativeRoutes strips HEAD body', async () => {
    const router = new Router()
    router.disableFileRouting()
    router.disableApiRoutes()

    // Global middleware must run even on static Response routes!
    router.use(async (req, next) => {
      if (req.headers.get('x-auth') !== 'secret') {
        return new Response('Unauthorized', { status: 401 })
      }
      return next()
    })
    router.get('/secret-static', new Response('top-secret'))

    const server = await router.serve({ port: 0, nativeRoutes: true })
    try {
      const unauth = await fetch(`http://localhost:${server.port}/secret-static`)
      expect(unauth.status).toBe(401)

      const auth = await fetch(`http://localhost:${server.port}/secret-static`, {
        headers: { 'x-auth': 'secret' },
      })
      expect(auth.status).toBe(200)
      expect(await auth.text()).toBe('top-secret')

      // HEAD must strip body
      const head = await fetch(`http://localhost:${server.port}/secret-static`, {
        method: 'HEAD',
        headers: { 'x-auth': 'secret' },
      })
      expect(head.status).toBe(200)
      expect(await head.text()).toBe('')
    }
    finally {
      await router.stop(true)
    }
  })

  it('stop({ drainTimeoutMs, onShutdown }) drains in-flight requests before shutdown', async () => {
    const router = new Router()
    router.disableFileRouting()
    router.disableApiRoutes()

    const events: string[] = []
    router.get('/slow', async () => {
      events.push('start')
      await Bun.sleep(40)
      events.push('finish')
      return new Response('done')
    })

    const server = await router.serve({ port: 0 })
    const inFlight = fetch(`http://localhost:${server.port}/slow`)
    await Bun.sleep(10) // let request enter handler

    await router.stop({
      closeActiveConnections: true,
      drainTimeoutMs: 500,
      onShutdown: () => {
        events.push('shutdown')
      },
    })

    const res = await inFlight
    expect(res.status).toBe(200)
    expect(events).toEqual(['start', 'finish', 'shutdown'])
  })

  it('FileBasedRouting invokes custom config.render and PerformanceAlerting records metrics in handle()', async () => {
    const viewsDir = mkdtempSync(join(tmpdir(), 'bun-router-views-p2-'))
    tempDirs.push(viewsDir)
    writeFileSync(join(viewsDir, 'hello.html'), '<h1>raw</h1>')

    const router = new Router()
    router.disableApiRoutes()
    router.views({
      viewsPath: viewsDir,
      render: async (filePath, data) => new Response(`custom:${data.path}:${filePath.endsWith('hello.html')}`),
    })
    await (router as any)._initFileRoutes()

    const res = await router.handleRequest(new Request('http://localhost/hello'))
    expect(await res.text()).toBe('custom:/hello:true')

    // PerformanceAlerting.handle() feeds metricsBuffer
    const alerting = new PerformanceAlerting({ enabled: true })
    try {
      await alerting.handle(new Request('http://localhost/test') as any, async () => new Response('ok', { status: 200 }))
      expect((alerting as any).metricsBuffer.length).toBe(1)
    }
    finally {
      alerting.destroy()
    }

    // RequestTracer enforces maxSpans cap
    const tracer = new RequestTracer({ enabled: true, maxSpans: 2, exporters: [{ type: 'custom', customExporter: async () => {} }] })
    try {
      for (let i = 0; i < 5; i++) {
        await tracer.handle(new Request(`http://localhost/t${i}`) as any, async () => new Response('ok'))
      }
      expect((tracer as any).exportQueue.length).toBeLessThanOrEqual(2)
    }
    finally {
      tracer.destroy()
    }
  })
})
