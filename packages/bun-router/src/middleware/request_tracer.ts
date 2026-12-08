import type { EnhancedRequest, NextFunction } from '../types'
import process from 'node:process'
import { config } from '../config'
import { getNodeCrypto } from '../crypto'
import { BodyTooLargeError, readBoundedText } from '../request/bounded-body'

const SAFE_TRACE_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/
const REDACTED_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-api-key', 'proxy-authorization'])
const REDACTED_QUERY_KEYS = new Set(['token', 'key', 'api_key', 'apikey', 'secret', 'password', 'code', 'access_token'])
const REDACTED_BODY_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'api_key',
  'apikey',
  'authorization',
  'creditcard',
  'credit_card',
  'cardnumber',
  'card_number',
  'cvv',
  'ssn',
])

function redactSensitiveBody(value: unknown, depth: number = 0): unknown {
  if (value === null || value === undefined || typeof value !== 'object' || depth > 8) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => redactSensitiveBody(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACTED_BODY_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redactSensitiveBody(v, depth + 1)
  }
  return out
}

export interface TraceSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  operationName: string
  startTime: number
  endTime?: number
  duration?: number
  tags: Record<string, unknown>
  logs: Array<{
    timestamp: number
    level: 'debug' | 'info' | 'warn' | 'error'
    message: string
    fields?: Record<string, unknown>
  }>
  status: 'ok' | 'error' | 'timeout'
  error?: string
  stackTrace?: string[]
}

/**
 * Destination for exported spans. `endpoint`/`headers` configure the
 * HTTP-based exporters (jaeger/zipkin/otlp); `customExporter` receives
 * the spans directly.
 */
export interface TraceExporterConfig {
  type: 'console' | 'jaeger' | 'zipkin' | 'otlp' | 'custom'
  endpoint?: string
  headers?: Record<string, string>
  customExporter?: (spans: TraceSpan[]) => Promise<void>
}

export interface TracingOptions {
  enabled?: boolean
  sampleRate?: number
  maxSpans?: number
  exportIntervalMs?: number
  includeHeaders?: boolean
  includeQueryParams?: boolean
  includeRequestBody?: boolean
  includeResponseBody?: boolean
  maxBodySize?: number
  exporters?: TraceExporterConfig[]
  propagation?: {
    enabled?: boolean
    headers?: string[]
  }
}

export default class RequestTracer {
  private options: TracingOptions
  private spans: Map<string, TraceSpan> = new Map()
  private activeSpans: Map<string, string> = new Map() // requestId -> spanId
  private exportQueue: TraceSpan[] = []
  private exportInterval?: ReturnType<typeof setInterval>
  private activeExportPromise: Promise<void> | null = null

  constructor(options: TracingOptions = {}) {
    const tracingConfig = (config.server?.performance?.monitoring as any)?.tracing || {}

    this.options = {
      enabled: options.enabled ?? tracingConfig.enabled ?? false,
      sampleRate: options.sampleRate ?? tracingConfig.sampleRate ?? 1.0,
      maxSpans: options.maxSpans ?? 10000,
      exportIntervalMs: options.exportIntervalMs ?? 5000,
      includeHeaders: options.includeHeaders ?? false,
      includeQueryParams: options.includeQueryParams ?? true,
      includeRequestBody: options.includeRequestBody ?? false,
      includeResponseBody: options.includeResponseBody ?? false,
      maxBodySize: options.maxBodySize ?? 1024 * 1024, // 1MB
      exporters: options.exporters ?? [{ type: 'console' }],
      propagation: {
        enabled: true,
        headers: ['x-trace-id', 'x-span-id', 'x-parent-span-id'],
        ...options.propagation,
      },
    }

    if (this.options.enabled) {
      this.startExportInterval()
    }
  }

  private startExportInterval(): void {
    const intervalMs = Math.max(50, this.options.exportIntervalMs ?? 5000)
    this.exportInterval = setInterval(async () => {
      try {
        await this.exportSpans()
      }
      catch (error) {
        console.warn('Error exporting spans:', error)
      }
    }, intervalMs)
    // Background export must not keep the process alive
    this.exportInterval.unref?.()
  }

  private shouldSample(): boolean {
    const rate = this.options.sampleRate ?? 1.0
    if (rate <= 0)
      return false
    if (rate >= 1)
      return true
    return Math.random() < rate
  }

