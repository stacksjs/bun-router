import type { EnhancedRequest as BaseEnhancedRequest, Middleware, NextFunction } from '../types'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'
import { config } from '../config'
import { getNodeCrypto } from '../crypto'
import { clientAddress } from '../request/client-address'

type Timer = ReturnType<typeof setTimeout>

// Extend the EnhancedRequest interface to include profiling data
export interface EnhancedRequest extends BaseEnhancedRequest {
  profiling?: {
    samples: any[]
    systemSamples: any[]
    requestId: string
  }
}

export interface PerformanceMetrics {
  requestId: string
  method: string
  path: string
  statusCode: number
  responseTime: number
  memoryUsage: {
    heapUsed: number
    heapTotal: number
    external: number
    rss: number
    arrayBuffers?: number
  }
  cpuUsage: {
    user: number
    system: number
  }
  timestamp: number
  userAgent?: string
  ip?: string
  contentLength?: number
  queryParams?: number | Record<string, string>
  headers?: Record<string, string>
  error?: string
  traceId?: string
  spanId?: string
}

export interface PerformanceThresholds {
  responseTime: {
    warning: number
    critical: number
  }
  memoryUsage: {
    warning: number
    critical: number
  }
  errorRate: {
    warning: number
    critical: number
  }
}

export interface PerformanceMonitorOptions {
  enabled?: boolean
  sampleRate?: number
  maxRequestsPerSecond?: number
  sampling?: {
    enabled?: boolean
    interval?: number
    maxSamples?: number
    rate?: number
    maxRequestsPerSecond?: number
  }
  collectMetrics?: {
    responseTime?: boolean
    memoryUsage?: boolean
    cpuUsage?: boolean
    requestDetails?: boolean
    headers?: boolean
    queryParams?: boolean
    userAgent?: boolean
    ip?: boolean
    contentLength?: boolean
  }
  includeHeaders?: boolean
  includeQueryParams?: boolean
  includeUserAgent?: boolean
  includeIp?: boolean
  includeContentLength?: boolean
  thresholds?: {
    responseTime?: {
      warning?: number
      critical?: number
    }
    memoryUsage?: {
      warning?: number
      critical?: number
    }
    errorRate?: {
      warning?: number
      critical?: number
    }
  }
  customHandler?: (metrics: PerformanceMetrics) => Promise<void>
  storage?: {
    type: 'memory' | 'file' | 'database' | 'custom'
    maxEntries?: number
    retentionPeriod?: number
    filePath?: string
    customHandler?: (metrics: PerformanceMetrics) => Promise<void>
  }
  alerts?: {
    enabled?: boolean
    cooldown?: number
    thresholds?: {
      responseTime: number
      memoryUsage: number
      errorRate: number
    }
    handler?: (alert: {
      type: string
      message: string
      value: number
      threshold: number
      path: string
      method: string
      statusCode: number
      timestamp: number
      severity: 'info' | 'warning' | 'critical'
    }) => Promise<void>
    customHandler?: (alert: {
      type: string
      message: string
      value: number
      threshold: number
      path: string
      method: string
      statusCode: number
      timestamp: number
      severity: 'info' | 'warning' | 'critical'
    }) => Promise<void>
    webhookUrl?: string
    emailConfig?: {
      smtp: string
      from: string
      to: string[]
    }
    slackConfig?: {
      webhookUrl: string
      channel: string
    }
  }
  profiling?: {
    enabled?: boolean
    sampleRate?: number
    includeStackTrace?: boolean
    maxStackDepth?: number
    sampleInterval?: number
    maxSamples?: number
  }
  tracing?: {
    enabled?: boolean
    sampleRate?: number
    exporters?: ('console' | 'jaeger' | 'zipkin' | 'otlp')[]
  }
}

interface RequestContext {
  startTime: number
  startCpuUsage: NodeJS.CpuUsage
  startMemory: NodeJS.MemoryUsage
  traceId?: string
  spanId?: string
  samples?: Array<{
    timestamp: number
    memory: NodeJS.MemoryUsage
    cpu: NodeJS.CpuUsage
  }>
}

// Renamed to _ProfileData to indicate it's used internally
interface _ProfileData {
  requestId: string
  path: string
  method: string
  timestamp: number
  samples: Array<{
    timestamp: number
    memory: NodeJS.MemoryUsage
    cpu: NodeJS.CpuUsage
    stack?: string
  }>
  systemSamples: Array<{
    timestamp: number
    memory: NodeJS.MemoryUsage
    cpu: NodeJS.CpuUsage
  }>
  enabled?: boolean
}

