/**
 * Bun Runtime Optimization Utilities
 *
 * Generic optimization utilities leveraging Bun's runtime capabilities
 */

import { Buffer } from 'node:buffer'
import process from 'node:process'

export interface BunOptimizationConfig {
  enableJIT?: boolean
  enableGC?: boolean
  memoryLimit?: number
  cpuLimit?: number
  enableProfiling?: boolean
  enableTracing?: boolean
  /** Start background monitoring timers immediately in constructor (default: false; call startMonitoring() explicitly). */
  autoStartMonitoring?: boolean
}

export interface PerformanceMetrics {
  memoryUsage: {
    rss: number
    heapUsed: number
    heapTotal: number
    external: number
    arrayBuffers: number
  }
  cpuUsage: {
    user: number
    system: number
  }
  eventLoop: {
    delay: number
    utilization: number
  }
  gc: {
    collections: number
    duration: number
    freed: number
  }
  bunSpecific: {
    jitCompilations: number
    nativeCallsOptimized: number
    fileSystemCacheHits: number
  }
}

/**
 * Bun runtime optimizer
 */
export class BunOptimizer {
  private config: Required<BunOptimizationConfig>
  private metrics: PerformanceMetrics
  private gcObserver?: PerformanceObserver
  private performanceObserver?: PerformanceObserver
  private intervals: ReturnType<typeof setInterval>[] = []
  private monitoringStarted = false

  constructor(config: BunOptimizationConfig = {}) {
    this.config = {
      enableJIT: config.enableJIT ?? true,
      enableGC: config.enableGC ?? true,
      memoryLimit: config.memoryLimit ?? 512 * 1024 * 1024, // 512MB
      cpuLimit: config.cpuLimit ?? 80, // 80% CPU
      enableProfiling: config.enableProfiling ?? false,
      enableTracing: config.enableTracing ?? false,
      autoStartMonitoring: config.autoStartMonitoring ?? false,
      ...config,
    }

    this.metrics = this.initializeMetrics()
    if (this.config.autoStartMonitoring) {
      this.startMonitoring()
    }
  }

  /**
   * Explicitly start background monitoring timers and JIT warmup (idempotent).
   * Keeping constructor side-effect free prevents leaked timers and startup stalls
   * when callers only want helper utilities like optimizeFunction/createBufferOptimizer.
   */
  startMonitoring(): void {
    if (this.monitoringStarted)
      return
    this.monitoringStarted = true
    this.setupOptimizations()
    this.setupMonitoring()
  }

  /**
   * Initialize performance metrics
   */
  private initializeMetrics(): PerformanceMetrics {
    const memUsage = process.memoryUsage()
    const cpuUsage = process.cpuUsage()

    return {
      memoryUsage: {
        rss: memUsage.rss,
        heapUsed: memUsage.heapUsed,
        heapTotal: memUsage.heapTotal,
        external: memUsage.external,
        arrayBuffers: memUsage.arrayBuffers,
      },
      cpuUsage: {
        user: cpuUsage.user,
        system: cpuUsage.system,
      },
      eventLoop: {
        delay: 0,
        utilization: 0,
      },
      gc: {
        collections: 0,
        duration: 0,
        freed: 0,
      },
      bunSpecific: {
        jitCompilations: 0,
        nativeCallsOptimized: 0,
        fileSystemCacheHits: 0,
      },
    }
  }

  /**
   * Setup Bun-specific optimizations
   */
  private setupOptimizations(): void {
    // Enable JIT compilation hints
    if (this.config.enableJIT) {
      this.enableJITOptimizations()
    }

    // Configure garbage collection
    if (this.config.enableGC) {
      this.configureGarbageCollection()
    }

    // Set memory limits
    if (this.config.memoryLimit > 0) {
      this.setMemoryLimits()
    }
  }

  /**
   * Enable JIT compilation optimizations
   */
  private enableJITOptimizations(): void {
    // Bun-specific JIT hints
    if (typeof Bun !== 'undefined') {
      // Warm up common code paths
      this.warmupCodePaths()

      // Enable native optimizations
      this.enableNativeOptimizations()
    }
  }

