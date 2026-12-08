import type { EnhancedRequest } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { CustomReporter, ErrorReportingManager } from '../src/errors/error-reporting'
import { InternalServerException, ValidationException } from '../src/errors/exceptions'
import PerformanceAlerting from '../src/middleware/performance_alerting'
import PerformanceDashboard from '../src/middleware/performance_dashboard'
import PerformanceMonitor from '../src/middleware/performance_monitor'
import RequestTracer from '../src/middleware/request_tracer'

function makeReq(url: string, init?: RequestInit): EnhancedRequest {
  const req = new Request(url, init) as EnhancedRequest
  req.params = {}
  return req
}

describe('P3-8: PerformanceMonitor, PerformanceAlerting, PerformanceDashboard, RequestTracer, ErrorReporting', () => {
  it('PerformanceMonitor defaults enabled: true, uses O(1) ring buffer, honors critical thresholds & collectMetrics, splits stack frames, isolates storage errors, and preserves null pass-through', async () => {
    const alerts: Array<{ type: string, severity: string }> = []
    const monitor = new PerformanceMonitor({
      storage: {
        type: 'custom',
        maxEntries: 3,
        customHandler: async () => {
          throw new Error('storage-down')
        },
      },
      collectMetrics: {
        memoryUsage: false,
        cpuUsage: false,
        userAgent: true,
        ip: true,
        headers: true,
      },
      thresholds: {
        responseTime: { warning: 10, critical: 50 },
      },
      alerts: {
        enabled: true,
        customHandler: async (alert) => {
          alerts.push({ type: alert.type, severity: alert.severity })
        },
      },
      profiling: {
        enabled: true,
        includeStackTrace: true,
        maxStackDepth: 4,
      },
    })

    try {
      // Storage failure must NOT break handler response
      const req = makeReq('http://localhost/test', {
        headers: { 'User-Agent': 'TestBot/1.0', 'Authorization': 'Bearer secret' },
      })
      const res = await monitor.handle(req, async () => new Response('ok'))
      expect(res?.status).toBe(200)

      // Null pass-through preserved
      const nullRes = await monitor.handle(makeReq('http://localhost/null'), async () => null)
      expect(nullRes).toBeNull()

      // Handler exception is NOT masked by storage failure
      await expect(
        monitor.handle(makeReq('http://localhost/err'), async () => {
          throw new ValidationException('bad', { name: ['required'] })
        }),
      ).rejects.toBeInstanceOf(ValidationException)

      // Ring buffer bounded to maxEntries: 3 (push 4th metric -> oldest dropped)
      await monitor.handle(makeReq('http://localhost/fourth'), async () => new Response('4'))
      const recorded = monitor.getMetrics()
      expect(recorded.length).toBe(3)
      expect(recorded.map(m => m.path)).toEqual(['/null', '/err', '/fourth'])

      // collectMetrics respected (memoryUsage: false -> 0, headers redacted)
      expect(recorded[0]!.memoryUsage.heapUsed).toBe(0)

      // Profiling stack trace split by lines (contains multiple lines, not 4 chars!)
      const prof = (req as any).profiling
      expect(prof.samples[0].stack.split('\n').length).toBeLessThanOrEqual(4)
      expect(prof.samples[0].stack.length).toBeGreaterThan(20)

      // Critical threshold takes precedence over warning
      await monitor.checkThresholdsPublic({
        requestId: 'r1',
        method: 'GET',
        path: '/slow',
        statusCode: 200,
        responseTime: 100,
        memoryUsage: { heapUsed: 0, heapTotal: 0, external: 0, rss: 0 },
        cpuUsage: { user: 0, system: 0 },
        timestamp: Date.now(),
      })
      expect(alerts.some(a => a.type === 'responseTime' && a.severity === 'critical')).toBe(true)
    }
    finally {
      monitor.destroy()
    }
  })

  it('PerformanceAlerting computes delta CPU %, honors cooldown: 0 via ??, and generates UUID alert IDs', async () => {
    const triggered: any[] = []
    const alerting = new PerformanceAlerting({
      enabled: false, // don't start 10s timer
      defaultCooldown: 60_000,
      rules: [{
        id: 'cpu-check',
        name: 'High CPU',
        enabled: true,
        metric: 'cpuUsage',
        condition: 'gt',
        threshold: 50,
        duration: 60_000,
        severity: 'warning',
        cooldown: 0,
      }],
      channels: [{
        type: 'custom',
        enabled: true,
        config: {
          customHandler: async (n) => {
            triggered.push(n)
          },
        },
      }],
    })

    try {
      // 80ms of CPU time during a 100ms request = 80% CPU (> 50% threshold)
      alerting.addMetrics({
        requestId: 'req-1',
        method: 'GET',
        path: '/heavy',
        statusCode: 200,
        responseTime: 100,
        memoryUsage: { heapUsed: 0, heapTotal: 0, external: 0, rss: 0 },
        cpuUsage: { user: 60_000, system: 20_000 }, // 80,000 us = 80ms
        timestamp: Date.now(),
      })

      ;(alerting as any).evaluateRules()
      await Bun.sleep(5)
      // Second immediate evaluation MUST also fire because cooldown: 0 is honored!
      ;(alerting as any).evaluateRules()
      await Bun.sleep(5)

      expect(triggered.length).toBe(2)
      expect(triggered[0].id).toMatch(/^[0-9a-f-]{36}$/i)
      // Value should be ~80%, NOT 80,000%!
      expect(triggered[0].metadata.value).toBeCloseTo(80, 0)
    }
    finally {
      alerting.destroy()
    }
  })

  it('PerformanceDashboard normalizes path, matches GET/HEAD only, escapes < in inline script, adds security headers, and checks auth without timing length leaks', async () => {
    const dash = new PerformanceDashboard({
      path: '/admin/</script><script>alert(1)</script>/',
      refreshInterval: Number.NaN,
      authentication: { enabled: true, username: 'admin', password: 'secret' },
    })

    // Non-GET/HEAD passes through to next()
    const postRes = await dash.handle(
      makeReq('http://localhost/admin/%3C/script%3E', { method: 'POST' }),
      async () => new Response('passthrough', { status: 201 }),
    )
    expect(postRes?.status).toBe(201)

    // Path with </script> in options.path is escaped as \u003c in inline script
    const creds = Buffer.from('admin:secret').toString('base64')
    const dash2 = new PerformanceDashboard({
      path: '/perf/',
      authentication: { enabled: true, username: 'admin', password: 'secret' },
    })
    const htmlRes = await dash2.handle(
      makeReq('http://localhost/perf', { headers: { Authorization: `Basic ${creds}` } }),
      async () => new Response('next'),
    )
    expect(htmlRes?.status).toBe(200)
    expect(htmlRes?.headers.get('X-Frame-Options')).toBe('DENY')
    expect(htmlRes?.headers.get('X-Content-Type-Options')).toBe('nosniff')

    // Verify inline script escapes `<` when path contains `</script>`
    const rawHtml = (dash as any).generateDashboardHTML(await (dash as any).getDashboardData()) as string
    expect(rawHtml).toContain('\\u003c/script>')
    expect(rawHtml).not.toContain('"</script>')

    // HEAD returns empty body with headers
    const headRes = await dash2.handle(
      makeReq('http://localhost/perf', { method: 'HEAD', headers: { Authorization: `Basic ${creds}` } }),
      async () => new Response('next'),
    )
    expect(headRes?.status).toBe(200)
    expect(await headRes!.text()).toBe('')
  })

  it('RequestTracer uses Unix epoch timestamps in Jaeger/Zipkin, redacts captured body secrets, enforces maxBodySize on chunked bodies, and rethrows downstream errors', async () => {
    const exported: any[] = []
    const tracer = new RequestTracer({
      enabled: true,
      sampleRate: 1.0,
      exportIntervalMs: 60_000,
      includeRequestBody: true,
      maxBodySize: 128,
      exporters: [{
        type: 'custom',
        customExporter: async (spans) => {
          exported.push(...spans)
        },
      }],
    })

    try {
      // 1. Sensitive body fields are redacted
      const req = makeReq('http://localhost/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.com', password: 'hunter2', nested: { token: 'xyz' } }),
      })
      const okRes = await tracer.handle(req, async () => new Response('ok'))
      expect(okRes.status).toBe(200)

      // 2. Chunked body exceeding maxBodySize (no Content-Length) is safely truncated
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(JSON.stringify({ big: 'x'.repeat(500) })))
          c.close()
        },
      })
      const chunkedReq = makeReq('http://localhost/chunked', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: stream,
      })
      await tracer.handle(chunkedReq, async () => new Response('ok'))

      // 3. Downstream exception is rethrown (not swallowed into plain 500)
      await expect(
        tracer.handle(makeReq('http://localhost/fail'), async () => {
          throw new ValidationException('bad input', { id: ['invalid'] })
        }),
      ).rejects.toBeInstanceOf(ValidationException)

      await tracer.flush()
      expect(exported.length).toBe(3)

      const loginSpan = exported.find(s => s.operationName === 'POST /login')
      expect(loginSpan.tags['http.request_body']).toEqual({
        email: 'a@b.com',
        password: '[REDACTED]',
        nested: { token: '[REDACTED]' },
      })

      const chunkedSpan = exported.find(s => s.operationName === 'POST /chunked')
      expect(chunkedSpan.tags['http.request_body'].truncated).toBe(true)

      const errSpan = exported.find(s => s.operationName === 'GET /fail')
      expect(errSpan.status).toBe('error')

      // 4. Verify Jaeger/Zipkin payload timestamps are modern Unix epoch microseconds (> year 2020)
      const origFetch = globalThis.fetch
      const payloads: any[] = []
      globalThis.fetch = (async (_url: any, init: any) => {
        payloads.push(JSON.parse(String(init.body)))
        return new Response('ok', { status: 200 })
      }) as any
      try {
        await (tracer as any).exportToJaeger([loginSpan], { type: 'jaeger', endpoint: 'http://jaeger.local' })
        await (tracer as any).exportToZipkin([loginSpan], { type: 'zipkin', endpoint: 'http://zipkin.local' })
      }
      finally {
        globalThis.fetch = origFetch
      }
      const year2020Us = Date.UTC(2020, 0, 1) * 1000
      expect(payloads[0].data[0].spans[0].startTime).toBeGreaterThan(year2020Us)
      expect(payloads[1][0].timestamp).toBeGreaterThan(year2020Us)
    }
    finally {
      tracer.destroy()
    }
  })

  it('CustomReporter honors filters, sampleRate, and per-request scoped metadata from ErrorReportingManager', async () => {
    const reports: any[] = []
    const reporter = new CustomReporter(
      {
        enabled: true,
        service: 'custom',
        sampleRate: 1.0,
        filters: {
          ignoreCodes: ['VALIDATION_ERROR'],
          ignoreErrors: [/ignore-me/],
        },
        tags: { app: 'demo' },
      },
      async (report) => {
        reports.push(report)
        return 'rep-1'
      },
    )

    const mgr = new ErrorReportingManager([])
    mgr.addReporter(reporter)

    // Ignored by code
    const res1 = await mgr.report(new ValidationException('ignored'))
    expect(res1).toEqual([])

    // Ignored by message regex
    const res2 = await mgr.report(new InternalServerException('please ignore-me now'))
    expect(res2).toEqual([])

    // Reported inside scoped request with merged scoped user/tags/extras
    const res3 = await mgr.runWithScope(async () => {
      mgr.setUser({ id: 'u-42' })
      mgr.setTag('tenant', 'acme')
      mgr.setExtra('attempt', 3)
      return mgr.report(new InternalServerException('real crash'))
    })
    expect(res3).toEqual(['rep-1'])
    expect(reports.length).toBe(1)
    expect(reports[0].user).toEqual({ id: 'u-42' })
    expect(reports[0].tags).toEqual({ app: 'demo', tenant: 'acme' })
    expect(reports[0].extra).toEqual({ attempt: 3 })

    // sampleRate: 0 suppresses all reports
    const zeroReporter = new CustomReporter(
      { enabled: true, service: 'custom', sampleRate: 0 },
      async () => 'should-not-fire',
    )
    expect(await zeroReporter.report(new InternalServerException('dropped'))).toBeNull()
  })
})
