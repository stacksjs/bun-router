import type { EnhancedRequest } from '../types'
import type { TestClient } from './test-client'
import type { LoadTestConfig, PerformanceMetrics } from './types'
import { mock } from 'bun:test'
import process from 'node:process'
import { createMockRequest } from './test-request'

function computeTimingStats(times: number[]): {
  totalTime: number
  averageTime: number
  minTime: number
  maxTime: number
  p50: number
  p95: number
  p99: number
} {
  if (times.length === 0) {
    return { totalTime: 0, averageTime: 0, minTime: 0, maxTime: 0, p50: 0, p95: 0, p99: 0 }
  }

  let totalTime = 0
  let minTime = Infinity
  let maxTime = -Infinity
  for (let i = 0; i < times.length; i++) {
    const t = times[i]
    totalTime += t
    if (t < minTime)
      minTime = t
    if (t > maxTime)
      maxTime = t
  }

  const sorted = [...times].sort((a, b) => a - b)
  const pct = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]

  return {
    totalTime,
    averageTime: totalTime / times.length,
    minTime,
    maxTime,
    p50: pct(0.5),
    p95: pct(0.95),
    p99: pct(0.99),
  }
}

function triggerGarbageCollection(): void {
  if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') {
    Bun.gc(true)
  }
  else if (typeof globalThis.gc === 'function') {
    globalThis.gc()
  }
}

/** Route handler benchmark result */
export interface RouteHandlerBenchmarkResult {
  averageTime: number
  minTime: number
  maxTime: number
  totalTime: number
  throughput: number
  p50: number
  p95: number
  p99: number
}

/** Middleware benchmark result */
export interface MiddlewareBenchmarkResult {
  averageTime: number
  minTime: number
  maxTime: number
  totalTime: number
  p50: number
  p95: number
  p99: number
}

/** JSON serialization benchmark result */
export interface JsonBenchmarkResult {
  averageTime: number
  minTime: number
  maxTime: number
  totalTime: number
  dataSize: number
  p50: number
  p95: number
  p99: number
}

/** URL parsing benchmark result */
export interface UrlParsingBenchmarkResult {
  averageTime: number
  minTime: number
  maxTime: number
  totalTime: number
}

/** Memory test result */
export interface MemoryTestResult {
  heapUsedBefore: number
  heapUsedAfter: number
  heapUsedDelta: number
  rssBefore: number
  rssAfter: number
  rssDelta: number
}

/** Memory usage result */
export interface MemoryUsageResult<T> {
  averageHeapUsed: number
  maxHeapUsed: number
  memoryLeakDetected: boolean
  results: T[]
}

/** Route handler memory leak result */
export interface RouteHandlerMemoryLeakResult {
  memoryLeakDetected: boolean
  initialMemory: number
  finalMemory: number
  memoryGrowth: number
}

/** Ramp up test options */
export interface RampUpTestOptions {
  startConcurrency: number
  endConcurrency: number
  rampUpTime: number
  testDuration: number
}

/** Ramp up test result */
export interface RampUpTestResult {
  concurrency: number
  requestsPerSecond: number
  averageResponseTime: number
  errorRate: number
}

/** Spike test options */
export interface SpikeTestOptions {
  normalLoad: number
  spikeLoad: number
  spikeDuration: number
}

/** Spike test result */
export interface SpikeTestResult {
  normalPhase: any
  spikePhase: any
  recoveryPhase: any
}

/**
 * Performance testing utilities
 */
export class PerformanceTester {
  private metrics: PerformanceMetrics[] = []
  private startTime: number = 0
  private endTime: number = 0

  /**
   * Start performance measurement
   */
  start(): PerformanceTester {
    this.startTime = performance.now()
    return this
  }

  /**
   * End performance measurement
   */
  end(): PerformanceTester {
    this.endTime = performance.now()
    return this
  }

  /**
   * Record a performance metric
   */
  recordMetric(metric: PerformanceMetrics): PerformanceTester {
    this.metrics.push(metric)
    return this
  }

  /**
   * Get elapsed time
   */
  getElapsedTime(): number {
    return this.endTime - this.startTime
  }

  /**
   * Get all recorded metrics
   */
  getMetrics(): PerformanceMetrics[] {
    return [...this.metrics]
  }