  /**
   * Warm up common code paths for JIT
   */
  private warmupCodePaths(): void {
    // Common operations to warm up JIT
    const warmupOperations = [
      () => JSON.stringify({ test: 'data' }),
      () => JSON.parse('{"test":"data"}'),
      () => new URL('http://localhost:3000'),
      () => new Headers({ 'content-type': 'application/json' }),
      () => new Response('test'),
      () => Buffer.from('test'),
      () => new TextEncoder().encode('test'),
      () => new TextDecoder().decode(new Uint8Array([116, 101, 115, 116])),
    ]

    // Run warmup operations multiple times
    for (let i = 0; i < 100; i++) {
      warmupOperations.forEach((op) => {
        try {
          op()
        }
        catch (error) {
          console.error(error)
          // Ignore warmup errors
        }
      })
    }

    this.metrics.bunSpecific.jitCompilations += warmupOperations.length
  }

  /**
   * Record native optimization readiness without monkey-patching global `fetch` or `Bun.file`.
   */
  private enableNativeOptimizations(): void {
    // Do not overwrite globalThis.fetch or Bun.file — mutating globals adds overhead
    // and breaks test mocks and concurrent optimizer instances.
    this.metrics.bunSpecific.nativeCallsOptimized++
  }

  /**
   * Configure garbage collection
   */
  private configureGarbageCollection(): void {
    // Setup GC monitoring
    if (typeof PerformanceObserver !== 'undefined') {
      this.gcObserver = new (PerformanceObserver as any)((list: PerformanceObserverEntryList) => {
        for (const entry of list.getEntries()) {
          if (entry.entryType === 'gc') {
            this.metrics.gc.collections++
            this.metrics.gc.duration += entry.duration
          }
        }
      })

      try {
        this.gcObserver?.observe({ entryTypes: ['gc'] })
      }
      catch {
        // GC observation not supported
      }
    }

    // Trigger periodic GC if memory usage is high
    const gcTimer = setInterval(() => {
      const memUsage = process.memoryUsage()
      if (memUsage.heapUsed > this.config.memoryLimit * 0.8) {
        if (globalThis.gc) {
          const before = memUsage.heapUsed
          globalThis.gc()
          const after = process.memoryUsage().heapUsed
          this.metrics.gc.freed += Math.max(0, before - after)
        }
      }
    }, 30000) // Check every 30 seconds
    gcTimer.unref?.()
    this.intervals.push(gcTimer)
  }

  /**
   * Set memory limits
   */
  private setMemoryLimits(): void {
    // Monitor memory usage
    const memTimer = setInterval(() => {
      const memUsage = process.memoryUsage()
      this.metrics.memoryUsage = {
        rss: memUsage.rss,
        heapUsed: memUsage.heapUsed,
        heapTotal: memUsage.heapTotal,
        external: memUsage.external,
        arrayBuffers: memUsage.arrayBuffers,
      }

      // Warn if approaching memory limit
      if (memUsage.heapUsed > this.config.memoryLimit * 0.9) {
        console.warn(`Memory usage approaching limit: ${Math.round(memUsage.heapUsed / 1024 / 1024)}MB`)
      }
    }, 5000) // Check every 5 seconds
    memTimer.unref?.()
    this.intervals.push(memTimer)
  }

  /**
   * Setup performance monitoring
   */
  private setupMonitoring(): void {
    // Monitor event loop
    const loopTimer = setInterval(() => {
      const start = performance.now()
      setImmediate(() => {
        const delay = performance.now() - start
        this.metrics.eventLoop.delay = delay
        this.metrics.eventLoop.utilization = Math.min(delay / 16.67, 1) // 60fps baseline
      })
    }, 1000)
    loopTimer.unref?.()
    this.intervals.push(loopTimer)

    // Monitor CPU usage
    const cpuTimer = setInterval(() => {
      const cpuUsage = process.cpuUsage()
      this.metrics.cpuUsage = {
        user: cpuUsage.user,
        system: cpuUsage.system,
      }
    }, 5000)
    cpuTimer.unref?.()
    this.intervals.push(cpuTimer)

    // Setup performance observer
    if (typeof PerformanceObserver !== 'undefined') {
      this.performanceObserver = new (PerformanceObserver as any)((list: PerformanceObserverEntryList) => {
        for (const entry of list.getEntries()) {
          if (entry.entryType === 'measure') {
            // Track custom performance measures
          }
        }
      })

      try {
        this.performanceObserver?.observe({ entryTypes: ['measure', 'navigation'] as any })
      }
      catch {
        // Performance observation not supported
      }
    }
  }

  /**
   * Get current performance metrics
   */
  getMetrics(): PerformanceMetrics {
    return { ...this.metrics }
  }

