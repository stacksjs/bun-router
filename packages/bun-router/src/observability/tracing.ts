/**
 * Observability & Monitoring - Distributed Tracing with OpenTelemetry
 *
 * Enterprise-grade distributed tracing for request correlation and performance monitoring
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { EnhancedRequest } from '../types'
import { clientAddress } from '../request/client-address'

export interface TraceConfig {
  serviceName: string
  serviceVersion?: string
  environment?: string
  endpoint?: string
  headers?: Record<string, string>
  sampleRate?: number
  maxTraces?: number
  enableConsoleExporter?: boolean
  enableJaegerExporter?: boolean
  enableOTLPExporter?: boolean
  jaegerEndpoint?: string
  otlpEndpoint?: string
  /** Number of spans to batch before flushing OTLP export (default: 50; set 1 for immediate export). */
  otlpBatchSize?: number
  /** Periodic OTLP flush interval in milliseconds (default: 5000; set 0 to disable timer). */
  otlpFlushIntervalMs?: number
  attributes?: Record<string, any>
}

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'passwd',
  'pwd',
  'auth',
  'authorization',
  'jwt',
  'session',
  'session_id',
  'sid',
])

function redactUrlForSpan(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]')
      }
    }
    if (parsed.password)
      parsed.password = 'REDACTED'
    return parsed.toString()
  }
  catch {
    return rawUrl.split('?')[0]
  }
}

