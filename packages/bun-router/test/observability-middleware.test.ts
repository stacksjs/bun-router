import { describe, expect, test } from 'bun:test'
import PerformanceDashboard from '../src/middleware/performance_dashboard'
import PerformanceMonitor from '../src/middleware/performance_monitor'
import RequestTracer from '../src/middleware/request_tracer'
import { ResponseCache } from '../src/middleware/response_cache'

describe('ResponseCache & Observability Middleware hardening', () => {
  test('ResponseCache respects enabled: false, refuses private/Cookie responses, handles 204, and immutable headers', async () => {
    const disabled = new ResponseCache({ enabled: false, storage: { type: 'memory' } })
    const disabledRes = await disabled.handle(new Request('http://localhost/a') as any, async () => new Response('fresh'))
    expect(disabledRes.headers.get('X-Cache')).toBeNull()

    const cache = new ResponseCache({ storage: { type: 'memory' }, ttl: { default: 60000, methods: { GET: 1000 } } })

    // Cache-Control: private must NEVER be cached
    let privCalls = 0
    const nextPriv = async () => {
      privCalls++
      return new Response(`secret-${privCalls}`, { headers: { 'Cache-Control': 'PRIVATE, max-age=60' } })
    }
    await cache.handle(new Request('http://localhost/private') as any, nextPriv)
    const priv2 = await cache.handle(new Request('http://localhost/private') as any, nextPriv)
    expect(priv2.headers.get('X-Cache')).toBe('MISS')
    expect(privCalls).toBe(2)

    // Cookie-authenticated request must not leak across users unless Cache-Control: public
    let userCalls = 0
    const nextUser = async () => new Response(`user-${++userCalls}`)
    await cache.handle(new Request('http://localhost/me', { headers: { Cookie: 'sid=userA' } }) as any, nextUser)
    const user2 = await cache.handle(new Request('http://localhost/me', { headers: { Cookie: 'sid=userB' } }) as any, nextUser)
    expect(user2.headers.get('X-Cache')).toBe('MISS')
    expect(userCalls).toBe(2)

    // 204 No Content cache hit must not crash
    const r204a = await cache.handle(new Request('http://localhost/empty') as any, async () => new Response(null, { status: 204 }))
    expect(r204a.status).toBe(204)
    const r204b = await cache.handle(new Request('http://localhost/empty') as any, async () => new Response(null, { status: 204 }))
    expect(r204b.status).toBe(204)
    expect(r204b.headers.get('X-Cache')).toBe('HIT')

    // Immutable Response (e.g. Response.redirect) must not throw on header mutation
    const redirectRes = await cache.handle(
      new Request('http://localhost/redir') as any,
      async () => Response.redirect('http://localhost/other', 302),
    )
    expect(redirectRes.status).toBe(302)
    expect(redirectRes.headers.get('X-Cache')).toBe('MISS')
  })

  test('PerformanceDashboard escapes XSS payloads in traces/alerts and handles colons in Basic passwords', async () => {
    const tracer = new RequestTracer({ enabled: true, propagation: { enabled: true, headers: ['x-trace-id'] } })
    const monitor = new PerformanceMonitor({ enabled: true, storage: { type: 'memory', maxEntries: 50 } })
    const dash = new PerformanceDashboard({
      title: 'Stats <script>alert(1)</script>',
      authentication: { enabled: true, username: 'admin', password: 'p:a:s:s' },
      performanceMonitor: monitor,
      requestTracer: tracer,
    })

    try {
      dash.addAlert('critical', '<img src=x onerror=alert(2)>')
      // Invalid basic auth fails cleanly (including malformed base64)
      const unauth = await dash.handle(
        new Request('http://localhost/performance', { headers: { Authorization: 'Basic !!!' } }) as any,
        async () => new Response('next'),
      )
      expect(unauth?.status).toBe(401)

      const creds = Buffer.from('admin:p:a:s:s').toString('base64')
      const ok = await dash.handle(
        new Request('http://localhost/performance', { headers: { Authorization: `Basic ${creds}` } }) as any,
        async () => new Response('next'),
      )
      expect(ok?.status).toBe(200)
      const html = await ok!.text()
      expect(html).not.toContain('<script>alert(1)</script>')
      expect(html).not.toContain('<img src=x onerror=alert(2)>')
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;')
    }
    finally {
      tracer.destroy()
      monitor.destroy()
    }
  })

  test('RequestTracer rejects malicious x-trace-id and redacts sensitive headers/query params', async () => {
    const exported: any[] = []
    const tracer = new RequestTracer({
      enabled: true,
      sampleRate: 1.0,
      includeHeaders: true,
      includeQueryParams: true,
      propagation: { enabled: true, headers: ['x-trace-id'] },
      exporters: [{ type: 'custom', customExporter: async spans => { exported.push(...spans) } }],
    })

    try {
      const req = new Request('http://localhost/pay?token=supersecret&page=2', {
        headers: {
          'x-trace-id': '<script>alert(1)</script>',
          'authorization': 'Bearer top-secret',
          'cookie': 'sid=abc',
        },
      }) as any
      const res = await tracer.handle(req, async () => Response.redirect('http://localhost/done', 302))
      expect(res.status).toBe(302)
      // Untrusted XSS trace id was rejected and replaced with safe hex ID
      expect(res.headers.get('x-trace-id')).not.toContain('<script>')
      expect(res.headers.get('x-trace-id')).toMatch(/^[a-f0-9]{32}$/)

      await tracer.flush()
      expect(exported.length).toBeGreaterThan(0)
      const span = exported[0]
      expect(span.tags['http.url']).toBe('http://localhost/pay')
      expect(span.tags['http.headers'].authorization).toBe('[REDACTED]')
      expect(span.tags['http.headers'].cookie).toBe('[REDACTED]')
      expect(span.tags['http.query_params'].token).toBe('[REDACTED]')
      expect(span.tags['http.query_params'].page).toBe('2')
    }
    finally {
      tracer.destroy()
    }
  })
})