  /**
   * Optimize specific function
   */
  optimizeFunction<T extends (...args: any[]) => any>(fn: T, options: {
    memoize?: boolean
    maxCacheSize?: number
    warmup?: boolean
    warmupArgs?: Parameters<T>
    profile?: boolean
  } = {}): T {
    let memoCache: Map<string, any> | undefined
    const maxCacheSize = options.maxCacheSize ?? 1000
    let callCount = 0

    if (options.memoize) {
      memoCache = new Map()
    }

    // Only run warmup when explicit warmupArgs are provided (never blindly invoke fn() with 0 args)
    if (options.warmup && options.warmupArgs !== undefined) {
      for (let i = 0; i < 10; i++) {
        fn(...options.warmupArgs)
      }
    }

    const optimizedFn = ((...args: any[]) => {
      callCount++
      const start = options.profile ? performance.now() : 0

      let result: any
      if (memoCache) {
        const key = JSON.stringify(args)
        if (memoCache.has(key)) {
          result = memoCache.get(key)
        }
        else {
          result = fn(...args)
          if (memoCache.size >= maxCacheSize) {
            const oldestKey = memoCache.keys().next().value
            if (oldestKey !== undefined)
              memoCache.delete(oldestKey)
          }
          memoCache.set(key, result)
        }
      }
      else {
        result = fn(...args)
      }

      if (options.profile) {
        const duration = performance.now() - start
        if (duration > 10) {
          // eslint-disable-next-line pickier/no-unused-vars
          console.warn(`Slow function call: ${fn.name || 'anonymous'} took ${duration.toFixed(2)}ms`)
        }
      }

      return result
    }) as T

    // Add metadata
    Object.defineProperty(optimizedFn, 'callCount', {
      get: () => callCount,
    })

    Object.defineProperty(optimizedFn, 'clearCache', {
      value: () => memoCache?.clear(),
    })

    return optimizedFn
  }

  /**
   * Create optimized buffer operations (zeroed buffers + double-return aliasing protection)
   */
  createBufferOptimizer() {
    const bufferPool = new Map<number, Buffer[]>()
    const inPool = new WeakSet<Buffer>()

    return {
      /**
       * Get zeroed buffer from pool or allocate a fresh zeroed Buffer
       */
      getBuffer: (size: number): Buffer => {
        const pool = bufferPool.get(size)
        const buffer = pool?.pop()

        if (buffer) {
          inPool.delete(buffer)
          buffer.fill(0)
          return buffer
        }

        return Buffer.alloc(size)
      },

      /**
       * Return buffer to pool (guards against double-return aliasing)
       */
      returnBuffer: (buffer: Buffer): void => {
        if (inPool.has(buffer))
          return
        const size = buffer.length
        const pool = bufferPool.get(size) || []

        if (pool.length < 10) { // Limit pool size
          buffer.fill(0)
          inPool.add(buffer)
          pool.push(buffer)
          bufferPool.set(size, pool)
        }
      },

      /**
       * Clear buffer pools
       */
      clearPools: (): void => {
        for (const pool of bufferPool.values()) {
          for (const buf of pool) inPool.delete(buf)
        }
        bufferPool.clear()
      },

      /**
       * Get pool statistics
       */
      getStats: (): Record<number, number> => {
        const stats: Record<number, number> = {}
        bufferPool.forEach((pool, size) => {
          stats[size] = pool.length
        })
        return stats
      },
    }
  }

  /**
   * Create optimized JSON operations (clones cached parsed values to prevent caller mutation leaks)
   */
  createJSONOptimizer() {
    const parseCache = new Map<string, any>()

    return {
      /**
       * Optimized JSON parse with caching (returns a cloned copy so mutations never corrupt the cache)
       */
      parse: (text: string): any => {
        if (parseCache.has(text)) {
          return structuredClone(parseCache.get(text))
        }

        const result = JSON.parse(text)

        if (parseCache.size < 1000) {
          parseCache.set(text, structuredClone(result))
        }

        return result
      },

      /**
       * JSON stringify (never caches mutable object references to prevent stale serializations)
       */
      stringify: (value: any): string => {
        return JSON.stringify(value)
      },

      /**
       * Clear JSON caches
       */
      clearCaches: (): void => {
        parseCache.clear()
      },

      /**
       * Get cache statistics
       */
      getStats: (): { parseCache: number, stringifyCache: number } => ({
        parseCache: parseCache.size,
        stringifyCache: 0,
      }),
    }
  }

