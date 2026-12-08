/**
 * Observability & Monitoring - Health Check Endpoints with Dependency Checks
 *
 * Enterprise-grade health monitoring with dependency validation and detailed reporting
 */

import type { EnhancedRequest } from '../types'
import process from 'node:process'

export interface HealthCheckConfig {
  timeout?: number
  retries?: number
  interval?: number
  gracePeriod?: number
  /** Optional TTL in ms to cache `checkHealth()` snapshots against probe bursts (default: 0 / disabled). */
  cacheTtlMs?: number
  exposeDetails?: boolean
  dependencies?: DependencyConfig[]
  customChecks?: CustomHealthCheck[]
}

export interface DependencyConfig {
  name: string
  type: 'http' | 'database' | 'redis' | 'queue' | 'file' | 'custom'
  url?: string
  timeout?: number
  retries?: number
  critical?: boolean
  metadata?: Record<string, any>
  check?: () => Promise<HealthCheckResult>
}

export interface CustomHealthCheck {
  name: string
  check: () => Promise<HealthCheckResult>
  critical?: boolean
  timeout?: number
  retries?: number
}

export interface HealthCheckResult {
  status: 'healthy' | 'unhealthy' | 'degraded'
  message?: string
  duration?: number
  metadata?: Record<string, any>
  error?: string
  timestamp: number
}

export interface HealthStatus {
  status: 'healthy' | 'unhealthy' | 'degraded'
  timestamp: number
  uptime: number
  version?: string
  environment?: string
  checks: Record<string, HealthCheckResult>
  dependencies: Record<string, HealthCheckResult>
  summary: {
    total: number
    healthy: number
    unhealthy: number
    degraded: number
  }
}

/**
 * Health check manager
 */
export class HealthCheckManager {
  private config: HealthCheckConfig
  private dependencies: Map<string, DependencyConfig> = new Map()
  private customChecks: Map<string, CustomHealthCheck> = new Map()
  private lastResults: Map<string, HealthCheckResult> = new Map()
  private cachedHealth: { status: HealthStatus, expiresAt: number } | null = null
  private startTime: number = Date.now()

  constructor(config: HealthCheckConfig = {}) {
    this.config = {
      timeout: 5000,
      retries: 1,
      interval: 30000,
      gracePeriod: 60000,
      cacheTtlMs: 0,
      ...config,
    }

    // Register dependencies
    if (this.config.dependencies) {
      for (const dep of this.config.dependencies) {
        this.addDependency(dep)
      }
    }

    // Register custom checks
    if (this.config.customChecks) {
      for (const check of this.config.customChecks) {
        this.addCustomCheck(check)
      }
    }
  }

  /**
   * Add a dependency check
   */
  addDependency(config: DependencyConfig): void {
    this.dependencies.set(config.name, {
      timeout: this.config.timeout,
      retries: this.config.retries,
      critical: true,
      ...config,
    })
  }

  /**
   * Add a custom health check
   */
  addCustomCheck(check: CustomHealthCheck): void {
    this.customChecks.set(check.name, {
      critical: true,
      timeout: this.config.timeout,
      ...check,
    })
  }

  /**
   * Remove a dependency check
   */
  removeDependency(name: string): boolean {
    return this.dependencies.delete(name)
  }

  /**
   * Remove a custom check
   */
  removeCustomCheck(name: string): boolean {
    return this.customChecks.delete(name)
  }

