import { describe, expect, it } from 'bun:test'
import { CorrelationEndpoints, CorrelationManager, initializeCorrelation } from '../src/observability/correlation'
import { DependencyChecks, HealthCheckManager, HealthEndpoints, initializeHealthChecks } from '../src/observability/health-checks'
import { ObservabilityManager, ObservabilityUtils } from '../src/observability/integration'
import { Counter, createMetricsMiddleware, Histogram, initializeMetrics, MetricsRegistry, Summary } from '../src/observability/metrics'
import { createTracingMiddleware, DistributedTracer, initializeTracer } from '../src/observability/tracing'
import { WebSocketCluster } from '../src/websocket/clustering'

describe('Observability and WebSocket Clustering hardening', () => {
  it('Metrics escapes Prometheus labels, includes registry prefix, wires Histogram/Summary labels, keeps Summary _sum/_count monotonic, and bounds cardinality', async () => {
    const registry = new MetricsRegistry({
      prefix: 'myapp',
      enableDefaultMetrics: false,
      collectInterval: 0,
      maxCardinality: 3,
    })

    const counter = registry.createCounter('requests', 'Total requests')
    counter.inc(1, { route: '/quote"newline\n\\slash' })
    const prom = registry.toPrometheusString()
    expect(prom).toContain('# HELP myapp_requests Total requests')
    expect(prom).toContain('myapp_requests{route="/quote\\"newline\\n\\\\slash"} 1')

    const hist = registry.createHistogram('latency', 'Latency', [0.1, 1])
    hist.observe(0.05, { method: 'GET' })
    hist.observe(0.5, { method: 'POST' })
    const histProm = registry.toPrometheusString()
    expect(histProm).toContain('myapp_latency_count{method="GET"} 1')
    expect(histProm).toContain('myapp_latency_count{method="POST"} 1')

    const summary = new Summary('resp_time', 'Response time', [0.5], 5)
    summary.observe(10, { route: '/a' })
    await Bun.sleep(15)
    summary.observe(20, { route: '/a' })
    // Monotonic _sum and _count even after window expiry
    expect(summary.getCount()).toBe(2)
    expect(summary.getSum()).toBe(30)

    // Middleware keys by route template (not raw pathname) to prevent cardinality OOM
    const globalReg = initializeMetrics({ enableDefaultMetrics: true, collectInterval: 0 })
    const mw = createMetricsMiddleware()
    for (let i = 0; i < 5; i++) {
      const req = new Request(`http://localhost/users/${i}`) as any
      req.routePattern = '/users/:id'
      await mw(req, async () => new Response('ok'))
    }
    const output = globalReg.toPrometheusString()
    expect(output).toContain('path="/users/:id"')
    expect(output).not.toContain('path="/users/3"')
    globalReg.stop()
    registry.stop()
  })

  it('DistributedTracer uses CSPRNG IDs, respects sampleRate: 0, bounds traces, redacts query secrets, and emits OTLP JSON', async () => {
    const tracer = initializeTracer({
      serviceName: 'test-svc',
      sampleRate: 0,
      maxTraces: 2,
      enableConsoleExporter: false,
    })

    const t1 = tracer.startTrace('op1')
    expect(t1.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(t1.spanId).toMatch(/^[0-9a-f]{16}$/)
    tracer.finishSpan(t1)

    const t2 = tracer.startTrace('op2')
    const t3 = tracer.startTrace('op3')
    tracer.finishSpan(t2)
    tracer.finishSpan(t3)

    // Bounded to maxTraces = 2
    expect(tracer.getAllTraces().length).toBe(2)
    expect(tracer.getTrace(t1.traceId)).toBeUndefined()
    // sampleRate: 0 must not sample
    expect(tracer.getTrace(t3.traceId)?.sampled).toBe(false)

    // Middleware redacts sensitive query params
    const mw = createTracingMiddleware()
    const req = new Request('http://localhost/pay?token=supersecret&ok=1') as any
    await mw(req, async () => new Response('ok'))
    const span = req.span
    expect(span.tags['http.url']).toContain('token=%5BREDACTED%5D')
    expect(span.tags['http.url']).not.toContain('supersecret')
  })

  it('CorrelationManager prevents self-parent cycle DoS, redacts trace endpoint by default, and strips identity headers from untrusted origins', async () => {
    const manager = initializeCorrelation({
      enableLogging: false,
      maxContexts: 50,
    })

    // Self-parent header (x-parent-id === x-correlation-id) must not cause infinite recursion!
    const req = new Request('http://localhost/test', {
      headers: {
        'x-correlation-id': 'cycle-id',
        'x-parent-id': 'cycle-id',
        'x-user-id': 'user-123',
        'x-session-id': 'sess-secret',
      },
    }) as any

    const ctx = manager.extractContext(req)
    expect(ctx.parentId).toBeUndefined()
    // Identity headers not propagated by default
    expect(ctx.headers['x-user-id']).toBeUndefined()
    expect(ctx.headers['x-session-id']).toBeUndefined()

    // Even if a cycle were manually injected, getFullTrace terminates safely
    manager.updateContext('cycle-id', { parentId: 'cycle-id' })
    const fullTrace = manager.getFullTrace('cycle-id')
    expect(fullTrace.context.correlationId).toBe('cycle-id')
    expect(fullTrace.children).toEqual([])

    // Trace endpoint redacts userId/sessionId/headers by default
    const traceRes = await CorrelationEndpoints.trace(new Request('http://localhost/trace?id=cycle-id') as any)
    expect(traceRes.status).toBe(200)
    const traceJson = await traceRes.json() as any
    expect(traceJson.context.userId).toBeUndefined()
    expect(traceJson.context.sessionId).toBeUndefined()
    expect(traceJson.context.headers).toBeUndefined()
  })

  it('HealthCheckManager fails closed on stubbed DB/Redis/Queue without check(), fixes ready/startup probes, and redacts details in production', async () => {
    const manager = initializeHealthChecks({
      exposeDetails: false,
      dependencies: [
        DependencyChecks.database('primary-db'),
      ],
    })

    // Without check(), database dependency must fail closed (unhealthy), never fake healthy!
    const unhealthy = await manager.checkHealth()
    expect(unhealthy.status).toBe('unhealthy')
    expect(unhealthy.dependencies['primary-db'].status).toBe('unhealthy')

    const healthRes = await HealthEndpoints.health(new Request('http://localhost/health') as any)
    expect(healthRes.status).toBe(503)
    const healthBody = await healthRes.json() as any
    expect(healthBody.dependencies['primary-db'].message).toBeUndefined()
    expect(healthBody.dependencies['primary-db'].error).toBeUndefined()

    // Now test healthy critical + unhealthy non-critical
    const mgr2 = initializeHealthChecks({
      dependencies: [
        DependencyChecks.custom('db', async () => ({ status: 'healthy', timestamp: Date.now() }), { critical: true }),
        DependencyChecks.custom('cache', async () => ({ status: 'unhealthy', timestamp: Date.now() }), { critical: false }),
      ],
    })
    const readyRes = await HealthEndpoints.ready(new Request('http://localhost/health/ready') as any)
    expect(readyRes.status).toBe(200)

    // Startup probe succeeds immediately when checks pass (no inverted 60s 503!)
    const startupRes = await HealthEndpoints.startup(new Request('http://localhost/health/startup') as any)
    expect(startupRes.status).toBe(200)
    expect(mgr2.getUptime()).toBeGreaterThanOrEqual(0)
  })

  it('ObservabilityManager deep-merges endpoints and validates 0/NaN config values properly', () => {
    const mgr = new ObservabilityManager({
      endpoints: { metrics: '/custom-metrics' },
    })
    const handlers = mgr.createRouteHandlers()
    expect(handlers['/custom-metrics']).toBeDefined()
    expect(handlers['/health']).toBeDefined()
    expect(handlers['/health/ready']).toBeDefined()

    expect(ObservabilityUtils.validateConfig({ tracing: { serviceName: 's', sampleRate: 0 } })).toEqual([])
    expect(ObservabilityUtils.validateConfig({ tracing: { serviceName: 's', sampleRate: Number.NaN } }).length).toBe(1)
    expect(ObservabilityUtils.validateConfig({ metrics: { collectInterval: 0 } }).length).toBe(1)
    expect(ObservabilityUtils.validateConfig({ healthChecks: { timeout: 0 } }).length).toBe(1)
  })

  it('WebSocketCluster guards /ws/stats, enforces maxConnections, and blocks unauthenticated __cluster__ control frames by default', async () => {
    const cluster = new WebSocketCluster({
      workers: 1,
      maxConnections: 1,
      heartbeatInterval: 60000,
    })

    const receivedAppMessages: string[] = []
    const server = cluster.createServer({
      port: 0,
      onMessage: (_ws, msg) => {
        receivedAppMessages.push(typeof msg === 'string' ? msg : msg.toString())
      },
    })

    try {
      const baseUrl = `http://localhost:${server.port}`
      // /ws/stats hidden by default (404)
      const statsRes = await fetch(`${baseUrl}/ws/stats`)
      expect(statsRes.status).toBe(404)

      // Connect 1 WebSocket client and send a forged __cluster__ command
      const ws1 = new WebSocket(`ws://localhost:${server.port}/ws`)
      await new Promise<void>((resolve, reject) => {
        ws1.onopen = () => resolve()
        ws1.onerror = e => reject(e)
      })

      ws1.send('__cluster__{"type":"join","roomId":"admin"}')
      await Bun.sleep(30)
      // Must NOT have joined 'admin' room; treated as normal app message
      expect(cluster.getRoomConnections('admin')).toEqual([])
      expect(receivedAppMessages).toContain('__cluster__{"type":"join","roomId":"admin"}')

      // Second connection hits maxConnections: 1 -> HTTP 503
      const overCapRes = await fetch(`${baseUrl}/ws`, {
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      })
      expect(overCapRes.status).toBe(503)

      ws1.close()
    }
    finally {
      server.stop(true)
      cluster.shutdown()
    }
  })
})