  private generateId(): string {
    return getNodeCrypto().randomBytes(16).toString('hex')
  }

  private extractPropagationHeaders(req: EnhancedRequest): {
    traceId?: string
    parentSpanId?: string
  } {
    if (!this.options.propagation?.enabled) {
      return {}
    }

    const headers = this.options.propagation.headers || []
    let traceId: string | undefined

    // Try to find a safe trace ID from configured trace headers (never read x-span-id as traceId)
    for (const header of headers) {
      if (header.toLowerCase().includes('span-id'))
        continue
      const value = req.headers.get(header)
      if (value && SAFE_TRACE_ID_REGEX.test(value)) {
        traceId = value
        break
      }
    }

    // Look for validated parent span ID
    const rawParent = req.headers.get('x-parent-span-id')
    const parentSpanId = rawParent && SAFE_TRACE_ID_REGEX.test(rawParent) ? rawParent : undefined

    return { traceId, parentSpanId }
  }

  private async captureRequestBody(req: EnhancedRequest): Promise<unknown> {
    if (!this.options.includeRequestBody)
      return undefined

    const maxBytes = this.options.maxBodySize ?? 1024 * 1024
    try {
      const contentType = (req.headers.get('content-type') || '').toLowerCase()
      if (!contentType.includes('application/json')
        && !contentType.includes('application/x-www-form-urlencoded')
        && !contentType.includes('text/')) {
        return undefined
      }

      // Stream-bounded read protects against chunked / missing Content-Length payloads
      const text = await readBoundedText(req, maxBytes)

      if (contentType.includes('application/json')) {
        return redactSensitiveBody(JSON.parse(text))
      }
      if (contentType.includes('application/x-www-form-urlencoded')) {
        const params = new URLSearchParams(text)
        const result: Record<string, string> = {}
        for (const [key, value] of params.entries()) {
          result[key] = REDACTED_BODY_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : value
        }
        return result
      }
      return text
    }
    catch (error) {
      if (error instanceof BodyTooLargeError) {
        return { truncated: true, reason: 'Body too large', maxBytes }
      }
      return { error: 'Failed to capture body', message: error instanceof Error ? error.message : String(error) }
    }
  }

  private async captureResponseBody(response: Response): Promise<unknown> {
    if (!this.options.includeResponseBody)
      return undefined

    const maxBytes = this.options.maxBodySize ?? 1024 * 1024
    try {
      const contentType = (response.headers.get('content-type') || '').toLowerCase()
      if (!contentType.includes('application/json') && !contentType.includes('text/')) {
        return undefined
      }

      const text = await readBoundedText(response, maxBytes)
      if (contentType.includes('application/json')) {
        return redactSensitiveBody(JSON.parse(text))
      }
      return text
    }
    catch (error) {
      if (error instanceof BodyTooLargeError) {
        return { truncated: true, reason: 'Body too large', maxBytes }
      }
      return { error: 'Failed to capture body', message: error instanceof Error ? error.message : String(error) }
    }
  }

  private createSpan(
    traceId: string,
    spanId: string,
    operationName: string,
    parentSpanId?: string,
  ): TraceSpan {
    return {
      traceId,
      spanId,
      parentSpanId,
      operationName,
      startTime: performance.now(),
      tags: {},
      logs: [],
      status: 'ok',
    }
  }

  private addSpanTag(spanId: string, key: string, value: unknown): void {
    const span = this.spans.get(spanId)
    if (span) {
      span.tags[key] = value
    }
  }

  private addSpanLog(
    spanId: string,
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    fields?: Record<string, any>,
  ): void {
    const span = this.spans.get(spanId)
    if (span) {
      span.logs.push({
        timestamp: performance.now(),
        level,
        message,
        fields,
      })
    }
  }

  private finishSpan(spanId: string, status: 'ok' | 'error' | 'timeout' = 'ok', error?: string): void {
    const span = this.spans.get(spanId)
    if (span) {
      span.endTime = performance.now()
      span.duration = span.endTime - span.startTime
      span.status = status
      if (error) {
        span.error = error
        if (this.options.includeHeaders) {
          span.stackTrace = new Error('Trace error stack').stack?.split('\n')
        }
      }

      // Move to export queue (bounded by maxSpans so offline exporters never leak memory)
      const maxSpans = this.options.maxSpans ?? 10000
      if (this.exportQueue.length >= maxSpans) {
        // Drop oldest 10% in one slice instead of O(N) shift per span
        const dropCount = Math.max(1, Math.floor(maxSpans * 0.1))
        this.exportQueue = this.exportQueue.slice(dropCount)
      }
      this.exportQueue.push(span)
      this.spans.delete(spanId)
    }
  }