  /**
   * Perform all health checks (with optional TTL caching when `cacheTtlMs > 0`)
   */
  async checkHealth(options?: { bypassCache?: boolean }): Promise<HealthStatus> {
    const cacheTtl = this.config.cacheTtlMs ?? 0
    if (cacheTtl > 0 && !options?.bypassCache && this.cachedHealth && Date.now() < this.cachedHealth.expiresAt) {
      return this.cachedHealth.status
    }

    const checks: Record<string, HealthCheckResult> = {}
    const dependencies: Record<string, HealthCheckResult> = {}

    // Run dependency checks
    const dependencyPromises = Array.from(this.dependencies.entries()).map(
      async ([name, config]) => {
        const result = await this.checkDependency(config)
        dependencies[name] = result
        this.lastResults.set(`dep_${name}`, result)
        return result
      },
    )

    // Run custom checks
    const customPromises = Array.from(this.customChecks.entries()).map(
      async ([name, config]) => {
        const result = await this.runCustomCheck(config)
        checks[name] = result
        this.lastResults.set(`check_${name}`, result)
        return result
      },
    )

    // Wait for all checks to complete
    await Promise.all([
      Promise.allSettled(dependencyPromises),
      Promise.allSettled(customPromises),
    ])

    // Calculate overall status
    const allResults = [...Object.values(dependencies), ...Object.values(checks)]
    const summary = {
      total: allResults.length,
      healthy: allResults.filter(r => r.status === 'healthy').length,
      unhealthy: allResults.filter(r => r.status === 'unhealthy').length,
      degraded: allResults.filter(r => r.status === 'degraded').length,
    }

    // Determine overall status using explicit per-check criticality (concurrency-safe)
    let overallStatus: 'healthy' | 'unhealthy' | 'degraded' = 'healthy'

    const hasCriticalFailure = Object.entries(dependencies).some(([name, result]) => {
      const cfg = this.dependencies.get(name)
      return cfg?.critical !== false && result.status === 'unhealthy'
    }) || Object.entries(checks).some(([name, result]) => {
      const cfg = this.customChecks.get(name)
      return cfg?.critical !== false && result.status === 'unhealthy'
    })

    if (hasCriticalFailure) {
      overallStatus = 'unhealthy'
    }
    else if (summary.unhealthy > 0 || summary.degraded > 0) {
      overallStatus = 'degraded'
    }

    const healthStatus: HealthStatus = {
      status: overallStatus,
      timestamp: Date.now(),
      uptime: Math.floor((Date.now() - this.startTime) / 1000),
      checks,
      dependencies,
      summary,
    }

    if (cacheTtl > 0) {
      this.cachedHealth = {
        status: healthStatus,
        expiresAt: Date.now() + cacheTtl,
      }
    }

    return healthStatus
  }

  /**
   * Check a specific dependency (with configured retry attempts)
   */
  private async checkDependency(config: DependencyConfig): Promise<HealthCheckResult> {
    const maxAttempts = Math.max(1, config.retries ?? this.config.retries ?? 1)
    let lastResult: HealthCheckResult | null = null

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const startTime = Date.now()
      try {
        let result: HealthCheckResult
        if (config.check) {
          result = await this.executeWithTimeout(config.check(), config.timeout || this.config.timeout!)
        }
        else {
          switch (config.type) {
            case 'http':
              result = await this.checkHttpDependency(config)
              break
            case 'database':
              result = await this.checkDatabaseDependency(config)
              break
            case 'redis':
              result = await this.checkRedisDependency(config)
              break
            case 'queue':
              result = await this.checkQueueDependency(config)
              break
            case 'file':
              result = await this.checkFileDependency(config)
              break
            default:
              result = {
                status: 'unhealthy',
                message: `Unknown dependency type: ${config.type}`,
                duration: Date.now() - startTime,
                timestamp: Date.now(),
              }
          }
        }
        if (result.status === 'healthy') {
          return result
        }
        lastResult = result
      }
      catch (error) {
        lastResult = {
          status: 'unhealthy',
          message: 'Dependency check failed',
          error: error instanceof Error ? error.message : String(error),
          duration: Date.now() - startTime,
          timestamp: Date.now(),
        }
      }
    }