  /**
   * Create worker pool for CPU-intensive tasks (correlates tasks by ID so out-of-order responses never cross-wire)
   */
  createWorkerPool(workerScript: string, poolSize: number = navigator.hardwareConcurrency || 4) {
    const workers: Worker[] = []
    const pendingTasks = new Map<number, {
      resolve: (value: any) => void
      reject: (error: any) => void
      workerIndex: number
    }>()
    let nextTaskId = 1
    let currentWorker = 0
    let terminated = false

    const spawnWorker = (workerIndex: number): Worker => {
      const worker = new Worker(workerScript)

      worker.onmessage = (event) => {
        const payload = event.data
        const taskId = payload && typeof payload === 'object' ? payload.id : undefined
        const task = typeof taskId === 'number'
          ? pendingTasks.get(taskId)
          : undefined

        if (task) {
          pendingTasks.delete(taskId)
          if (payload.error) {
            task.reject(new Error(payload.error))
          }
          else {
            task.resolve(payload.result)
          }
          return
        }

        // Legacy worker fallback: resolve first task assigned to this worker
        for (const [id, pending] of pendingTasks) {
          if (pending.workerIndex === workerIndex) {
            pendingTasks.delete(id)
            if (payload && typeof payload === 'object' && payload.error) {
              pending.reject(new Error(payload.error))
            }
            else {
              pending.resolve(payload && typeof payload === 'object' && 'result' in payload ? payload.result : payload)
            }
            break
          }
        }
      }

      worker.onerror = (error) => {
        for (const [id, pending] of pendingTasks) {
          if (pending.workerIndex === workerIndex) {
            pendingTasks.delete(id)
            pending.reject(error)
          }
        }

        // Respawn crashed worker so round-robin slots stay healthy
        if (!terminated && workers[workerIndex] === worker) {
          try {
            worker.terminate()
          }
          catch {
            // ignore terminate failure on dead worker
          }
          try {
            workers[workerIndex] = spawnWorker(workerIndex)
          }
          catch {
            // keep slot empty if respawn itself throws
          }
        }
      }

      return worker
    }

    // Initialize workers
    for (let i = 0; i < poolSize; i++) {
      workers.push(spawnWorker(i))
    }

    return {
      /**
       * Execute task in worker
       */
      execute: <T>(data: any): Promise<T> => {
        if (terminated || workers.length === 0) {
          return Promise.reject(new Error('Worker pool has been terminated'))
        }
        return new Promise((resolve, reject) => {
          const id = nextTaskId++
          const workerIndex = currentWorker
          const worker = workers[workerIndex]!
          currentWorker = (currentWorker + 1) % workers.length

          pendingTasks.set(id, { resolve, reject, workerIndex })
          worker.postMessage({ id, data })
        })
      },

      /**
       * Terminate all workers and reject any pending tasks
       */
      terminate: (): void => {
        terminated = true
        for (const [id, task] of pendingTasks) {
          pendingTasks.delete(id)
          task.reject(new Error('Worker pool terminated'))
        }
        workers.forEach(worker => worker.terminate())
        workers.length = 0
      },

      /**
       * Get pool statistics
       */
      getStats: (): { poolSize: number, queueSize: number, activeWorkers: number } => ({
        poolSize: workers.length,
        queueSize: pendingTasks.size,
        activeWorkers: Math.min(workers.length, pendingTasks.size),
      }),
    }
  }

  /**
   * Generate performance report
   */
  generateReport(): string {
    const metrics = this.getMetrics()

    return `
# Bun Runtime Performance Report

## Memory Usage
- RSS: ${Math.round(metrics.memoryUsage.rss / 1024 / 1024)}MB
- Heap Used: ${Math.round(metrics.memoryUsage.heapUsed / 1024 / 1024)}MB
- Heap Total: ${Math.round(metrics.memoryUsage.heapTotal / 1024 / 1024)}MB
- External: ${Math.round(metrics.memoryUsage.external / 1024 / 1024)}MB
- Array Buffers: ${Math.round(metrics.memoryUsage.arrayBuffers / 1024 / 1024)}MB

## CPU Usage
- User: ${Math.round(metrics.cpuUsage.user / 1000)}ms
- System: ${Math.round(metrics.cpuUsage.system / 1000)}ms

## Event Loop
- Delay: ${metrics.eventLoop.delay.toFixed(2)}ms
- Utilization: ${(metrics.eventLoop.utilization * 100).toFixed(1)}%

## Garbage Collection
- Collections: ${metrics.gc.collections}
- Total Duration: ${metrics.gc.duration.toFixed(2)}ms
- Memory Freed: ${Math.round(metrics.gc.freed / 1024 / 1024)}MB

## Bun-Specific Optimizations
- JIT Compilations: ${metrics.bunSpecific.jitCompilations}
- Native Calls Optimized: ${metrics.bunSpecific.nativeCallsOptimized}
- File System Cache Hits: ${metrics.bunSpecific.fileSystemCacheHits}

## Configuration
- JIT Enabled: ${this.config.enableJIT}
- GC Enabled: ${this.config.enableGC}
- Memory Limit: ${Math.round(this.config.memoryLimit / 1024 / 1024)}MB
- CPU Limit: ${this.config.cpuLimit}%
- Profiling: ${this.config.enableProfiling}
- Tracing: ${this.config.enableTracing}
    `.trim()
  }