  /**
   * Get average response time
   */
  getAverageResponseTime(): number {
    if (this.metrics.length === 0)
      return 0
    const total = this.metrics.reduce((sum, metric) => sum + metric.responseTime, 0)
    return total / this.metrics.length
  }

  /**
   * Get memory usage statistics
   */
  getMemoryStats(): {
    averageHeapUsed: number
    maxHeapUsed: number
    averageRSS: number
    maxRSS: number
  } {
    if (this.metrics.length === 0) {
      return { averageHeapUsed: 0, maxHeapUsed: 0, averageRSS: 0, maxRSS: 0 }
    }

    let heapSum = 0
    let maxHeap = -Infinity
    let rssSum = 0
    let maxRss = -Infinity
    for (let i = 0; i < this.metrics.length; i++) {
      const m = this.metrics[i].memoryUsage
      heapSum += m.heapUsed
      if (m.heapUsed > maxHeap)
        maxHeap = m.heapUsed
      rssSum += m.rss
      if (m.rss > maxRss)
        maxRss = m.rss
    }

    return {
      averageHeapUsed: heapSum / this.metrics.length,
      maxHeapUsed: maxHeap,
      averageRSS: rssSum / this.metrics.length,
      maxRSS: maxRss,
    }
  }

  /**
   * Clear all metrics
   */
  clear(): PerformanceTester {
    this.metrics = []
    this.startTime = 0
    this.endTime = 0
    return this
  }
}

/**
 * Load testing utilities
 */
export class LoadTester {
  private client: TestClient
  private config: LoadTestConfig

  constructor(client: TestClient, config: LoadTestConfig) {
    this.client = client
    this.config = config
  }

  /**
   * Run load test
   */
  async run(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
    requestOptions: any = {},
  ): Promise<{
      totalRequests: number
      successfulRequests: number
      failedRequests: number
      averageResponseTime: number
      minResponseTime: number
      maxResponseTime: number
      p50: number
      p95: number
      p99: number
      requestsPerSecond: number
      errors: Array<{ error: string, count: number }>
    }> {
    const results = {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      averageResponseTime: 0,
      minResponseTime: 0,
      maxResponseTime: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      requestsPerSecond: 0,
      errors: [] as Array<{ error: string, count: number }>,
    }

    const responseTimes: number[] = []
    const errorCounts = new Map<string, number>()
    const startTime = Date.now()
    const deadline = this.config.duration > 0 ? startTime + this.config.duration : Infinity

    const plannedRequests = this.config.maxRequests
      || Math.max(1, Math.floor((this.config.duration / 1000) * (this.config.requestsPerSecond || this.config.concurrency)))
    const maxConcurrency = Math.max(1, this.config.concurrency || 1)

    const inFlight = new Set<Promise<void>>()

    for (let i = 0; i < plannedRequests; i++) {
      // Enforce duration budget once at least one request has been issued (unless maxRequests was explicitly set with duration <= 0)
      if (i > 0 && Date.now() >= deadline) {
        break
      }

      let trackedPromise: Promise<void>
      trackedPromise = this.makeRequest(path, method, requestOptions)
        .then(({ elapsedMs, ok, status }) => {
          responseTimes.push(elapsedMs)
          if (ok) {
            results.successfulRequests++
          }
          else {
            const errMsg = `HTTP ${status}`
            errorCounts.set(errMsg, (errorCounts.get(errMsg) || 0) + 1)
            results.failedRequests++
          }
        })
        .catch((error) => {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error'
          errorCounts.set(errorMessage, (errorCounts.get(errorMessage) || 0) + 1)
          results.failedRequests++
        })
        .finally(() => {
          inFlight.delete(trackedPromise)
        })

      inFlight.add(trackedPromise)

      // Apply rate limiting if specified
      if (this.config.requestsPerSecond) {
        const delay = 1000 / this.config.requestsPerSecond
        await new Promise(resolve => setTimeout(resolve, delay))
      }

      // Apply concurrency limiting accurately via Set of live in-flight promises
      if (inFlight.size >= maxConcurrency) {
        await Promise.race(inFlight)
      }
    }

    // Wait for all remaining requests to complete
    await Promise.allSettled(inFlight)

    const endTime = Date.now()
    const totalTime = Math.max((endTime - startTime) / 1000, 0.001)
    const stats = computeTimingStats(responseTimes)

    results.totalRequests = results.successfulRequests + results.failedRequests
    results.averageResponseTime = stats.averageTime
    results.minResponseTime = stats.minTime
    results.maxResponseTime = stats.maxTime
    results.p50 = stats.p50
    results.p95 = stats.p95
    results.p99 = stats.p99
    results.requestsPerSecond = results.totalRequests / totalTime
    results.errors = Array.from(errorCounts.entries()).map(([error, count]) => ({ error, count }))

    return results
  }