  private async exportSpans(): Promise<void> {
    if (this.activeExportPromise) {
      await this.activeExportPromise
      if (this.exportQueue.length === 0)
        return
    }

    const runExport = async (): Promise<void> => {
      // Drop orphaned spans: anything unfinished for over a minute will
      // never be completed (its request died mid-flight) and would pin the map forever
      if (this.spans.size > 0) {
        const cutoff = performance.now() - 60_000
        for (const [spanId, span] of this.spans) {
          if (span.endTime === undefined && span.startTime < cutoff) {
            this.spans.delete(spanId)
          }
        }
      }

      if (this.exportQueue.length === 0) {
        const finishedSpans = Array.from(this.spans.values()).filter(span => span.endTime !== undefined)
        if (finishedSpans.length > 0) {
          this.exportQueue.push(...finishedSpans)
          for (const span of finishedSpans) {
            this.spans.delete(span.spanId)
          }
        }
        if (this.exportQueue.length === 0) {
          return
        }
      }

      const spansToExport = this.exportQueue
      this.exportQueue = []

      const exporters = this.options.exporters || []
      if (exporters.length === 0) {
        this.exportToConsole(spansToExport)
        return
      }

      for (const exporter of exporters) {
        try {
          switch (exporter.type) {
            case 'console':
              this.exportToConsole(spansToExport)
              break
            case 'jaeger':
              await this.exportToJaeger(spansToExport, exporter)
              break
            case 'zipkin':
              await this.exportToZipkin(spansToExport, exporter)
              break
            case 'otlp':
              await this.exportToOtlp(spansToExport, exporter)
              break
            case 'custom':
              if (typeof exporter.customExporter === 'function') {
                await exporter.customExporter(spansToExport)
              }
              break
          }
        }
        catch (error) {
          console.warn(`Failed to export spans to ${exporter.type}:`, error)
        }
      }
    }

    this.activeExportPromise = runExport().finally(() => {
      this.activeExportPromise = null
    })
    await this.activeExportPromise
  }

  private exportToConsole(spans: TraceSpan[]): void {
    for (const span of spans) {
      // Use allowed console method
      console.warn('Trace Span:', {
        traceId: span.traceId,
        spanId: span.spanId,
        operation: span.operationName,
        duration: `${Math.round((span.duration || 0) * 100) / 100}ms`,
        status: span.status,
        tags: span.tags,
        logs: span.logs.length,
        error: span.error,
      })
    }
  }