export default class PerformanceMonitor implements Middleware {
  private options: PerformanceMonitorOptions
  private metricsRing: Array<PerformanceMetrics | undefined>
  private ringHead = 0
  private ringCount = 0
  private ringCapacity: number
  private requestsThisSecond: number = 0
  private lastSecondTimestamp: number = Date.now()
  private requestContexts: Map<string, RequestContext> = new Map()
  private alertCooldowns: Map<string, number> = new Map()
  private createdDirs: Set<string> = new Set()
  private cleanupInterval?: Timer

  constructor(options: PerformanceMonitorOptions = {}) {
    const monitoringConfig = (config.server?.performance?.monitoring || {}) as Partial<PerformanceMonitorOptions>
    const maxEntries = Math.max(1, options.storage?.maxEntries ?? 10_000)
    this.ringCapacity = maxEntries
    this.metricsRing = new Array<PerformanceMetrics | undefined>(maxEntries)

    this.options = {
      ...(options as PerformanceMonitorOptions),
      // Default to enabled when instantiating `new PerformanceMonitor()` directly;
      // explicit `enabled: false` disables it.
      enabled: options.enabled ?? (monitoringConfig.enabled === true ? true : true),
      sampleRate: options.sampleRate ?? options.sampling?.rate ?? 1.0,
      collectMetrics: {
        responseTime: true,
        memoryUsage: true,
        cpuUsage: true,
        requestDetails: true,
        headers: options.includeHeaders ?? false,
        queryParams: options.includeQueryParams ?? true,
        userAgent: options.includeUserAgent ?? false,
        ip: options.includeIp ?? false,
        contentLength: options.includeContentLength ?? true,
        ...options.collectMetrics,
      },
      sampling: {
        rate: options.sampling?.rate ?? options.sampleRate ?? 1.0, // 100% by default
        maxRequestsPerSecond: options.sampling?.maxRequestsPerSecond ?? 1000,
        ...options.sampling,
      },
      thresholds: {
        responseTime: {
          warning: 1000, // 1 second
          critical: 5000, // 5 seconds
          ...options.thresholds?.responseTime,
        },
        memoryUsage: {
          warning: 512 * 1024 * 1024, // 512MB
          critical: 1024 * 1024 * 1024, // 1GB
          ...options.thresholds?.memoryUsage,
        },
        errorRate: {
          warning: 0.05, // 5%
          critical: 0.1, // 10%
          ...options.thresholds?.errorRate,
        },
      },
      profiling: {
        enabled: false,
        sampleInterval: 100,
        maxSamples: 10,
        includeStackTrace: false,
        maxStackDepth: 10,
        ...options.profiling,
      },
      alerts: {
        enabled: false,
        thresholds: {
          responseTime: 1000,
          memoryUsage: 100 * 1024 * 1024, // 100MB
          errorRate: 0.05, // 5%
          ...options.alerts?.thresholds,
        },
        cooldown: 60000, // 1 minute
        ...options.alerts,
      },
    }

    // Always start periodic cleanup so in-memory metrics never grow unbounded
    this.startCleanupInterval()
  }

  private pushMetric(metric: PerformanceMetrics): void {
    if (this.ringCount < this.ringCapacity) {
      const idx = (this.ringHead + this.ringCount) % this.ringCapacity
      this.metricsRing[idx] = metric
      this.ringCount++
    }
    else {
      this.metricsRing[this.ringHead] = metric
      this.ringHead = (this.ringHead + 1) % this.ringCapacity
    }
  }