  private async makeRequest(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    options: any,
  ): Promise<{ elapsedMs: number, ok: boolean, status: number }> {
    const startTime = performance.now()
    const response = await this.client.request(method, path, options)
    const endTime = performance.now()
    return {
      elapsedMs: endTime - startTime,
      ok: response.ok,
      status: response.status,
    }
  }
}

/** Route matching benchmark result */
export interface RouteMatchingBenchmarkResult {
  averageTime: number
  minTime: number
  maxTime: number
  totalTime: number
  matchRate: number
  p50: number
  p95: number
  p99: number
}

/**
 * Benchmark testing utilities
 */
export const benchmarkTests: {
  routeHandler: (handler: (req: EnhancedRequest) => Promise<Response>, iterations?: number) => Promise<RouteHandlerBenchmarkResult>
  middleware: (middleware: (req: EnhancedRequest, next: () => Promise<Response | null>) => Promise<Response | null>, iterations?: number) => Promise<MiddlewareBenchmarkResult>
  jsonSerialization: (data: any, iterations?: number) => Promise<JsonBenchmarkResult>
  routeMatching: (routes: Array<{ path: string, handler: any }>, testPaths: string[], iterations?: number) => Promise<RouteMatchingBenchmarkResult>
} = {
  /**
   * Benchmark route handler performance (creates a fresh Request per iteration so body/state is never stale)
   */
  routeHandler: async (
    handler: (req: EnhancedRequest) => Promise<Response>,
    iterations: number = 1000,
  ): Promise<RouteHandlerBenchmarkResult> => {
    const times: number[] = []

    for (let i = 0; i < iterations; i++) {
      const request = createMockRequest()
      const start = performance.now()
      await handler(request)
      const end = performance.now()
      times.push(end - start)
    }

    const stats = computeTimingStats(times)
    const throughput = stats.totalTime > 0 ? (iterations / stats.totalTime) * 1000 : 0

    return {
      ...stats,
      throughput,
    }
  },

  /**
   * Benchmark middleware performance (creates a fresh Request per iteration)
   */
  middleware: async (
    middleware: (req: EnhancedRequest, next: () => Promise<Response | null>) => Promise<Response | null>,
    iterations: number = 1000,
  ): Promise<MiddlewareBenchmarkResult> => {
    const times: number[] = []
    const next = mock(async () => new Response('OK'))

    for (let i = 0; i < iterations; i++) {
      const request = createMockRequest()
      const start = performance.now()
      await middleware(request, next)
      const end = performance.now()
      times.push(end - start)
    }

    return computeTimingStats(times)
  },

  /**
   * Benchmark JSON serialization
   */
  jsonSerialization: async (
    data: any,
    iterations: number = 10000,
  ): Promise<JsonBenchmarkResult> => {
    const times: number[] = []

    for (let i = 0; i < iterations; i++) {
      const start = performance.now()
      const _serialized = JSON.stringify(data)
      const end = performance.now()
      times.push(end - start)
    }

    const stats = computeTimingStats(times)
    const dataSize = JSON.stringify(data).length

    return {
      ...stats,
      dataSize,
    }
  },

  /**
   * Benchmark route matching (pre-compiles escaped route regexes outside the hot loop)
   */
  routeMatching: async (
    routes: Array<{ path: string, handler: any }>,
    testPaths: string[],
    iterations: number = 1000,
  ): Promise<RouteMatchingBenchmarkResult> => {
    const times: number[] = []
    let matches = 0

    // Pre-compile escaped route matchers outside the hot loop
    const compiled = routes.map((route) => {
      const escaped = route.path
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\{[^}]+\\\}/g, '[^/]+')
        .replace(/:[A-Za-z_]\w*/g, '[^/]+')
      return { route, regex: new RegExp(`^${escaped}$`) }
    })

    for (let i = 0; i < iterations; i++) {
      const testPath = testPaths[i % testPaths.length]
      const start = performance.now()

      const match = compiled.find(entry => entry.regex.test(testPath))
      if (match)
        matches++

      const end = performance.now()
      times.push(end - start)
    }

    const stats = computeTimingStats(times)
    const matchRate = iterations > 0 ? matches / iterations : 0

    return {
      ...stats,
      matchRate,
    }
  },
}