  private async exportToJaeger(spans: TraceSpan[], exporter: TraceExporterConfig): Promise<void> {
    if (!exporter.endpoint)
      return

    const originMs = performance.timeOrigin || (Date.now() - performance.now())
    const jaegerSpans = spans.map(span => ({
      traceID: span.traceId,
      spanID: span.spanId,
      parentSpanID: span.parentSpanId,
      operationName: span.operationName,
      startTime: Math.floor((originMs + span.startTime) * 1000), // Unix epoch microseconds
      duration: Math.floor((span.duration || 0) * 1000),
      tags: Object.entries(span.tags).map(([key, value]) => ({
        key,
        type: typeof value === 'string' ? 'string' : 'number',
        value: String(value),
      })),
      logs: span.logs.map(log => ({
        timestamp: Math.floor((originMs + log.timestamp) * 1000),
        fields: [
          { key: 'level', value: log.level },
          { key: 'message', value: log.message },
          ...(log.fields ? Object.entries(log.fields).map(([k, v]) => ({ key: k, value: String(v) })) : []),
        ],
      })),
      process: {
        serviceName: 'bun-router',
        tags: [
          { key: 'hostname', value: Bun.env.HOSTNAME || 'localhost' },
          { key: 'pid', value: String(process.pid) },
        ],
      },
    }))

    await fetch(`${exporter.endpoint}/api/traces`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...exporter.headers,
      },
      body: JSON.stringify({ data: [{ spans: jaegerSpans }] }),
      signal: AbortSignal.timeout(5000),
    })
  }

  private async exportToOtlp(spans: TraceSpan[], exporter: TraceExporterConfig): Promise<void> {
    if (!exporter.endpoint)
      return

    const originMs = performance.timeOrigin || (Date.now() - performance.now())
    const otlpSpans = spans.map(span => ({
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      name: span.operationName,
      startTimeUnixNano: String(Math.floor((originMs + span.startTime) * 1_000_000)),
      endTimeUnixNano: String(Math.floor((originMs + (span.endTime ?? span.startTime)) * 1_000_000)),
      attributes: Object.entries(span.tags).map(([key, value]) => ({
        key,
        value: { stringValue: String(value) },
      })),
      status: { code: span.status === 'error' ? 2 : 1, message: span.error },
    }))

    const url = exporter.endpoint.endsWith('/v1/traces')
      ? exporter.endpoint
      : `${exporter.endpoint.replace(/\/$/, '')}/v1/traces`
    await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...exporter.headers,
      },
      body: JSON.stringify({
        resourceSpans: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'bun-router' } }] },
          scopeSpans: [{ spans: otlpSpans }],
        }],
      }),
    })
  }

  private async exportToZipkin(spans: TraceSpan[], exporter: TraceExporterConfig): Promise<void> {
    if (!exporter.endpoint)
      return

    const originMs = performance.timeOrigin || (Date.now() - performance.now())
    const zipkinSpans = spans.map(span => ({
      traceId: span.traceId,
      id: span.spanId,
      parentId: span.parentSpanId,
      name: span.operationName,
      timestamp: Math.floor((originMs + span.startTime) * 1000), // Unix epoch microseconds
      duration: Math.floor((span.duration || 0) * 1000),
      kind: 'SERVER',
      localEndpoint: {
        serviceName: 'bun-router',
      },
      tags: span.tags,
      annotations: span.logs.map(log => ({
        timestamp: Math.floor((originMs + log.timestamp) * 1000),
        value: `${log.level}: ${log.message}`,
      })),
    }))

    await fetch(`${exporter.endpoint}/api/v2/spans`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...exporter.headers,
      },
      body: JSON.stringify(zipkinSpans),
      signal: AbortSignal.timeout(5000),
    })
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    if (!this.options.enabled || !this.shouldSample()) {
      const response = await next()
      return response || new Response('Internal Server Error', { status: 500 })
    }

    const requestId = req.requestId || this.generateId()
    const propagation = this.extractPropagationHeaders(req)
    const traceId = propagation.traceId || this.generateId()
    const spanId = this.generateId()
    const url = new URL(req.url)

    // Create main request span
    const span = this.createSpan(
      traceId,
      spanId,
      `${req.method} ${url.pathname}`,
      propagation.parentSpanId,
    )

    this.spans.set(spanId, span)
    this.activeSpans.set(requestId, spanId)

    // Add trace info to request (single assignment without redundant Object.defineProperties)
    req.traceId = traceId
    req.spanId = spanId

    // Add basic tags (strip raw query string secrets from http.url)
    this.addSpanTag(spanId, 'http.method', req.method)
    this.addSpanTag(spanId, 'http.url', `${url.origin}${url.pathname}`)
    this.addSpanTag(spanId, 'http.path', url.pathname)
    this.addSpanTag(spanId, 'user_agent', req.headers.get('user-agent'))

    if (this.options.includeHeaders) {
      const headers: Record<string, string> = {}
      for (const [key, value] of req.headers.entries()) {
        headers[key] = REDACTED_HEADERS.has(key.toLowerCase()) ? '[REDACTED]' : value
      }
      this.addSpanTag(spanId, 'http.headers', headers)
    }

    if (this.options.includeQueryParams && url.searchParams.size > 0) {
      const params: Record<string, string> = {}
      for (const [key, value] of url.searchParams.entries()) {
        params[key] = REDACTED_QUERY_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : value
      }
      this.addSpanTag(spanId, 'http.query_params', params)
    }

    // Capture request body if enabled
    if (this.options.includeRequestBody && req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        const body = await this.captureRequestBody(req)
        if (body !== undefined) {
          this.addSpanTag(spanId, 'http.request_body', body)
        }
      }
      catch (error) {
        this.addSpanLog(spanId, 'warn', 'Failed to capture request body', { error: String(error) })
      }
    }

    this.addSpanLog(spanId, 'info', 'Request started')

    let response: Response
    let error: string | undefined

    try {
      const nextResponse = await next()
      response = nextResponse || new Response('Internal Server Error', { status: 500 })

      // Add response tags
      this.addSpanTag(spanId, 'http.status_code', response.status)
      this.addSpanTag(spanId, 'http.status_text', response.statusText)

      if (this.options.includeResponseBody) {
        try {
          const body = await this.captureResponseBody(response)
          if (body !== undefined) {
            this.addSpanTag(spanId, 'http.response_body', body)
          }
        }
        catch (err) {
          this.addSpanLog(spanId, 'warn', 'Failed to capture response body', { error: String(err) })
        }
      }

      this.addSpanLog(spanId, 'info', 'Request completed', {
        status: response.status,
        statusText: response.statusText,
      })

      // Mark as error if status code is 4xx or 5xx
      const isError = response.status >= 400
      if (isError) {
        this.addSpanTag(spanId, 'error', true)
        this.addSpanTag(spanId, 'error.status_code', response.status)
      }

      this.finishSpan(spanId, isError ? 'error' : 'ok', isError ? `HTTP ${response.status}` : undefined)
    }
    catch (err) {
      error = err instanceof Error ? err.message : String(err)
      this.addSpanTag(spanId, 'error', true)
      this.addSpanTag(spanId, 'error.message', error)
      this.addSpanTag(spanId, 'error.type', err instanceof Error ? err.constructor.name : 'Unknown')
      this.addSpanLog(spanId, 'error', 'Request failed', { error })

      const errorSpan = this.spans.get(spanId)
      this.finishSpan(spanId, 'error', error)
      this.activeSpans.delete(requestId)
      if (errorSpan) {
        void this.exportSpans().catch((exportErr) => {
          console.warn('Failed to export error span:', exportErr)
        })
      }

      // Rethrow so RouterException / ValidationException / error handlers process the real error
      throw err
    }

    // Cleanup
    this.activeSpans.delete(requestId)

    // Add trace headers to response safely (clone headers in case response is immutable)
    if (this.options.propagation?.enabled) {
      const newHeaders = new Headers(response.headers)
      newHeaders.set('x-trace-id', traceId)
      newHeaders.set('x-span-id', spanId)
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      })
    }

    return response
  }

  // Public API methods
  getActiveSpans(): TraceSpan[] {
    return Array.from(this.spans.values())
  }

  getSpanById(spanId: string): TraceSpan | undefined {
    return this.spans.get(spanId)
  }

  createChildSpan(parentSpanId: string, operationName: string): string | null {
    const parentSpan = this.spans.get(parentSpanId)
    if (!parentSpan)
      return null

    const childSpanId = this.generateId()
    const childSpan = this.createSpan(
      parentSpan.traceId,
      childSpanId,
      operationName,
      parentSpanId,
    )

    this.spans.set(childSpanId, childSpan)
    return childSpanId
  }

  addTag(spanId: string, key: string, value: unknown): void {
    this.addSpanTag(spanId, key, value)
  }

  addLog(spanId: string, level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Record<string, any>): void {
    this.addSpanLog(spanId, level, message, fields)
  }

  finish(spanId: string, status: 'ok' | 'error' | 'timeout' = 'ok', error?: string): void {
    this.finishSpan(spanId, status, error)
  }

  async flush(): Promise<void> {
    // Force all active spans to be finished and exported
    const activeSpanIds = Array.from(this.spans.keys())

    for (const spanId of activeSpanIds) {
      const span = this.spans.get(spanId)
      if (span && !span.endTime) {
        this.finishSpan(spanId, 'ok')
      }
    }

    await this.exportSpans()
  }

  destroy(): void {
    if (this.exportInterval) {
      clearInterval(this.exportInterval)
    }
    this.spans.clear()
    this.activeSpans.clear()
    this.exportQueue = []
  }
}

// Factory function for easy use
export function requestTracer(options: TracingOptions = {}): (req: EnhancedRequest, next: NextFunction) => Promise<Response> {
  const instance = new RequestTracer(options)
  return async (req: EnhancedRequest, next: NextFunction) => instance.handle(req, next)
}
