import { describe, expect, it } from 'bun:test'
import * as CacheSubpath from '../src/cache'
import * as ModelBindingSubpath from '../src/model-binding/index'
import * as ObservabilitySubpath from '../src/observability'
import {
  CorrelationManager,
  createMetricsMiddleware,
  createTracingMiddleware,
  DistributedTracer,
  getTracer,
  HealthCheckManager,
  initializeMetrics,
  initializeTracer,
  MetricsRegistry,
  ObservabilityManager,
} from '../src/observability'

describe('P2-9c: Observability Hardening & Subpath Exports', () => {
  it('sanitizes Prometheus label names, preserves both unlabeled & labeled series, and reads req.route.path', async () => {
    const reg = new MetricsRegistry({ enableDefaultMetrics: false, collectInterval: 0 })
    const counter = reg.createCounter('events', 'Total events')
    counter.inc(2)
    counter.inc(3, { 'bad-key': 'ok', '1digit': 'v' })
    const prom = counter.toPrometheusString()
    expect(prom).toContain('events 2\n')
    expect(prom).toContain('events{_1digit="v",bad_key="ok"} 3\n')

    const globalReg = initializeMetrics({ enableDefaultMetrics: true, collectInterval: 0 })
    const mw = createMetricsMiddleware()
    const req = new Request('http://localhost/projects/42') as any
    req.route = { path: '/projects/{id}' }
    await mw(req, async () => new Response('ok'))
    expect(globalReg.toPrometheusString()).toContain('path="/projects/{id}"')
    globalReg.stop()
    reg.stop()
  })

  it('sets accurate sampled flag in injectTraceContext, validates Jaeger/B3 hex, tracks active span via AsyncLocalStorage, and batches OTLP export', async () => {
    const exportedBatches: any[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      exportedBatches.push(JSON.parse(String(init?.body)))
      return new Response('ok', { status: 200 })
    }) as any

    try {
      const unsampled = new DistributedTracer({
        serviceName: 'unsampled-svc',
        sampleRate: 0,
        enableConsoleExporter: false,
      })
      const uSpan = unsampled.startTrace('op')
      const hdrs: Record<string, string> = {}
      unsampled.injectTraceContext(uSpan, hdrs)
      expect(hdrs.traceparent.endsWith('-00')).toBe(true)

      // Strict hex validation for Jaeger and B3
      expect(unsampled.extractTraceContext(new Headers({ 'uber-trace-id': 'nothex:1234:0:1' }))).toBeNull()
      expect(unsampled.extractTraceContext(new Headers({ 'x-b3-traceid': 'zzz', 'x-b3-spanid': '1234567890abcdef' }))).toBeNull()
      const validB3 = unsampled.extractTraceContext(new Headers({
        'x-b3-traceid': '0123456789abcdef0123456789abcdef',
        'x-b3-spanid': '0123456789abcdef',
        'x-b3-sampled': '1',
      }))
      expect(validB3?.flags).toBe(1)

      // Batched OTLP export + AsyncLocalStorage active span
      const tracer = initializeTracer({
        serviceName: 'batch-svc',
        sampleRate: 1,
        enableConsoleExporter: false,
        enableOTLPExporter: true,
        otlpEndpoint: 'http://otel.test',
        otlpBatchSize: 2,
        otlpFlushIntervalMs: 0,
      })

      let observedActiveSpanId: string | undefined
      const mw = createTracingMiddleware()
      await mw(new Request('http://localhost/one') as any, async () => {
        observedActiveSpanId = tracer.getActiveSpan()?.spanId
        return new Response('ok')
      })
      expect(observedActiveSpanId).toBeDefined()
      expect(exportedBatches.length).toBe(0) // buffered (1 < batchSize 2)

      await mw(new Request('http://localhost/two') as any, async () => new Response('ok'))
      await tracer.shutdown()
      expect(exportedBatches.length).toBe(1)
      expect(exportedBatches[0].resourceSpans[0].scopeSpans[0].spans.length).toBe(2)
    }
    finally {
      globalThis.fetch = origFetch
    }
  })

  it('matches concurrent service calls by unique callId and honors logLevel in CorrelationManager', () => {
    const logs: string[] = []
    const origLog = console.log
    console.log = (...args: any[]) => logs.push(args.join(' '))

    try {
      const mgr = new CorrelationManager({ enableLogging: true, logLevel: 'error' })
      const ctx = mgr.extractContext(new Request('http://localhost/work') as any)
      // logLevel: 'error' suppresses info/debug logs
      expect(logs.length).toBe(0)

      const id1 = mgr.recordServiceCall({ serviceName: 'api', method: 'GET', url: 'http://api/1', correlationId: ctx.correlationId })
      const id2 = mgr.recordServiceCall({ serviceName: 'api', method: 'GET', url: 'http://api/2', correlationId: ctx.correlationId })

      // Complete call 2 BEFORE call 1 — must match call 2 specifically!
      mgr.completeServiceCall(ctx.correlationId, 'api', 201, undefined, { which: 2 }, id2)
      mgr.completeServiceCall(ctx.correlationId, 'api', 500, 'fail-1', { which: 1 }, id1)

      const calls = mgr.getServiceCalls(ctx.correlationId)
      expect(calls[0]!.id).toBe(id1)
      expect(calls[0]!.status).toBe(500)
      expect(calls[1]!.id).toBe(id2)
      expect(calls[1]!.status).toBe(201)
    }
    finally {
      console.log = origLog
    }
  })

  it('honors retries & TTL cache in HealthCheckManager and initializes default tracer + shutdown in ObservabilityManager', async () => {
    let attempts = 0
    const health = new HealthCheckManager({
      retries: 3,
      cacheTtlMs: 200,
      customChecks: [{
        name: 'flaky',
        check: async () => {
          attempts++
          if (attempts < 3) {
            return { status: 'unhealthy', message: 'booting', timestamp: Date.now() }
          }
          return { status: 'healthy', message: 'ready', timestamp: Date.now() }
        },
      }],
    })

    const first = await health.checkHealth()
    expect(first.status).toBe('healthy')
    expect(attempts).toBe(3) // retried until healthy!

    // Second call within 200ms hits TTL cache
    const second = await health.checkHealth()
    expect(second.timestamp).toBe(first.timestamp)
    expect(attempts).toBe(3)

    // ObservabilityManager initializes default tracer when enableTracing is true even without config.tracing
    const obs = new ObservabilityManager({
      metrics: { collectInterval: 0 },
      correlation: { enableLogging: false },
    })
    obs.initialize()
    expect(getTracer()).not.toBeNull()
    await obs.shutdown()
    expect(obs.getStatus().initialized).toBe(false)
  })

  it('exposes ./observability, ./cache, and ./model-binding barrels cleanly', () => {
    expect(typeof ObservabilitySubpath.ObservabilityManager).toBe('function')
    expect(typeof CacheSubpath.LRUCache).toBe('function')
    expect(typeof CacheSubpath.SQLiteCache).toBe('function')
    expect(typeof ModelBindingSubpath.ModelRegistry).toBe('function')
  })
})