  private getOrderedMetrics(): PerformanceMetrics[] {
    const out: PerformanceMetrics[] = []
    for (let i = 0; i < this.ringCount; i++) {
      const m = this.metricsRing[(this.ringHead + i) % this.ringCapacity]
      if (m)
        out.push(m)
    }
    return out
  }

  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      this.cleanupOldMetrics()
    }, 60000) // Cleanup every minute
    // Background housekeeping must not keep the process alive
    this.cleanupInterval.unref?.()
  }

  private cleanupOldMetrics(): void {
    const now = Date.now()
    const retentionPeriod = this.options.storage?.retentionPeriod ?? 24 * 60 * 60 * 1000
    const ordered = this.getOrderedMetrics()
    this.metricsRing.fill(undefined)
    this.ringHead = 0
    this.ringCount = 0

    for (const metric of ordered) {
      if (now - metric.timestamp < retentionPeriod) {
        this.pushMetric(metric)
      }
    }

    // Prune expired alert cooldowns so distinct paths never leak memory
    const cooldownPeriod = this.options.alerts?.cooldown ?? 60000
    for (const [k, ts] of this.alertCooldowns) {
      if (now - ts >= cooldownPeriod) {
        this.alertCooldowns.delete(k)
      }
    }
  }

  private shouldSample(): boolean {
    // Use sampling.rate if available, otherwise fall back to sampleRate for backward compatibility
    const rate = this.options.sampling?.rate || this.options.sampleRate || 1.0
    return Math.random() < rate
  }

  private generateTraceId(): string {
    return Math.random().toString(36).substring(2, 15)
      + Math.random().toString(36).substring(2, 15)
  }

  private generateSpanId(): string {
    return Math.random().toString(36).substring(2, 10)
  }

  private getClientIP(req: EnhancedRequest): string {
    return clientAddress(req) ?? 'unknown'
  }

  private async collectSystemMetrics(): Promise<{
    memory: NodeJS.MemoryUsage
    cpu: NodeJS.CpuUsage
  }> {
    const memory = process.memoryUsage()
    const cpu = process.cpuUsage()

    return { memory, cpu }
  }

  private takeSample(profileData: any): void {
    const memory = process.memoryUsage()
    const cpu = process.cpuUsage()
    const timestamp = Date.now()

    // Initialize arrays if they don't exist
    if (!profileData.systemSamples) {
      profileData.systemSamples = []
    }

    if (!profileData.samples) {
      profileData.samples = []
    }

    // Add system sample (only once)
    profileData.systemSamples.push({
      timestamp,
      memory,
      cpu,
    })

    // Capture stack trace frames (split by lines, not characters!)
    profileData.samples.push({
      timestamp,
      memory,
      cpu,
      stack: this.options.profiling?.includeStackTrace
        ? new Error('Profile sample').stack?.split('\n').slice(0, this.options.profiling.maxStackDepth ?? 10).join('\n')
        : undefined,
    })
  }

  private calculateCpuPercent(start: NodeJS.CpuUsage, end: NodeJS.CpuUsage, duration: number): {
    user: number
    system: number
  } {
    const userDiff = end.user - start.user
    const systemDiff = end.system - start.system

    return {
      user: (userDiff / duration) * 100,
      system: (systemDiff / duration) * 100,
    }
  }

  private async storeMetrics(metrics: PerformanceMetrics): Promise<void> {
    // O(1) ring-buffer insert (replaces O(N) Array.splice on every request)
    this.pushMetric(metrics)

    // Handle additional storage options if configured (isolated so storage failures never mask responses)
    if (this.options.storage?.type) {
      switch (this.options.storage.type) {
        case 'file':
          if (this.options.storage.filePath) {
            const logEntry = `${JSON.stringify(metrics)}\n`
            const dir = dirname(this.options.storage.filePath)
            if (!this.createdDirs.has(dir)) {
              await mkdir(dir, { recursive: true })
              this.createdDirs.add(dir)
            }
            await appendFile(this.options.storage.filePath, logEntry, 'utf-8')
          }
          break

        case 'custom':
          if (this.options.storage.customHandler) {
            await this.options.storage.customHandler(metrics)
          }
          break

        case 'memory':
        default:
          break
      }
    }

    if (this.options.customHandler) {
      await this.options.customHandler(metrics)
    }
  }

  private async checkThresholds(metrics: PerformanceMetrics): Promise<void> {
    const hasCustomHandler = typeof this.options.alerts?.customHandler === 'function'
    if (!this.options.alerts?.enabled && !hasCustomHandler) {
      return
    }

    const alertThresholds = this.options.alerts?.thresholds
    const globalThresholds = this.options.thresholds
    const triggeredMessages: string[] = []

    // Check response time (critical -> alert threshold -> warning)
    const rtCrit = globalThresholds?.responseTime?.critical
    const rtWarn = alertThresholds?.responseTime ?? globalThresholds?.responseTime?.warning
    if (rtCrit !== undefined && metrics.responseTime > rtCrit) {
      const msg = `Response time critical threshold exceeded: ${metrics.responseTime}ms > ${rtCrit}ms`
      triggeredMessages.push(msg)
      await this.sendAlert({
        type: 'responseTime',
        message: msg,
        value: metrics.responseTime,
        threshold: rtCrit,
        path: metrics.path,
        method: metrics.method,
        statusCode: metrics.statusCode,
        timestamp: metrics.timestamp,
        severity: 'critical',
      })
    }
    else if (rtWarn !== undefined && metrics.responseTime > rtWarn) {
      const msg = `Response time threshold exceeded: ${metrics.responseTime}ms > ${rtWarn}ms`
      triggeredMessages.push(msg)
      await this.sendAlert({
        type: 'responseTime',
        message: msg,
        value: metrics.responseTime,
        threshold: rtWarn,
        path: metrics.path,
        method: metrics.method,
        statusCode: metrics.statusCode,
        timestamp: metrics.timestamp,
        severity: 'warning',
      })
    }

    // Check memory usage (critical -> alert threshold -> warning)
    const heapUsed = metrics.memoryUsage.heapUsed
    const memCrit = globalThresholds?.memoryUsage?.critical
    const memWarn = alertThresholds?.memoryUsage ?? globalThresholds?.memoryUsage?.warning
    if (memCrit !== undefined && heapUsed > memCrit) {
      const msg = `Memory usage critical threshold exceeded: ${heapUsed} bytes > ${memCrit} bytes`
      triggeredMessages.push(msg)
      await this.sendAlert({
        type: 'memoryUsage',
        message: msg,
        value: heapUsed,
        threshold: memCrit,
        path: metrics.path,
        method: metrics.method,
        statusCode: metrics.statusCode,
        timestamp: metrics.timestamp,
        severity: 'critical',
      })
    }
    else if (memWarn !== undefined && heapUsed > memWarn) {
      const msg = `Memory usage threshold exceeded: ${heapUsed} bytes > ${memWarn} bytes`
      triggeredMessages.push(msg)
      await this.sendAlert({
        type: 'memoryUsage',
        message: msg,
        value: heapUsed,
        threshold: memWarn,
        path: metrics.path,
        method: metrics.method,
        statusCode: metrics.statusCode,
        timestamp: metrics.timestamp,
        severity: 'warning',
      })
    }

    // Check error rate threshold if applicable
    const errCrit = globalThresholds?.errorRate?.critical
    const errWarn = alertThresholds?.errorRate ?? globalThresholds?.errorRate?.warning
    if ((errCrit !== undefined || errWarn !== undefined) && metrics.statusCode >= 500) {
      const cutoff = Date.now() - 60000
      const ordered = this.getOrderedMetrics()
      let totalRequests = 0
      let errorRequests = 0
      for (const m of ordered) {
        if (m.timestamp > cutoff) {
          totalRequests++
          if (m.statusCode >= 500)
            errorRequests++
        }
      }
      const errorRate = totalRequests > 0 ? errorRequests / totalRequests : 0
      const isCrit = errCrit !== undefined && errorRate > errCrit
      const threshold = isCrit ? errCrit : errWarn

      if (threshold !== undefined && errorRate > threshold) {
        const msg = `Error rate threshold exceeded: ${errorRate.toFixed(2)} > ${threshold.toFixed(2)}`
        triggeredMessages.push(msg)
        await this.sendAlert({
          type: 'errorRate',
          message: msg,
          value: errorRate,
          threshold,
          path: metrics.path,
          method: metrics.method,
          statusCode: metrics.statusCode,
          timestamp: metrics.timestamp,
          severity: isCrit ? 'critical' : 'warning',
        })
      }
    }

    // Dispatch webhook / Slack alerts when configured
    if (triggeredMessages.length > 0 && (this.options.alerts?.webhookUrl || this.options.alerts?.slackConfig?.webhookUrl)) {
      await this.sendAlerts(triggeredMessages, metrics)
    }
  }

  private setCooldown(key: string, now: number): void {
    // Cap cooldown map size so high-cardinality paths cannot exhaust memory
    if (this.alertCooldowns.size >= 5000 && !this.alertCooldowns.has(key)) {
      const oldestKey = this.alertCooldowns.keys().next().value
      if (oldestKey !== undefined)
        this.alertCooldowns.delete(oldestKey)
    }
    this.alertCooldowns.set(key, now)
  }

  private async sendAlert(alert: {
    type: string
    message: string
    value: number
    threshold: number
    path: string
    method: string
    statusCode: number
    timestamp: number
    severity: 'info' | 'warning' | 'critical'
  }): Promise<void> {
    const hasCustomHandler = typeof this.options.alerts?.customHandler === 'function'

    if (!hasCustomHandler) {
      const cooldownKey = `${alert.type}:${alert.path}`
      const now = Date.now()
      const lastAlertTime = this.alertCooldowns.get(cooldownKey) ?? 0
      const cooldownPeriod = this.options.alerts?.cooldown ?? 60000

      if (cooldownPeriod > 0 && now - lastAlertTime < cooldownPeriod) {
        return
      }

      this.setCooldown(cooldownKey, now)
    }

    if (hasCustomHandler) {
      try {
        await this.options.alerts!.customHandler!(alert)
      }
      catch (error) {
        console.error('Error in custom alert handler:', error)
      }
    }

    if (this.options.alerts?.handler) {
      try {
        await this.options.alerts.handler(alert)
      }
      catch (error) {
        console.error('Error in alert handler:', error)
      }
    }
  }

  private async sendAlerts(alerts: string[], metrics: PerformanceMetrics): Promise<void> {
    const alertKey = `webhook:${metrics.path}-${alerts.join(',')}`
    const now = Date.now()
    const cooldownPeriod = this.options.alerts?.cooldown ?? 5 * 60 * 1000

    const lastAlert = this.alertCooldowns.get(alertKey)
    if (cooldownPeriod > 0 && lastAlert !== undefined && now - lastAlert < cooldownPeriod) {
      return
    }

    this.setCooldown(alertKey, now)

    const alertMessage = {
      timestamp: new Date(metrics.timestamp).toISOString(),
      requestId: metrics.requestId,
      path: metrics.path,
      method: metrics.method,
      alerts,
      metrics: {
        responseTime: metrics.responseTime,
        memoryUsage: Math.round(metrics.memoryUsage.heapUsed / 1024 / 1024),
        statusCode: metrics.statusCode,
      },
    }

    if (this.options.alerts?.webhookUrl) {
      try {
        const res = await fetch(this.options.alerts.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(alertMessage),
          signal: AbortSignal.timeout(5000),
        })
        if (!res.ok) {
          console.error(`Webhook alert failed with HTTP ${res.status}`)
        }
      }
      catch (error) {
        console.error('Failed to send webhook alert:', error)
      }
    }

    if (this.options.alerts?.slackConfig?.webhookUrl) {
      try {
        const res = await fetch(this.options.alerts.slackConfig.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel: this.options.alerts.slackConfig.channel,
            text: `Performance Alert: ${alerts.join(', ')}`,
            attachments: [{
              color: 'danger',
              fields: [
                { title: 'Path', value: metrics.path, short: true },
                { title: 'Response Time', value: `${metrics.responseTime}ms`, short: true },
                { title: 'Memory Usage', value: `${Math.round(metrics.memoryUsage.heapUsed / 1024 / 1024)}MB`, short: true },
                { title: 'Status Code', value: metrics.statusCode.toString(), short: true },
              ],
            }],
          }),
          signal: AbortSignal.timeout(5000),
        })
        if (!res.ok) {
          console.error(`Slack alert failed with HTTP ${res.status}`)
        }
      }
      catch (error) {
        console.error('Failed to send Slack alert:', error)
      }
    }
  }

  private async collectMetrics(params: {
    req: EnhancedRequest
    res: Response | null
    startTime: number
    startCPU?: NodeJS.CpuUsage
    error?: Error
  }): Promise<PerformanceMetrics> {
    const { req, res, startTime, startCPU, error } = params
    const cm = this.options.collectMetrics ?? {}
    const endTime = performance.now()
    const endMemory = cm.memoryUsage !== false
      ? process.memoryUsage()
      : { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }
    const endCpu = cm.cpuUsage !== false && startCPU
      ? process.cpuUsage(startCPU)
      : { user: 0, system: 0 }
    const url = new URL(req.url, 'http://localhost')
    const requestId = req.requestId || getNodeCrypto().randomUUID()

    const metrics: PerformanceMetrics = {
      requestId,
      timestamp: Date.now(),
      responseTime: cm.responseTime !== false ? endTime - startTime : 0,
      memoryUsage: {
        rss: endMemory.rss,
        heapTotal: endMemory.heapTotal,
        heapUsed: endMemory.heapUsed,
        external: endMemory.external,
        arrayBuffers: (endMemory as any).arrayBuffers,
      },
      cpuUsage: {
        user: endCpu.user,
        system: endCpu.system,
      },
      statusCode: res?.status ?? (error ? 500 : 404),
      method: req.method,
      path: url.pathname,
    }

    if (error) {
      metrics.error = error.message || String(error)
    }

    if (req.traceId) {
      metrics.traceId = req.traceId
    }
    if (req.spanId) {
      metrics.spanId = req.spanId
    }

    if (cm.userAgent) {
      const ua = req.headers.get('user-agent')
      if (ua)
        metrics.userAgent = ua
    }
    if (cm.ip) {
      metrics.ip = this.getClientIP(req)
    }
    if (cm.headers) {
      const hdrs: Record<string, string> = {}
      req.headers.forEach((v, k) => {
        const lower = k.toLowerCase()
        hdrs[k] = (lower === 'authorization' || lower === 'cookie' || lower === 'x-api-key') ? '[REDACTED]' : v
      })
      metrics.headers = hdrs
    }
    if (cm.queryParams && url.searchParams.size > 0) {
      const qp: Record<string, string> = {}
      url.searchParams.forEach((v, k) => {
        qp[k] = v
      })
      metrics.queryParams = qp
    }
    if (cm.contentLength !== false && res) {
      const contentLength = res.headers.get('content-length')
      if (contentLength) {
        const parsed = Number.parseInt(contentLength, 10)
        if (!Number.isNaN(parsed))
          metrics.contentLength = parsed
      }
    }

    return metrics
  }

  public async handle(req: EnhancedRequest, next: NextFunction): Promise<Response | null> {
    if (!this.options.enabled) {
      return next()
    }

    const sampleRate = this.options.sampling?.rate ?? this.options.sampleRate ?? 1.0
    const randomValue = Math.random()
    if (sampleRate <= 0 || randomValue > sampleRate) {
      return next()
    }

    const now = Date.now()
    if (now - this.lastSecondTimestamp > 1000) {
      this.lastSecondTimestamp = now
      this.requestsThisSecond = 0
    }

    const maxRps = this.options.sampling?.maxRequestsPerSecond ?? this.options.maxRequestsPerSecond
    if (maxRps && this.requestsThisSecond >= maxRps) {
      return next()
    }

    this.requestsThisSecond++

    const cm = this.options.collectMetrics ?? {}
    const startTime = performance.now()
    const startCPU = cm.cpuUsage !== false ? process.cpuUsage() : undefined
    let profilingInterval: Timer | undefined

    if (this.options.profiling?.enabled) {
      const requestId = req.requestId || getNodeCrypto().randomUUID()

      if (!req.profiling) {
        req.profiling = {
          requestId,
          samples: [],
          systemSamples: [],
        }
      }

      this.takeSample(req.profiling)

      if (this.options.profiling.sampleInterval) {
        profilingInterval = setInterval(() => {
          if (req.profiling && req.profiling.samples.length < (this.options.profiling?.maxSamples || 100)) {
            this.takeSample(req.profiling)
          }
        }, this.options.profiling.sampleInterval)
        profilingInterval.unref?.()
      }
    }

    let response: Response | null = null
    let error: Error | undefined

    try {
      response = await next()
    }
    catch (e) {
      error = e instanceof Error ? e : new Error(String(e))
      throw e
    }
    finally {
      if (profilingInterval) {
        clearInterval(profilingInterval)
      }

      // Isolate instrumentation, storage, and alerting so they NEVER mask handler errors/responses
      try {
        const metrics = await this.collectMetrics({
          req,
          res: response,
          startTime,
          startCPU,
          error,
        })
        await this.storeMetrics(metrics)
        await this.checkThresholds(metrics)
      }
      catch {
        // Never allow monitoring failures to disrupt request handling
      }
    }

    return response
  }

  // Public API methods
  public addMetrics(metrics: PerformanceMetrics): void {
    this.pushMetric(metrics)
  }

  // Public method to manually trigger threshold checks (for testing)
  public async checkThresholdsPublic(metrics: PerformanceMetrics): Promise<void> {
    return this.checkThresholds(metrics)
  }

  public getMetrics(options?: {
    startTime?: number
    endTime?: number
    path?: string
    method?: string
    statusCode?: number
    limit?: number
  }): PerformanceMetrics[] {
    let filtered = this.getOrderedMetrics()

    if (options?.startTime) {
      filtered = filtered.filter(m => m.timestamp >= options.startTime!)
    }

    if (options?.endTime) {
      filtered = filtered.filter(m => m.timestamp <= options.endTime!)
    }

    if (options?.path) {
      filtered = filtered.filter(m => m.path === options.path)
    }

    if (options?.method) {
      filtered = filtered.filter(m => m.method === options.method)
    }

    if (options?.statusCode) {
      filtered = filtered.filter(m => m.statusCode === options.statusCode)
    }

    if (options?.limit) {
      filtered = filtered.slice(-options.limit)
    }

    return filtered
  }

  getAggregatedMetrics(timeWindow: number = 60000): {
    totalRequests: number
    averageResponseTime: number
    medianResponseTime: number
    p95ResponseTime: number
    p99ResponseTime: number
    errorRate: number
    averageMemoryUsage: number
    requestsPerSecond: number
    statusCodeDistribution: Record<number, number>
    pathDistribution: Record<string, number>
  } {
    const now = Date.now()
    const windowStart = now - timeWindow
    const windowMetrics = this.getOrderedMetrics().filter(m => m.timestamp >= windowStart)

    if (windowMetrics.length === 0) {
      return {
        totalRequests: 0,
        averageResponseTime: 0,
        medianResponseTime: 0,
        p95ResponseTime: 0,
        p99ResponseTime: 0,
        errorRate: 0,
        averageMemoryUsage: 0,
        requestsPerSecond: 0,
        statusCodeDistribution: {},
        pathDistribution: {},
      }
    }

    const responseTimes = windowMetrics.map(m => m.responseTime).sort((a, b) => a - b)
    const errorCount = windowMetrics.filter(m => m.statusCode >= 400).length
    const memoryUsages = windowMetrics.map(m => m.memoryUsage.heapUsed)

    const statusCodeDistribution: Record<number, number> = {}
    const pathDistribution: Record<string, number> = {}

    windowMetrics.forEach((m) => {
      statusCodeDistribution[m.statusCode] = (statusCodeDistribution[m.statusCode] || 0) + 1
      pathDistribution[m.path] = (pathDistribution[m.path] || 0) + 1
    })

    return {
      totalRequests: windowMetrics.length,
      averageResponseTime: responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length,
      medianResponseTime: responseTimes[Math.floor(responseTimes.length / 2)],
      p95ResponseTime: responseTimes[Math.floor(responseTimes.length * 0.95)],
      p99ResponseTime: responseTimes[Math.floor(responseTimes.length * 0.99)],
      errorRate: errorCount / windowMetrics.length,
      averageMemoryUsage: memoryUsages.reduce((a, b) => a + b, 0) / memoryUsages.length,
      requestsPerSecond: windowMetrics.length / (timeWindow / 1000),
      statusCodeDistribution,
      pathDistribution,
    }
  }

  public getProfiles(): Array<{
    timestamp: number
    memoryUsage: NodeJS.MemoryUsage
    cpuUsage: NodeJS.CpuUsage
  }> {
    // Collect profiles from all active request contexts
    const profiles: Array<{
      timestamp: number
      memoryUsage: NodeJS.MemoryUsage
      cpuUsage: NodeJS.CpuUsage
    }> = []

    // Add current system profile
    const currentMemory = process.memoryUsage()
    const currentCpu = process.cpuUsage()

    profiles.push({
      timestamp: Date.now(),
      memoryUsage: currentMemory,
      cpuUsage: currentCpu,
    })

    // Add samples from request contexts
    for (const context of this.requestContexts.values()) {
      if (context.samples && context.samples.length > 0) {
        for (const sample of context.samples) {
          profiles.push({
            timestamp: sample.timestamp,
            memoryUsage: sample.memory,
            cpuUsage: sample.cpu,
          })
        }
      }
    }

    return profiles
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
    }
    this.requestContexts.clear()
    this.alertCooldowns.clear()
  }
}

// Factory function for easy use
export function performanceMonitor(options: PerformanceMonitorOptions = {}): (req: EnhancedRequest, next: NextFunction) => Promise<Response | null> {
  const instance = new PerformanceMonitor(options)
  return async (req: EnhancedRequest, next: NextFunction) => instance.handle(req, next)
}