/**
 * Memory testing utilities
 */
export const memoryTests: {
  measureMemoryUsage: <T>(fn: () => Promise<T> | T, iterations?: number) => Promise<MemoryUsageResult<T>>
  testRouteHandlerMemoryLeaks: (handler: (req: EnhancedRequest) => Promise<Response>, iterations?: number) => Promise<RouteHandlerMemoryLeakResult>
} = {
  /**
   * Test memory usage of a function (uses Bun.gc(true) and executes fn exactly `iterations` times)
   */
  measureMemoryUsage: async <T>(
    fn: () => Promise<T> | T,
    iterations: number = 100,
  ): Promise<MemoryUsageResult<T>> => {
    const results: T[] = []
    const heapUsages: number[] = []

    triggerGarbageCollection()
    const initialHeap = process.memoryUsage().heapUsed

    for (let i = 0; i < iterations; i++) {
      const result = await fn()
      results.push(result)

      const memUsage = process.memoryUsage()
      heapUsages.push(memUsage.heapUsed)

      if (i % 10 === 0) {
        triggerGarbageCollection()
      }
    }

    triggerGarbageCollection()
    const finalHeap = process.memoryUsage().heapUsed

    let heapSum = 0
    let maxHeapUsed = 0
    for (let i = 0; i < heapUsages.length; i++) {
      heapSum += heapUsages[i]
      if (heapUsages[i] > maxHeapUsed)
        maxHeapUsed = heapUsages[i]
    }
    const averageHeapUsed = heapUsages.length > 0 ? heapSum / heapUsages.length : 0

    // Memory leak detection threshold (5MB to account for retained `results` array overhead)
    const memoryLeakDetected = (finalHeap - initialHeap) > (5 * 1024 * 1024)

    return {
      averageHeapUsed,
      maxHeapUsed,
      memoryLeakDetected,
      results,
    }
  },

  /**
   * Test for memory leaks in route handlers (uses Bun.gc(true))
   */
  testRouteHandlerMemoryLeaks: async (
    handler: (req: EnhancedRequest) => Promise<Response>,
    iterations: number = 1000,
  ): Promise<RouteHandlerMemoryLeakResult> => {
    triggerGarbageCollection()
    const initialMemory = process.memoryUsage().heapUsed

    for (let i = 0; i < iterations; i++) {
      const request = createMockRequest()
      await handler(request)

      if (i % 100 === 0) {
        triggerGarbageCollection()
      }
    }

    triggerGarbageCollection()
    const finalMemory = process.memoryUsage().heapUsed
    const memoryGrowth = finalMemory - initialMemory
    const memoryLeakDetected = memoryGrowth > (5 * 1024 * 1024) // 5MB threshold

    return {
      memoryLeakDetected,
      initialMemory,
      finalMemory,
      memoryGrowth,
    }
  },
}

/**
 * Stress testing utilities
 */