function randomHexBytes(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

export interface SpanContext {
  traceId: string
  spanId: string
  parentSpanId?: string
  flags: number
  baggage?: Record<string, string>
}

export interface Span {
  traceId: string
  spanId: string
  parentSpanId?: string
  operationName: string
  startTime: number
  endTime?: number
  duration?: number
  tags: Record<string, any>
  logs: Array<{
    timestamp: number
    fields: Record<string, any>
  }>
  status: 'ok' | 'error' | 'timeout'
  statusMessage?: string
}

export interface TraceData {
  traceId: string
  spans: Span[]
  startTime: number
  endTime?: number
  duration?: number
  serviceName: string
  environment: string
  sampled?: boolean
}

/**
 * Distributed tracing implementation
 */
export class DistributedTracer {
  private config: TraceConfig
  private activeSpans: Map<string, Span> = new Map()
  private traces: Map<string, TraceData> = new Map()
  private readonly maxTraces: number
  private spanStorage = new AsyncLocalStorage<Span>()
  private otlpBuffer: Span[] = []
  private otlpFlushTimer?: ReturnType<typeof setInterval>

  constructor(config: TraceConfig) {
    this.config = {
      sampleRate: 1.0,
      environment: 'development',
      enableConsoleExporter: true,
      maxTraces: 5000,
      otlpBatchSize: 50,
      otlpFlushIntervalMs: 5000,
      ...config,
    }
    this.maxTraces = Math.max(1, this.config.maxTraces ?? 5000)

    if (
      this.config.enableOTLPExporter
      && this.config.otlpEndpoint
      && (this.config.otlpFlushIntervalMs ?? 5000) > 0
    ) {
      this.otlpFlushTimer = setInterval(() => {
        void this.flush()
      }, this.config.otlpFlushIntervalMs!)
      this.otlpFlushTimer.unref?.()
    }
  }

  /**
   * Run `fn` with `span` bound as the active span in `AsyncLocalStorage`.
   */
  runWithSpan<T>(span: Span, fn: () => T): T {
    return this.spanStorage.run(span, fn)
  }

  /**
   * Return the active span bound in the current async execution context.
   */
  getActiveSpan(): Span | undefined {
    return this.spanStorage.getStore()
  }

  /**
   * Generate cryptographically random 16-byte (32-hex) trace ID
   */
  generateTraceId(): string {
    return randomHexBytes(16)
  }

  /**
   * Generate cryptographically random 8-byte (16-hex) span ID
   */
  generateSpanId(): string {
    return randomHexBytes(8)
  }

  /**
   * Start a new trace
   */
  startTrace(operationName: string, parentContext?: SpanContext): Span {
    const traceId = parentContext?.traceId || this.generateTraceId()
    const spanId = this.generateSpanId()

    const span: Span = {
      traceId,
      spanId,
      parentSpanId: parentContext?.spanId,
      operationName,
      startTime: Date.now(),
      tags: {
        'service.name': this.config.serviceName,
        'service.version': this.config.serviceVersion || '1.0.0',
        'environment': this.config.environment,
        ...this.config.attributes,
      },
      logs: [],
      status: 'ok',
    }

    this.activeSpans.set(spanId, span)

    // Initialize trace data if not exists (with bounded capacity)
    if (!this.traces.has(traceId)) {
      if (this.traces.size >= this.maxTraces) {
        const oldestKey = this.traces.keys().next().value
        if (oldestKey !== undefined) {
          this.traces.delete(oldestKey)
        }
      }
      const sampled = parentContext !== undefined
        ? (parentContext.flags & 1) === 1
        : this.shouldSample()
      this.traces.set(traceId, {
        traceId,
        spans: [],
        startTime: Date.now(),
        serviceName: this.config.serviceName,
        environment: this.config.environment || 'development',
        sampled,
      })
    }

    return span
  }

  /**
   * Start a child span
   */
  startChildSpan(operationName: string, parentSpan: Span): Span {
    const parentTrace = this.traces.get(parentSpan.traceId)
    return this.startTrace(operationName, {
      traceId: parentSpan.traceId,
      spanId: parentSpan.spanId,
      flags: parentTrace?.sampled === false ? 0 : 1,
    })
  }

  /**
   * Finish a span
   */
  finishSpan(span: Span): void {
    span.endTime = Date.now()
    span.duration = span.endTime - span.startTime

    // Add span to trace
    const trace = this.traces.get(span.traceId)
    if (trace) {
      trace.spans.push({ ...span })

      // Update trace end time and duration
      trace.endTime = Math.max(trace.endTime || 0, span.endTime)
      if (trace.startTime) {
        trace.duration = trace.endTime - trace.startTime
      }
    }

    this.activeSpans.delete(span.spanId)

    // Export span consistently with trace-level sampling decision
    const isSampled = trace?.sampled ?? this.shouldSample()
    if (isSampled) {
      this.exportSpan(span)
    }
  }

  /**
   * Add tags to span
   */
  setSpanTags(span: Span, tags: Record<string, any>): void {
    Object.assign(span.tags, tags)
  }

  /**
   * Add log to span
   */
  logToSpan(span: Span, fields: Record<string, any>): void {
    span.logs.push({
      timestamp: Date.now(),
      fields,
    })
  }

  /**
   * Set span status
   */
  setSpanStatus(span: Span, status: 'ok' | 'error' | 'timeout', message?: string): void {
    span.status = status
    if (message) {
      span.statusMessage = message
    }
  }

  /**
   * Extract trace context from headers
   */
  extractTraceContext(headers: Headers): SpanContext | null {
    // Support for multiple trace header formats
    const traceParent = headers.get('traceparent')
    const jaegerTrace = headers.get('uber-trace-id')
    const b3Trace = headers.get('x-b3-traceid')

    if (traceParent) {
      return this.parseTraceParent(traceParent)
    }

    if (jaegerTrace) {
      return this.parseJaegerTrace(jaegerTrace)
    }

    if (b3Trace) {
      return this.parseB3Trace(headers)
    }

    return null
  }

  /**
   * Inject trace context into headers (reflects trace-level sampled flag)
   */
  injectTraceContext(span: Span, headers: Record<string, string>): void {
    const trace = this.traces.get(span.traceId)
    const sampledFlag = trace?.sampled === false ? '00' : '01'
    const traceParent = `00-${span.traceId}-${span.spanId}-${sampledFlag}`
    headers.traceparent = traceParent

    // Add correlation ID
    headers['x-correlation-id'] = span.traceId
    headers['x-span-id'] = span.spanId
  }

  /**
   * Parse W3C traceparent header
   */
  private parseTraceParent(traceParent: string): SpanContext | null {
    const parts = traceParent.trim().split('-')
    if (parts.length !== 4)
      return null

    const [version, traceId, spanId, flags] = parts
    if (version !== '00')
      return null
    if (!/^[0-9a-f]{32}$/i.test(traceId) || /^0+$/.test(traceId))
      return null
    if (!/^[0-9a-f]{16}$/i.test(spanId) || /^0+$/.test(spanId))
      return null
    if (!/^[0-9a-f]{2}$/i.test(flags))
      return null

    return {
      traceId: traceId.toLowerCase(),
      spanId: spanId.toLowerCase(),
      flags: Number.parseInt(flags, 16),
    }
  }

  /**
   * Parse Jaeger trace header (strictly validates hex format)
   */
  private parseJaegerTrace(jaegerTrace: string): SpanContext | null {
    const parts = jaegerTrace.trim().split(':')
    if (parts.length < 4)
      return null

    const [traceId, spanId, parentSpanId, flags] = parts
    if (!/^[0-9a-f]{1,32}$/i.test(traceId) || /^0+$/.test(traceId))
      return null
    if (!/^[0-9a-f]{1,16}$/i.test(spanId) || /^0+$/.test(spanId))
      return null
    if (parentSpanId !== '0' && !/^[0-9a-f]{1,16}$/i.test(parentSpanId))
      return null
    if (!/^[0-9a-f]{1,2}$/i.test(flags))
      return null

    return {
      traceId: traceId.toLowerCase().padStart(32, '0'),
      spanId: spanId.toLowerCase().padStart(16, '0'),
      parentSpanId: parentSpanId !== '0' ? parentSpanId.toLowerCase().padStart(16, '0') : undefined,
      flags: Number.parseInt(flags, 16),
    }
  }

  /**
   * Parse B3 trace headers (strictly validates hex format)
   */
  private parseB3Trace(headers: Headers): SpanContext | null {
    const traceId = headers.get('x-b3-traceid')?.trim()
    const spanId = headers.get('x-b3-spanid')?.trim()
    const parentSpanId = headers.get('x-b3-parentspanid')?.trim()
    const flags = (headers.get('x-b3-flags') || headers.get('x-b3-sampled'))?.trim()

    if (!traceId || !spanId)
      return null
    if (!/^[0-9a-f]{16}$|^[0-9a-f]{32}$/i.test(traceId) || /^0+$/.test(traceId))
      return null
    if (!/^[0-9a-f]{16}$/i.test(spanId) || /^0+$/.test(spanId))
      return null
    if (parentSpanId && (!/^[0-9a-f]{16}$/i.test(parentSpanId) || /^0+$/.test(parentSpanId)))
      return null

    const parsedFlags = flags === '1' || flags === 'true' ? 1 : (flags && /^[0-9a-f]{1,2}$/i.test(flags) ? Number.parseInt(flags, 16) : 0)

    return {
      traceId: traceId.toLowerCase().padStart(32, '0'),
      spanId: spanId.toLowerCase().padStart(16, '0'),
      parentSpanId: parentSpanId?.toLowerCase().padStart(16, '0'),
      flags: parsedFlags,
    }
  }

  /**
   * Check if trace should be sampled
   */
  private shouldSample(): boolean {
    const rate = this.config.sampleRate ?? 1.0
    if (rate <= 0)
      return false
    if (rate >= 1)
      return true
    return Math.random() < rate
  }

  /**
   * Export span to configured exporters
   */
  private exportSpan(span: Span): void {
    if (this.config.enableConsoleExporter) {
      this.exportToConsole(span)
    }

    if (this.config.enableJaegerExporter && this.config.jaegerEndpoint) {
      this.exportToJaeger(span)
    }

    if (this.config.enableOTLPExporter && this.config.otlpEndpoint) {
      this.enqueueOTLPSpan(span)
    }
  }

  private enqueueOTLPSpan(span: Span): void {
    this.otlpBuffer.push({ ...span })
    const batchSize = Math.max(1, this.config.otlpBatchSize ?? 50)
    if (this.otlpBuffer.length >= batchSize) {
      void this.flush()
    }
  }

  /**
   * Flush all buffered spans to the configured OTLP endpoint in a single batch.
   */
  async flush(): Promise<void> {
    if (this.otlpBuffer.length === 0 || !this.config.enableOTLPExporter || !this.config.otlpEndpoint) {
      return
    }
    const batch = this.otlpBuffer.splice(0, this.otlpBuffer.length)
    await this.exportBatchToOTLP(batch)
  }

  /**
   * Stop background timers and flush any remaining buffered spans.
   */
  async shutdown(): Promise<void> {
    if (this.otlpFlushTimer) {
      clearInterval(this.otlpFlushTimer)
      this.otlpFlushTimer = undefined
    }
    await this.flush()
  }

  /**
   * Export to console
   */
  private exportToConsole(span: Span): void {
    console.log(`[TRACE] ${span.operationName}`, {
      traceId: span.traceId,
      spanId: span.spanId,
      duration: span.duration,
      status: span.status,
      tags: span.tags,
    })
  }

  /**
   * Export to Jaeger (simplified)
   */
  private async exportToJaeger(span: Span): Promise<void> {
    try {
      const jaegerSpan = {
        traceID: span.traceId,
        spanID: span.spanId,
        parentSpanID: span.parentSpanId,
        operationName: span.operationName,
        startTime: span.startTime * 1000, // microseconds
        duration: (span.duration || 0) * 1000,
        tags: Object.entries(span.tags).map(([key, value]) => ({
          key,
          type: typeof value === 'string' ? 'string' : 'number',
          value: String(value),
        })),
        logs: span.logs.map(log => ({
          timestamp: log.timestamp * 1000,
          fields: Object.entries(log.fields).map(([key, value]) => ({
            key,
            value: String(value),
          })),
        })),
        process: {
          serviceName: this.config.serviceName,
          tags: [
            { key: 'service.version', value: this.config.serviceVersion || '1.0.0' },
            { key: 'environment', value: this.config.environment || 'development' },
          ],
        },
      }

      const res = await fetch(`${this.config.jaegerEndpoint}/api/traces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.config.headers,
        },
        body: JSON.stringify({
          data: [{
            traceID: span.traceId,
            spans: [jaegerSpan],
          }],
        }),
      })
      await res.body?.cancel?.()
    }
    catch (error) {
      console.error('Failed to export to Jaeger:', error)
    }
  }

  /**
   * Export a batch of spans to OTLP/HTTP JSON endpoint (OTLP v1 spec)
   */
  private async exportBatchToOTLP(spans: Span[]): Promise<void> {
    if (spans.length === 0)
      return
    try {
      const otlpSpans = spans.map((span) => {
        const startNano = (BigInt(Math.trunc(span.startTime)) * 1_000_000n).toString()
        const endNano = (BigInt(Math.trunc(span.endTime || span.startTime)) * 1_000_000n).toString()

        return {
          traceId: span.traceId,
          spanId: span.spanId,
          parentSpanId: span.parentSpanId || undefined,
          name: span.operationName,
          kind: 2, // SPAN_KIND_SERVER
          startTimeUnixNano: startNano,
          endTimeUnixNano: endNano,
          attributes: Object.entries(span.tags).map(([key, value]) => ({
            key,
            value: {
              stringValue: String(value),
            },
          })),
          events: span.logs.map(log => ({
            timeUnixNano: (BigInt(Math.trunc(log.timestamp)) * 1_000_000n).toString(),
            name: 'log',
            attributes: Object.entries(log.fields).map(([key, value]) => ({
              key,
              value: { stringValue: String(value) },
            })),
          })),
          status: {
            code: span.status === 'ok' ? 1 : 2,
            message: span.statusMessage,
          },
        }
      })

      const res = await fetch(`${this.config.otlpEndpoint}/v1/traces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.config.headers,
        },
        body: JSON.stringify({
          resourceSpans: [{
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: this.config.serviceName } },
                { key: 'service.version', value: { stringValue: this.config.serviceVersion || '1.0.0' } },
              ],
            },
            scopeSpans: [{
              scope: {
                name: 'bun-router',
                version: '1.0.0',
              },
              spans: otlpSpans,
            }],
          }],
        }),
      })
      await res.body?.cancel?.()
    }
    catch (error) {
      console.error('Failed to export to OTLP:', error)
    }
  }

  /**
   * Get active spans
   */
  getActiveSpans(): Span[] {
    return Array.from(this.activeSpans.values())
  }

  /**
   * Get trace by ID
   */
  getTrace(traceId: string): TraceData | undefined {
    return this.traces.get(traceId)
  }

  /**
   * Get all traces
   */
  getAllTraces(): TraceData[] {
    return Array.from(this.traces.values())
  }

  /**
   * Clear old traces (cleanup)
   */
  cleanup(maxAge = 3600000): void { // 1 hour default
    const cutoff = Date.now() - maxAge

    for (const [traceId, trace] of this.traces.entries()) {
      if (trace.startTime < cutoff) {
        this.traces.delete(traceId)
      }
    }
  }
}

