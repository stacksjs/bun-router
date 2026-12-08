/**
 * Observability & Monitoring - Custom Metrics Collection with Prometheus Format
 *
 * Enterprise-grade metrics collection and Prometheus-compatible exposition
 */

import type { EnhancedRequest } from '../types'
import process from 'node:process'

export interface MetricConfig {
  prefix?: string
  labels?: Record<string, string>
  enableDefaultMetrics?: boolean
  collectInterval?: number
  maxHistogramBuckets?: number
  maxSummaryAge?: number
  maxCardinality?: number
}

function escapePrometheusLabelValue(value: string): string {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
}

function escapePrometheusHelp(help: string): string {
  return String(help)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
}

function sanitizePrometheusLabelName(name: string): string {
  const cleaned = String(name).replace(/[^a-zA-Z0-9_]/g, '_')
  if (!cleaned)
    return '_label'
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

function formatPrometheusLabels(base: MetricLabels, extra: MetricLabels = {}): string {
  const merged = { ...base, ...extra }
  const entries = Object.entries(merged)
  if (entries.length === 0)
    return ''
  return entries
    .map(([k, v]) => [sanitizePrometheusLabelName(k), v] as const)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${escapePrometheusLabelValue(v)}"`)
    .join(',')
}

export interface MetricLabels {
  [key: string]: string
}

export interface HistogramBucket {
  le: number
  count: number
}

export interface SummaryQuantile {
  quantile: number
  value: number
}

/**
 * Base metric interface
 */
export abstract class Metric {
  public readonly name: string
  public readonly help: string
  public readonly type: string
  public readonly labels: MetricLabels

  constructor(name: string, help: string, type: string, labels: MetricLabels = {}) {
    this.name = name
    this.help = help
    this.type = type
    this.labels = labels
  }

  abstract getValue(): number | string
  abstract reset(): void
  abstract toPrometheusString(metricName?: string): string
}

/**
 * Counter metric - monotonically increasing value
 */
export class Counter extends Metric {
  private value = 0
  private hasUnlabeled = false
  private labeledCounters = new Map<string, number>()
  private readonly maxCardinality: number

  constructor(name: string, help: string, labels: MetricLabels = {}, maxCardinality = 1000) {
    super(name, help, 'counter', labels)
    this.maxCardinality = maxCardinality
  }

  inc(value = 1, labels: MetricLabels = {}): void {
    if (value < 0 || !Number.isFinite(value))
      return
    if (Object.keys(labels).length === 0) {
      this.value += value
      this.hasUnlabeled = true
    }
    else {
      const key = this.getLabelKey(labels)
      if (!this.labeledCounters.has(key) && this.labeledCounters.size >= this.maxCardinality) {
        const overflowKey = formatPrometheusLabels(this.labels, { __overflow__: 'true' })
        this.labeledCounters.set(overflowKey, (this.labeledCounters.get(overflowKey) || 0) + value)
        return
      }
      this.labeledCounters.set(key, (this.labeledCounters.get(key) || 0) + value)
    }
  }

  getValue(): number {
    return this.value
  }

  reset(): void {
    this.value = 0
    this.hasUnlabeled = false
    this.labeledCounters.clear()
  }

  private getLabelKey(labels: MetricLabels): string {
    return formatPrometheusLabels(this.labels, labels)
  }

  toPrometheusString(metricName?: string): string {
    const name = metricName || this.name
    let output = `# HELP ${name} ${escapePrometheusHelp(this.help)}\n`
    output += `# TYPE ${name} counter\n`

    if (this.hasUnlabeled || this.labeledCounters.size === 0) {
      const labelStr = Object.keys(this.labels).length > 0
        ? `{${this.getLabelKey(this.labels)}}`
        : ''
      output += `${name}${labelStr} ${this.value}\n`
    }

    for (const [labelKey, value] of this.labeledCounters.entries()) {
      output += `${name}{${labelKey}} ${value}\n`
    }

    return output
  }
}

/**
 * Gauge metric - can go up and down
 */
export class Gauge extends Metric {
  private value = 0
  private hasUnlabeled = false
  private labeledGauges = new Map<string, number>()
  private readonly maxCardinality: number

  constructor(name: string, help: string, labels: MetricLabels = {}, maxCardinality = 1000) {
    super(name, help, 'gauge', labels)
    this.maxCardinality = maxCardinality
  }

  set(value: number, labels: MetricLabels = {}): void {
    if (!Number.isFinite(value))
      return
    if (Object.keys(labels).length === 0) {
      this.value = value
      this.hasUnlabeled = true
    }
    else {
      const key = this.getLabelKey(labels)
      if (!this.labeledGauges.has(key) && this.labeledGauges.size >= this.maxCardinality) {
        return
      }
      this.labeledGauges.set(key, value)
    }
  }

  inc(value = 1, labels: MetricLabels = {}): void {
    if (!Number.isFinite(value))
      return
    if (Object.keys(labels).length === 0) {
      this.value += value
      this.hasUnlabeled = true
    }
    else {
      const key = this.getLabelKey(labels)
      if (!this.labeledGauges.has(key) && this.labeledGauges.size >= this.maxCardinality) {
        return
      }
      this.labeledGauges.set(key, (this.labeledGauges.get(key) || 0) + value)
    }
  }

  dec(value = 1, labels: MetricLabels = {}): void {
    this.inc(-value, labels)
  }

  getValue(): number {
    return this.value
  }

  reset(): void {
    this.value = 0
    this.hasUnlabeled = false
    this.labeledGauges.clear()
  }

  private getLabelKey(labels: MetricLabels): string {
    return formatPrometheusLabels(this.labels, labels)
  }

  toPrometheusString(metricName?: string): string {
    const name = metricName || this.name
    let output = `# HELP ${name} ${escapePrometheusHelp(this.help)}\n`
    output += `# TYPE ${name} gauge\n`

    if (this.hasUnlabeled || this.labeledGauges.size === 0) {
      const labelStr = Object.keys(this.labels).length > 0
        ? `{${this.getLabelKey(this.labels)}}`
        : ''
      output += `${name}${labelStr} ${this.value}\n`
    }

    for (const [labelKey, value] of this.labeledGauges.entries()) {
      output += `${name}{${labelKey}} ${value}\n`
    }

    return output
  }
}

interface HistogramSeries {
  buckets: Map<number, number>
  sum: number
  count: number
}

/**
 * Histogram metric - tracks distribution of values
 */
export class Histogram extends Metric {
  private buckets: Map<number, number> = new Map()
  private labeledSeries = new Map<string, HistogramSeries>()
  private sum = 0
  private count = 0
  private readonly bucketBounds: number[]
  private readonly maxCardinality: number

  constructor(
    name: string,
    help: string,
    buckets: number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    labels: MetricLabels = {},
    maxCardinality = 1000,
  ) {
    super(name, help, 'histogram', labels)
    this.maxCardinality = maxCardinality
    this.bucketBounds = [...buckets, Infinity].sort((a, b) => a - b)

    // Initialize buckets
    for (const bound of this.bucketBounds) {
      this.buckets.set(bound, 0)
    }
  }

  private createSeries(): HistogramSeries {
    const buckets = new Map<number, number>()
    for (const bound of this.bucketBounds) {
      buckets.set(bound, 0)
    }
    return { buckets, sum: 0, count: 0 }
  }

  observe(value: number, labels: MetricLabels = {}): void {
    if (!Number.isFinite(value))
      return

    this.sum += value
    this.count++

    // Increment aggregate buckets
    for (const bound of this.bucketBounds) {
      if (value <= bound) {
        this.buckets.set(bound, (this.buckets.get(bound) || 0) + 1)
      }
    }

    if (Object.keys(labels).length > 0) {
      let key = formatPrometheusLabels(this.labels, labels)
      if (!this.labeledSeries.has(key) && this.labeledSeries.size >= this.maxCardinality) {
        key = formatPrometheusLabels(this.labels, { __overflow__: 'true' })
      }
      let series = this.labeledSeries.get(key)
      if (!series) {
        series = this.createSeries()
        this.labeledSeries.set(key, series)
      }
      series.sum += value
      series.count++
      for (const bound of this.bucketBounds) {
        if (value <= bound) {
          series.buckets.set(bound, (series.buckets.get(bound) || 0) + 1)
        }
      }
    }
  }

  getValue(): number {
    return this.sum
  }

  getCount(): number {
    return this.count
  }

  getSum(): number {
    return this.sum
  }

  getBuckets(): HistogramBucket[] {
    return Array.from(this.buckets.entries()).map(([le, count]) => ({ le, count }))
  }

  reset(): void {
    this.sum = 0
    this.count = 0
    this.labeledSeries.clear()
    for (const bound of this.bucketBounds) {
      this.buckets.set(bound, 0)
    }
  }

  toPrometheusString(metricName?: string): string {
    const name = metricName || this.name
    let output = `# HELP ${name} ${escapePrometheusHelp(this.help)}\n`
    output += `# TYPE ${name} histogram\n`

    if (this.labeledSeries.size > 0) {
      for (const [labelKey, series] of this.labeledSeries.entries()) {
        for (const [bound, count] of series.buckets.entries()) {
          const le = bound === Infinity ? '+Inf' : bound.toString()
          const bucketLabels = labelKey ? `{${labelKey},le="${le}"}` : `{le="${le}"}`
          output += `${name}_bucket${bucketLabels} ${count}\n`
        }
        const seriesLabels = labelKey ? `{${labelKey}}` : ''
        output += `${name}_sum${seriesLabels} ${series.sum}\n`
        output += `${name}_count${seriesLabels} ${series.count}\n`
      }
      return output
    }

    const baseLabels = formatPrometheusLabels(this.labels)
    const labelStr = baseLabels ? `{${baseLabels}}` : ''

    // Output buckets
    for (const [bound, count] of this.buckets.entries()) {
      const le = bound === Infinity ? '+Inf' : bound.toString()
      const bucketLabels = baseLabels ? `{${baseLabels},le="${le}"}` : `{le="${le}"}`
      output += `${name}_bucket${bucketLabels} ${count}\n`
    }

    // Output sum and count
    output += `${name}_sum${labelStr} ${this.sum}\n`
    output += `${name}_count${labelStr} ${this.count}\n`

    return output
  }
}

interface SummarySeries {
  observations: Array<{ value: number, timestamp: number }>
  sum: number
  count: number
}

/**
 * Summary metric - tracks quantiles over sliding time window
 */
export class Summary extends Metric {
  private observations: Array<{ value: number, timestamp: number }> = []
  private labeledSeries = new Map<string, SummarySeries>()
  private sum = 0
  private count = 0
  private readonly quantiles: number[]
  private readonly maxAge: number
  private readonly maxCardinality: number
  private readonly maxObservations = 10000

  constructor(
    name: string,
    help: string,
    quantiles: number[] = [0.5, 0.9, 0.95, 0.99],
    maxAge = 600000, // 10 minutes
    labels: MetricLabels = {},
    maxCardinality = 1000,
  ) {
    super(name, help, 'summary', labels)
    this.quantiles = [...quantiles].sort((a, b) => a - b)
    this.maxAge = maxAge
    this.maxCardinality = maxCardinality
  }

  observe(value: number, labels: MetricLabels = {}): void {
    if (!Number.isFinite(value))
      return

    const now = Date.now()
    this.observations.push({ value, timestamp: now })
    if (this.observations.length > this.maxObservations) {
      this.observations.shift()
    }
    // Prometheus summary _sum and _count MUST be monotonically increasing
    this.sum += value
    this.count++

    this.cleanOldObservations(this.observations, now)

    if (Object.keys(labels).length > 0) {
      let key = formatPrometheusLabels(this.labels, labels)
      if (!this.labeledSeries.has(key) && this.labeledSeries.size >= this.maxCardinality) {
        key = formatPrometheusLabels(this.labels, { __overflow__: 'true' })
      }
      let series = this.labeledSeries.get(key)
      if (!series) {
        series = { observations: [], sum: 0, count: 0 }
        this.labeledSeries.set(key, series)
      }
      series.observations.push({ value, timestamp: now })
      if (series.observations.length > this.maxObservations) {
        series.observations.shift()
      }
      series.sum += value
      series.count++
      this.cleanOldObservations(series.observations, now)
    }
  }

  getValue(): number {
    return this.sum
  }

  getCount(): number {
    return this.count
  }

  getSum(): number {
    return this.sum
  }

  private computeQuantiles(obs: Array<{ value: number, timestamp: number }>): SummaryQuantile[] {
    this.cleanOldObservations(obs, Date.now())

    if (obs.length === 0) {
      return this.quantiles.map(q => ({ quantile: q, value: 0 }))
    }

    const sortedValues = obs
      .map(o => o.value)
      .sort((a, b) => a - b)

    return this.quantiles.map((quantile) => {
      const index = Math.ceil(quantile * sortedValues.length) - 1
      const value = sortedValues[Math.max(0, index)] || 0
      return { quantile, value }
    })
  }

  getQuantiles(): SummaryQuantile[] {
    return this.computeQuantiles(this.observations)
  }

  private cleanOldObservations(obs: Array<{ value: number, timestamp: number }>, now: number): void {
    const cutoff = now - this.maxAge
    let firstValid = 0
    while (firstValid < obs.length && obs[firstValid].timestamp < cutoff) {
      firstValid++
    }
    if (firstValid > 0) {
      obs.splice(0, firstValid)
    }
  }

  reset(): void {
    this.observations = []
    this.labeledSeries.clear()
    this.sum = 0
    this.count = 0
  }

  toPrometheusString(metricName?: string): string {
    const name = metricName || this.name
    let output = `# HELP ${name} ${escapePrometheusHelp(this.help)}\n`
    output += `# TYPE ${name} summary\n`

    if (this.labeledSeries.size > 0) {
      for (const [labelKey, series] of this.labeledSeries.entries()) {
        const quantiles = this.computeQuantiles(series.observations)
        for (const { quantile, value } of quantiles) {
          const quantileLabels = labelKey
            ? `{${labelKey},quantile="${quantile}"}`
            : `{quantile="${quantile}"}`
          output += `${name}${quantileLabels} ${value}\n`
        }
        const seriesLabels = labelKey ? `{${labelKey}}` : ''
        output += `${name}_sum${seriesLabels} ${series.sum}\n`
        output += `${name}_count${seriesLabels} ${series.count}\n`
      }
      return output
    }

    const baseLabels = formatPrometheusLabels(this.labels)
    const labelStr = baseLabels ? `{${baseLabels}}` : ''

    // Output quantiles
    const quantiles = this.getQuantiles()
    for (const { quantile, value } of quantiles) {
      const quantileLabels = baseLabels
        ? `{${baseLabels},quantile="${quantile}"}`
        : `{quantile="${quantile}"}`
      output += `${name}${quantileLabels} ${value}\n`
    }

    // Output sum and count
    output += `${name}_sum${labelStr} ${this.sum}\n`
    output += `${name}_count${labelStr} ${this.count}\n`

    return output
  }
}

/**
 * Metrics registry
 */
export class MetricsRegistry {
  private metrics = new Map<string, Metric>()
  private config: MetricConfig
  private defaultMetrics: Map<string, Metric> = new Map()
  private collectTimer?: ReturnType<typeof setInterval>

  constructor(config: MetricConfig = {}) {
    this.config = {
      prefix: '',
      enableDefaultMetrics: true,
      collectInterval: 15000, // 15 seconds
      maxHistogramBuckets: 20,
      maxSummaryAge: 600000, // 10 minutes
      maxCardinality: 1000,
      ...config,
    }

    if (this.config.enableDefaultMetrics) {
      this.registerDefaultMetrics()
    }
  }

  /**
   * Register a metric
   */
  register(metric: Metric): void {
    const name = this.config.prefix ? `${this.config.prefix}_${metric.name}` : metric.name
    this.metrics.set(name, metric)
  }

  /**
   * Get a metric by name
   */
  get(name: string): Metric | undefined {
    const fullName = this.config.prefix ? `${this.config.prefix}_${name}` : name
    return this.metrics.get(fullName)
  }

  /**
   * Create and register a counter
   */
  createCounter(name: string, help: string, labels: MetricLabels = {}): Counter {
    const counter = new Counter(name, help, labels, this.config.maxCardinality)
    this.register(counter)
    return counter
  }

  /**
   * Create and register a gauge
   */
  createGauge(name: string, help: string, labels: MetricLabels = {}): Gauge {
    const gauge = new Gauge(name, help, labels, this.config.maxCardinality)
    this.register(gauge)
    return gauge
  }

  /**
   * Create and register a histogram
   */
  createHistogram(
    name: string,
    help: string,
    buckets?: number[],
    labels: MetricLabels = {},
  ): Histogram {
    const histogram = new Histogram(name, help, buckets, labels, this.config.maxCardinality)
    this.register(histogram)
    return histogram
  }

  /**
   * Create and register a summary
   */
  createSummary(
    name: string,
    help: string,
    quantiles?: number[],
    maxAge?: number,
    labels: MetricLabels = {},
  ): Summary {
    const summary = new Summary(name, help, quantiles, maxAge ?? this.config.maxSummaryAge, labels, this.config.maxCardinality)
    this.register(summary)
    return summary
  }

  /**
   * Register default system metrics
   */
  private registerDefaultMetrics(): void {
    // HTTP request metrics
    const httpRequestsTotal = this.createCounter(
      'http_requests_total',
      'Total number of HTTP requests',
    )

    const httpRequestDuration = this.createHistogram(
      'http_request_duration_seconds',
      'HTTP request duration in seconds',
      [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    )

    const httpRequestSize = this.createHistogram(
      'http_request_size_bytes',
      'HTTP request size in bytes',
      [100, 1000, 10000, 100000, 1000000, 10000000],
    )

    const httpResponseSize = this.createHistogram(
      'http_response_size_bytes',
      'HTTP response size in bytes',
      [100, 1000, 10000, 100000, 1000000, 10000000],
    )

    // System metrics
    const processStartTime = this.createGauge(
      'process_start_time_seconds',
      'Start time of the process since unix epoch in seconds',
    )
    processStartTime.set(Date.now() / 1000)

    const processUptime = this.createGauge(
      'process_uptime_seconds',
      'Process uptime in seconds',
    )

    // Memory metrics
    const processMemoryUsage = this.createGauge(
      'process_memory_usage_bytes',
      'Process memory usage in bytes',
    )

    // Active connections
    const activeConnections = this.createGauge(
      'active_connections',
      'Number of active connections',
    )

    this.defaultMetrics.set('http_requests_total', httpRequestsTotal)
    this.defaultMetrics.set('http_request_duration_seconds', httpRequestDuration)
    this.defaultMetrics.set('http_request_size_bytes', httpRequestSize)
    this.defaultMetrics.set('http_response_size_bytes', httpResponseSize)
    this.defaultMetrics.set('process_uptime_seconds', processUptime)
    this.defaultMetrics.set('process_memory_usage_bytes', processMemoryUsage)
    this.defaultMetrics.set('active_connections', activeConnections)

    // Start collection interval for system metrics
    if (this.config.collectInterval && this.config.collectInterval > 0) {
      this.collectTimer = setInterval(() => {
        this.collectSystemMetrics()
      }, this.config.collectInterval)
      this.collectTimer.unref?.()
    }
  }

  /**
   * Stop background system metrics collection timer
   */
  stop(): void {
    if (this.collectTimer) {
      clearInterval(this.collectTimer)
      this.collectTimer = undefined
    }
  }

  /**
   * Collect system metrics
   */
  private collectSystemMetrics(): void {
    try {
      // Update uptime
      const uptimeGauge = this.defaultMetrics.get('process_uptime_seconds') as Gauge
      if (uptimeGauge) {
        uptimeGauge.set(process.uptime())
      }

      // Update memory usage
      const memoryGauge = this.defaultMetrics.get('process_memory_usage_bytes') as Gauge
      if (memoryGauge && typeof process.memoryUsage === 'function') {
        const memUsage = process.memoryUsage()
        memoryGauge.set(memUsage.rss)
      }
    }
    catch (error) {
      console.error('Error collecting system metrics:', error)
    }
  }

  /**
   * Get all metrics in Prometheus format
   */
  toPrometheusString(): string {
    let output = ''

    for (const [registeredName, metric] of this.metrics.entries()) {
      output += `${metric.toPrometheusString(registeredName)}\n`
    }

    return output.trim()
  }

  /**
   * Get metrics as JSON
   */
  toJSON(): Record<string, any> {
    const result: Record<string, any> = {}

    for (const [name, metric] of this.metrics.entries()) {
      result[name] = {
        type: metric.type,
        help: metric.help,
        value: metric.getValue(),
        labels: metric.labels,
      }
    }

    return result
  }

  /**
   * Reset all metrics
   */
  reset(): void {
    for (const metric of this.metrics.values()) {
      metric.reset()
    }
  }

  /**
   * Get metric names
   */
  getMetricNames(): string[] {
    return Array.from(this.metrics.keys())
  }

  /**
   * Remove a metric
   */
  unregister(name: string): boolean {
    const fullName = this.config.prefix ? `${this.config.prefix}_${name}` : name
    return this.metrics.delete(fullName)
  }

  /**
   * Clear all metrics and stop background timers
   */
  clear(): void {
    this.stop()
    this.metrics.clear()
    this.defaultMetrics.clear()
  }
}

/**
 * Global metrics registry
 */
let globalRegistry: MetricsRegistry | null = null

/**
 * Initialize global metrics registry
 */
export function initializeMetrics(config?: MetricConfig): MetricsRegistry {
  globalRegistry?.stop()
  globalRegistry = new MetricsRegistry(config)
  return globalRegistry
}

/**
 * Get global metrics registry
 */
export function getMetricsRegistry(): MetricsRegistry | null {
  return globalRegistry
}

/**
 * Metrics middleware factory
 */
export function createMetricsMiddleware(_config?: Partial<MetricConfig>) {
  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    const registry = getMetricsRegistry()
    if (!registry) {
      return await next()
    }

    const startTime = performance.now()
    const resolveRouteLabel = (status: number): string => {
      const matched = (req as any).route?.path ?? (req as any).routePattern ?? (req as any).routeName
      if (typeof matched === 'string' && matched.length > 0)
        return matched
      return status === 404 ? '__unmatched__' : '__route__'
    }

    // Get metrics
    const requestsTotal = registry.get('http_requests_total') as Counter
    const requestDuration = registry.get('http_request_duration_seconds') as Histogram
    const requestSize = registry.get('http_request_size_bytes') as Histogram
    const responseSize = registry.get('http_response_size_bytes') as Histogram
    const activeConnections = registry.get('active_connections') as Gauge

    // Increment active connections
    if (activeConnections) {
      activeConnections.inc()
    }

    // Record request size
    if (requestSize) {
      const contentLength = req.headers.get('content-length')
      if (contentLength) {
        const parsed = Number.parseInt(contentLength, 10)
        if (Number.isFinite(parsed) && parsed >= 0) {
          requestSize.observe(parsed)
        }
      }
    }

    let response: Response
    try {
      response = await next()

      // Record metrics keyed by route template (bounded cardinality)
      const duration = (performance.now() - startTime) / 1000
      const labels = {
        method: req.method,
        status: response.status.toString(),
        path: resolveRouteLabel(response.status),
      }

      if (requestsTotal) {
        requestsTotal.inc(1, labels)
      }

      if (requestDuration) {
        requestDuration.observe(duration, labels)
      }

      if (responseSize) {
        const contentLength = response.headers.get('content-length')
        if (contentLength) {
          const parsed = Number.parseInt(contentLength, 10)
          if (Number.isFinite(parsed) && parsed >= 0) {
            responseSize.observe(parsed, labels)
          }
        }
      }
    }
    catch (error) {
      // Record error metrics
      const duration = (performance.now() - startTime) / 1000
      const labels = {
        method: req.method,
        status: '500',
        path: resolveRouteLabel(500),
      }

      if (requestsTotal) {
        requestsTotal.inc(1, labels)
      }

      if (requestDuration) {
        requestDuration.observe(duration, labels)
      }

      throw error
    }
    finally {
      // Decrement active connections
      if (activeConnections) {
        activeConnections.dec()
      }
    }

    return response
  }
}

/**
 * Metrics endpoint handler
 */
export function createMetricsHandler() {
  return async (req: EnhancedRequest): Promise<Response> => {
    const registry = getMetricsRegistry()
    if (!registry) {
      return new Response('Metrics not initialized', { status: 500 })
    }

    const format = new URL(req.url).searchParams.get('format') || 'prometheus'

    if (format === 'json') {
      return new Response(JSON.stringify(registry.toJSON(), null, 2), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache',
        },
      })
    }

    // Default to Prometheus format
    return new Response(registry.toPrometheusString(), {
      headers: {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
    })
  }
}