  /**
   * Cleanup resources
   */
  cleanup(): void {
    for (const timer of this.intervals) {
      clearInterval(timer)
    }
    this.intervals.length = 0
    this.gcObserver?.disconnect()
    this.performanceObserver?.disconnect()
    this.monitoringStarted = false
  }
}

/**
 * Bun optimization utilities
 */
export const BunUtils = {
  /**
   * Check if running in Bun runtime
   */
  isBun: (): boolean => {
    return typeof Bun !== 'undefined'
  },

  /**
   * Get Bun version
   */
  getBunVersion: (): string => {
    return typeof Bun !== 'undefined' ? Bun.version : 'Not running in Bun'
  },

  /**
   * Return the async function directly without wrapping overhead
   */
  optimizeAsync: <T extends (...args: any[]) => Promise<any>>(fn: T): T => fn,

  /**
   * Create optimized stream processor
   */
  createStreamProcessor: () => {
    return {
      /**
       * Process readable stream with Bun optimizations
       */
      processStream: async (stream: ReadableStream): Promise<Uint8Array> => {
        const reader = stream.getReader()
        const chunks: Uint8Array[] = []
        let totalLength = 0

        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done)
              break

            chunks.push(value)
            totalLength += value.length
          }

          // Use Bun's optimized buffer concatenation
          const result = new Uint8Array(totalLength)
          let offset = 0

          for (const chunk of chunks) {
            result.set(chunk, offset)
            offset += chunk.length
          }

          return result
        }
        finally {
          reader.releaseLock()
        }
      },

      /**
       * Create optimized transform stream
       */
      createTransformStream: <T, U>(
        transformer: (chunk: T) => U | Promise<U>,
      ): TransformStream<T, U> => {
        return new TransformStream({
          async transform(chunk, controller) {
            try {
              const result = await transformer(chunk)
              controller.enqueue(result)
            }
            catch (error) {
              controller.error(error)
            }
          },
        })
      },
    }
  },
}

/**
 * Bun optimization factory functions
 */
export const BunOptimizationFactory = {
  /**
   * Create development optimizer
   */
  createDevelopment: (): BunOptimizer => {
    return new BunOptimizer({
      enableJIT: true,
      enableGC: true,
      memoryLimit: 1024 * 1024 * 1024, // 1GB
      cpuLimit: 90,
      enableProfiling: true,
      enableTracing: true,
    })
  },

  /**
   * Create production optimizer
   */
  createProduction: (): BunOptimizer => {
    return new BunOptimizer({
      enableJIT: true,
      enableGC: true,
      memoryLimit: 512 * 1024 * 1024, // 512MB
      cpuLimit: 80,
      enableProfiling: false,
      enableTracing: false,
    })
  },

  /**
   * Create testing optimizer
   */
  createTesting: (): BunOptimizer => {
    return new BunOptimizer({
      enableJIT: false,
      enableGC: false,
      memoryLimit: 256 * 1024 * 1024, // 256MB
      cpuLimit: 70,
      enableProfiling: false,
      enableTracing: false,
    })
  },
}

/**
 * Global Bun optimizer instance
 */
let globalOptimizer: BunOptimizer | null = null

/**
 * Initialize global Bun optimizer
 */
export function initializeBunOptimizer(config?: BunOptimizationConfig): BunOptimizer {
  if (!globalOptimizer) {
    globalOptimizer = new BunOptimizer(config)
  }
  return globalOptimizer
}

/**
 * Get global Bun optimizer
 */
export function getBunOptimizer(): BunOptimizer | null {
  return globalOptimizer
}