/**
 * Global tracer instance
 */
let globalTracer: DistributedTracer | null = null

/**
 * Initialize global tracer
 */
export function initializeTracer(config: TraceConfig): DistributedTracer {
  globalTracer = new DistributedTracer(config)
  return globalTracer
}

/**
 * Get global tracer
 */
export function getTracer(): DistributedTracer | null {
  return globalTracer
}

/**
 * Tracing middleware factory
 */
export function createTracingMiddleware(_config?: Partial<TraceConfig>) {
  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    const tracer = getTracer()
    if (!tracer) {
      return await next()
    }

    // Extract parent context from headers
    const parentContext = tracer.extractTraceContext(req.headers)

    // Start span for this request
    const span = tracer.startTrace(`${req.method} ${new URL(req.url).pathname}`, parentContext || undefined)

    // Add request tags (redacting sensitive query parameters)
    tracer.setSpanTags(span, {
      'http.method': req.method,
      'http.url': redactUrlForSpan(req.url),
      'http.user_agent': req.headers.get('user-agent') || '',
      'http.remote_addr': clientAddress(req) ?? 'unknown',
    })

    // Add span to request for access in handlers
    ;(req as any).span = span
    ;(req as any).tracer = tracer

    let response: Response
    try {
      response = await tracer.runWithSpan(span, () => next())

      // Add response tags
      tracer.setSpanTags(span, {
        'http.status_code': response.status,
        'http.response.size': response.headers.get('content-length') || '0',
      })

      // Set span status based on response
      if (response.status >= 400) {
        tracer.setSpanStatus(span, 'error', `HTTP ${response.status}`)
      }
      else {
        tracer.setSpanStatus(span, 'ok')
      }
    }
    catch (error) {
      // Log error and set span status
      tracer.logToSpan(span, {
        level: 'error',
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      })

      tracer.setSpanStatus(span, 'error', error instanceof Error ? error.message : String(error))
      throw error
    }
    finally {
      // Finish span
      tracer.finishSpan(span)
    }

    // Inject trace context into response headers
    const responseHeaders = new Headers(response.headers)
    const traceHeaders: Record<string, string> = {}
    tracer.injectTraceContext(span, traceHeaders)

    Object.entries(traceHeaders).forEach(([key, value]) => {
      responseHeaders.set(key, value)
    })

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    })
  }
}

/**
 * Trace helper functions
 */
export const TraceHelpers = {
  /**
   * Start a span within a request context
   */
  startSpan: (req: EnhancedRequest, operationName: string): Span | null => {
    const tracer = (req as any).tracer as DistributedTracer
    const parentSpan = (req as any).span as Span

    if (!tracer || !parentSpan)
      return null

    return tracer.startChildSpan(operationName, parentSpan)
  },

  /**
   * Finish a span
   */
  finishSpan: (req: EnhancedRequest, span: Span): void => {
    const tracer = (req as any).tracer as DistributedTracer
    if (tracer) {
      tracer.finishSpan(span)
    }
  },

  /**
   * Add tags to current span
   */
  addTags: (req: EnhancedRequest, tags: Record<string, any>): void => {
    const tracer = (req as any).tracer as DistributedTracer
    const span = (req as any).span as Span

    if (tracer && span) {
      tracer.setSpanTags(span, tags)
    }
  },

  /**
   * Log to current span
   */
  log: (req: EnhancedRequest, fields: Record<string, any>): void => {
    const tracer = (req as any).tracer as DistributedTracer
    const span = (req as any).span as Span

    if (tracer && span) {
      tracer.logToSpan(span, fields)
    }
  },
}