    return lastResult!
  }

  /**
   * Check HTTP dependency
   */
  private async checkHttpDependency(config: DependencyConfig): Promise<HealthCheckResult> {
    const startTime = Date.now()

    if (!config.url) {
      return {
        status: 'unhealthy',
        message: 'HTTP dependency URL not configured',
        duration: 0,
        timestamp: Date.now(),
      }
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), config.timeout || this.config.timeout!)

    try {
      const response = await fetch(config.url, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'User-Agent': 'bun-router-health-check/1.0',
        },
      })

      await response.body?.cancel?.()
      const duration = Date.now() - startTime

      if (response.ok) {
        return {
          status: 'healthy',
          message: `HTTP ${response.status} ${response.statusText}`,
          duration,
          metadata: {
            status: response.status,
            statusText: response.statusText,
            url: config.url,
          },
          timestamp: Date.now(),
        }
      }
      else {
        return {
          status: response.status >= 500 ? 'unhealthy' : 'degraded',
          message: `HTTP ${response.status} ${response.statusText}`,
          duration,
          metadata: {
            status: response.status,
            statusText: response.statusText,
            url: config.url,
          },
          timestamp: Date.now(),
        }
      }
    }
    catch (error) {
      return {
        status: 'unhealthy',
        message: 'HTTP request failed',
        error: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
        metadata: { url: config.url },
        timestamp: Date.now(),
      }
    }
    finally {
      clearTimeout(timeoutId)
    }
  }

  /**
   * Check database dependency (requires explicit check() callback; fails closed otherwise)
   */
  private async checkDatabaseDependency(config: DependencyConfig): Promise<HealthCheckResult> {
    return {
      status: 'unhealthy',
      message: `Database dependency "${config.name}" requires a check() callback`,
      duration: 0,
      timestamp: Date.now(),
    }
  }

  /**
   * Check Redis dependency (requires explicit check() callback; fails closed otherwise)
   */
  private async checkRedisDependency(config: DependencyConfig): Promise<HealthCheckResult> {
    return {
      status: 'unhealthy',
      message: `Redis dependency "${config.name}" requires a check() callback`,
      duration: 0,
      timestamp: Date.now(),
    }
  }

  /**
   * Check queue dependency (requires explicit check() callback; fails closed otherwise)
   */
  private async checkQueueDependency(config: DependencyConfig): Promise<HealthCheckResult> {
    return {
      status: 'unhealthy',
      message: `Queue dependency "${config.name}" requires a check() callback`,
      duration: 0,
      timestamp: Date.now(),
    }
  }

  /**
   * Check file system dependency
   */
  private async checkFileDependency(config: DependencyConfig): Promise<HealthCheckResult> {
    const startTime = Date.now()

    try {
      if (!config.url) {
        throw new Error('File path not specified')
      }

      // Check if file/directory exists and is accessible
      const file = Bun.file(config.url)
      const exists = await file.exists()

      if (!exists) {
        return {
          status: 'unhealthy',
          message: `File not found: ${config.url}`,
          duration: Date.now() - startTime,
          timestamp: Date.now(),
        }
      }

      return {
        status: 'healthy',
        message: 'File system check successful',
        duration: Date.now() - startTime,
        metadata: {
          type: 'file',
          path: config.url,
          size: file.size,
        },
        timestamp: Date.now(),
      }
    }
    catch (error) {
      return {
        status: 'unhealthy',
        message: 'File system check failed',
        error: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
        timestamp: Date.now(),
      }
    }
  }

  /**
   * Run custom health check (with configured retry attempts)
   */
  private async runCustomCheck(config: CustomHealthCheck): Promise<HealthCheckResult> {
    const maxAttempts = Math.max(1, config.retries ?? this.config.retries ?? 1)
    let lastResult: HealthCheckResult | null = null

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const startTime = Date.now()
      try {
        const result = await this.executeWithTimeout(config.check(), config.timeout || this.config.timeout!)
        const normalized: HealthCheckResult = {
          ...result,
          duration: result.duration || (Date.now() - startTime),
        }
        if (normalized.status === 'healthy') {
          return normalized
        }
        lastResult = normalized
      }
      catch (error) {
        lastResult = {
          status: 'unhealthy',
          message: 'Custom check failed',
          error: error instanceof Error ? error.message : String(error),
          duration: Date.now() - startTime,
          timestamp: Date.now(),
        }
      }
    }

    return lastResult!
  }

  /**
   * Execute a promise with timeout
   */
  private async executeWithTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`Operation timed out after ${timeout}ms`))
      }, timeout)

      promise
        .then((result) => {
          clearTimeout(timeoutId)
          resolve(result)
        })
        .catch((error) => {
          clearTimeout(timeoutId)
          reject(error)
        })
    })
  }

  /**
   * Whether detailed error/metadata info should be exposed in HTTP health responses
   */
  shouldExposeDetails(): boolean {
    if (this.config.exposeDetails !== undefined)
      return this.config.exposeDetails
    return process.env.NODE_ENV !== 'production'
  }

  /**
   * Get the last health check results
   */
  getLastResults(): Map<string, HealthCheckResult> {
    return new Map(this.lastResults)
  }

  /**
   * Get uptime in seconds
   */
  getUptime(): number {
    return Math.floor((Date.now() - this.startTime) / 1000)
  }

  /**
   * Reset start time (for testing)
   */
  resetStartTime(): void {
    this.startTime = Date.now()
  }
}

/**
 * Global health check manager
 */
let globalHealthManager: HealthCheckManager | null = null

/**
 * Initialize global health check manager
 */
export function initializeHealthChecks(config?: HealthCheckConfig): HealthCheckManager {
  globalHealthManager = new HealthCheckManager(config)
  return globalHealthManager
}