export const stressTests: {
  rampUpTest: (client: TestClient, path: string, options: RampUpTestOptions) => Promise<RampUpTestResult[]>
  spikeTest: (client: TestClient, path: string, options: SpikeTestOptions) => Promise<SpikeTestResult>
} = {
  /**
   * Stress test with increasing load (reaches exact endConcurrency on final step)
   */
  rampUpTest: async (
    client: TestClient,
    path: string,
    options: RampUpTestOptions,
  ): Promise<RampUpTestResult[]> => {
    const results: RampUpTestResult[] = []

    const steps = 10
    const stepDuration = options.testDuration / steps
    const concurrencyStep = steps > 1 ? (options.endConcurrency - options.startConcurrency) / (steps - 1) : 0

    for (let step = 0; step < steps; step++) {
      const concurrency = Math.max(1, Math.round(options.startConcurrency + (concurrencyStep * step)))

      const loadTester = new LoadTester(client, {
        duration: stepDuration,
        concurrency,
        requestsPerSecond: concurrency * 2, // Allow higher RPS than concurrency
      })

      const result = await loadTester.run(path)

      results.push({
        concurrency,
        requestsPerSecond: result.requestsPerSecond,
        averageResponseTime: result.averageResponseTime,
        errorRate: result.totalRequests > 0 ? result.failedRequests / result.totalRequests : 0,
      })
    }

    return results
  },

  /**
   * Spike test - sudden load increase
   */
  spikeTest: async (
    client: TestClient,
    path: string,
    options: SpikeTestOptions,
  ): Promise<SpikeTestResult> => {
    // Normal load phase
    const normalTester = new LoadTester(client, {
      duration: 30000, // 30 seconds
      concurrency: options.normalLoad,
    })
    const normalPhase = await normalTester.run(path)

    // Spike phase
    const spikeTester = new LoadTester(client, {
      duration: options.spikeDuration,
      concurrency: options.spikeLoad,
    })
    const spikePhase = await spikeTester.run(path)

    // Recovery phase
    const recoveryTester = new LoadTester(client, {
      duration: 30000, // 30 seconds
      concurrency: options.normalLoad,
    })
    const recoveryPhase = await recoveryTester.run(path)

    return {
      normalPhase,
      spikePhase,
      recoveryPhase,
    }
  },
}

/**
 * Performance assertion helpers
 */
export const performanceAssertions = {
  /**
   * Assert response time is within acceptable range
   */
  responseTimeWithin: (actualTime: number, maxTime: number): void => {
    if (actualTime > maxTime) {
      throw new Error(`Response time ${actualTime}ms exceeds maximum ${maxTime}ms`)
    }
  },

  /**
   * Assert throughput meets minimum requirements
   */
  throughputAtLeast: (actualThroughput: number, minThroughput: number): void => {
    if (actualThroughput < minThroughput) {
      throw new Error(`Throughput ${actualThroughput} RPS is below minimum ${minThroughput} RPS`)
    }
  },

  /**
   * Assert error rate is acceptable
   */
  errorRateBelow: (errorRate: number, maxErrorRate: number): void => {
    if (errorRate > maxErrorRate) {
      throw new Error(`Error rate ${(errorRate * 100).toFixed(2)}% exceeds maximum ${(maxErrorRate * 100).toFixed(2)}%`)
    }
  },

  /**
   * Assert memory usage is within limits
   */
  memoryUsageWithin: (actualUsage: number, maxUsage: number): void => {
    if (actualUsage > maxUsage) {
      throw new Error(`Memory usage ${(actualUsage / 1024 / 1024).toFixed(2)}MB exceeds maximum ${(maxUsage / 1024 / 1024).toFixed(2)}MB`)
    }
  },

  /**
   * Assert no memory leaks detected
   */
  noMemoryLeaks: (memoryGrowth: number, threshold: number = 5 * 1024 * 1024): void => {
    if (memoryGrowth > threshold) {
      throw new Error(`Potential memory leak detected: ${(memoryGrowth / 1024 / 1024).toFixed(2)}MB growth`)
    }
  },
}

/**
 * Factory functions
 */
export function createPerformanceTester(): PerformanceTester {
  return new PerformanceTester()
}

export function createLoadTester(client: TestClient, config: LoadTestConfig): LoadTester {
  return new LoadTester(client, config)
}

/**
 * Performance test utilities
 */
export const performanceUtils = {
  /**
   * Get current memory usage
   */
  getCurrentMemoryUsage: (): PerformanceMetrics['memoryUsage'] => {
    const usage = process.memoryUsage()
    return {
      heapUsed: usage.heapUsed,
      heapTotal: usage.heapTotal,
      external: usage.external,
      rss: usage.rss,
    }
  },

  /**
   * Get CPU usage
   */
  getCPUUsage: (): PerformanceMetrics['cpuUsage'] => {
    const usage = process.cpuUsage()
    return {
      user: usage.user,
      system: usage.system,
    }
  },

  /**
   * Create performance metric snapshot
   */
  createMetricSnapshot: (responseTime: number): PerformanceMetrics => ({
    responseTime,
    memoryUsage: performanceUtils.getCurrentMemoryUsage(),
    cpuUsage: performanceUtils.getCPUUsage(),
  }),

  /**
   * Format performance results for display
   */
  formatResults: (results: any): string => {
    return JSON.stringify(results, null, 2)
  },
}