/**
 * Get global health check manager
 */
export function getHealthManager(): HealthCheckManager | null {
  return globalHealthManager
}

function redactHealthStatus(health: HealthStatus): HealthStatus {
  const redactMap = (map: Record<string, HealthCheckResult>): Record<string, HealthCheckResult> => {
    const out: Record<string, HealthCheckResult> = {}
    for (const [name, res] of Object.entries(map)) {
      out[name] = {
        status: res.status,
        duration: res.duration,
        timestamp: res.timestamp,
      }
    }
    return out
  }
  return {
    ...health,
    checks: redactMap(health.checks),
    dependencies: redactMap(health.dependencies),
  }
}

/**
 * Health check endpoint handlers
 */
export const HealthEndpoints = {
  /**
   * Basic health check endpoint
   */
  health: async (_req: EnhancedRequest): Promise<Response> => {
    const manager = getHealthManager()
    if (!manager) {
      return new Response(JSON.stringify({
        status: 'unhealthy',
        message: 'Health checks not initialized',
      }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    try {
      const health = await manager.checkHealth()
      const status = health.status === 'healthy' ? 200 : health.status === 'degraded' ? 200 : 503
      const payload = manager.shouldExposeDetails() ? health : redactHealthStatus(health)

      return new Response(JSON.stringify(payload, null, 2), {
        status,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache',
        },
      })
    }
    catch (error) {
      const expose = manager.shouldExposeDetails()
      return new Response(JSON.stringify({
        status: 'unhealthy',
        message: 'Health check failed',
        ...(expose ? { error: error instanceof Error ? error.message : String(error) } : {}),
        timestamp: Date.now(),
      }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    }
  },

  /**
   * Readiness probe endpoint (fails only on critical dependency/check failures)
   */
  ready: async (_req: EnhancedRequest): Promise<Response> => {
    const manager = getHealthManager()
    if (!manager) {
      return new Response('Service not ready', { status: 503 })
    }

    try {
      const health = await manager.checkHealth()

      if (health.status === 'unhealthy') {
        return new Response('Service not ready', { status: 503 })
      }

      return new Response('OK', { status: 200 })
    }
    catch (error) {
      console.error(error)
      return new Response('Service not ready', { status: 503 })
    }
  },

  /**
   * Liveness probe endpoint
   */
  live: async (_req: EnhancedRequest): Promise<Response> => {
    // Simple liveness check - just return OK if the service is running
    return new Response('OK', { status: 200 })
  },

  /**
   * Startup probe endpoint (succeeds once service passes critical health checks)
   */
  startup: async (_req: EnhancedRequest): Promise<Response> => {
    const manager = getHealthManager()
    if (!manager) {
      return new Response('Service not started', { status: 503 })
    }

    try {
      const health = await manager.checkHealth()
      if (health.status === 'unhealthy') {
        return new Response('Service starting up', { status: 503 })
      }
      return new Response('OK', { status: 200 })
    }
    catch {
      return new Response('Service starting up', { status: 503 })
    }
  },
}

/**
 * Built-in dependency check factories
 */
export const DependencyChecks = {
  /**
   * HTTP service dependency
   */
  httpService: (name: string, url: string, options: Partial<DependencyConfig> = {}): DependencyConfig => ({
    name,
    type: 'http',
    url,
    timeout: 5000,
    critical: true,
    ...options,
  }),

  /**
   * Database dependency
   */
  database: (name: string, options: Partial<DependencyConfig> = {}): DependencyConfig => ({
    name,
    type: 'database',
    timeout: 3000,
    critical: true,
    ...options,
  }),

  /**
   * Redis dependency
   */
  redis: (name: string, options: Partial<DependencyConfig> = {}): DependencyConfig => ({
    name,
    type: 'redis',
    timeout: 2000,
    critical: false,
    ...options,
  }),

  /**
   * File system dependency
   */
  fileSystem: (name: string, path: string, options: Partial<DependencyConfig> = {}): DependencyConfig => ({
    name,
    type: 'file',
    url: path,
    timeout: 1000,
    critical: true,
    ...options,
  }),

  /**
   * Custom dependency with function
   */
  custom: (name: string, checkFn: () => Promise<HealthCheckResult>, options: Partial<DependencyConfig> = {}): DependencyConfig => ({
    name,
    type: 'custom',
    check: checkFn,
    timeout: 5000,
    critical: true,
    ...options,
  }),
}
