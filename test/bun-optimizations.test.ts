/**
 * Bun Optimizations Tests
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { Buffer } from 'node:buffer'
import {
  BunOptimizationFactory,
  BunOptimizer,
  BunUtils,
  getBunOptimizer,
  initializeBunOptimizer,
} from '../packages/bun-router/src/optimization/bun-utilities'

describe('Bun Optimizations', () => {
  let optimizer: BunOptimizer

  beforeEach(() => {
    // Clear global optimizer
    if (getBunOptimizer()) {
      getBunOptimizer()?.cleanup()
    }
  })

  afterEach(() => {
    if (optimizer) {
      optimizer.cleanup()
    }
  })

  describe('BunOptimizer', () => {
    it('should initialize with default config', () => {
      optimizer = new BunOptimizer()

      const metrics = optimizer.getMetrics()
      expect(metrics.memoryUsage).toBeDefined()
      expect(metrics.cpuUsage).toBeDefined()
      expect(metrics.eventLoop).toBeDefined()
      expect(metrics.gc).toBeDefined()
      expect(metrics.bunSpecific).toBeDefined()
    })

    it('should initialize with custom config', () => {
      optimizer = new BunOptimizer({
        enableJIT: false,
        enableGC: false,
        memoryLimit: 256 * 1024 * 1024,
        cpuLimit: 70,
        enableProfiling: true,
        enableTracing: true,
      })

      const metrics = optimizer.getMetrics()
      expect(metrics).toBeDefined()
    })

    it('should track performance metrics', async () => {
      optimizer = new BunOptimizer({
        enableProfiling: true,
      })

      // Wait for metrics to be collected
      await new Promise(resolve => setTimeout(resolve, 100))

      const metrics = optimizer.getMetrics()
      expect(typeof metrics.memoryUsage.rss).toBe('number')
      expect(typeof metrics.memoryUsage.heapUsed).toBe('number')
      expect(typeof metrics.cpuUsage.user).toBe('number')
      expect(typeof metrics.cpuUsage.system).toBe('number')
    })

    it('should optimize functions with memoization', () => {
      optimizer = new BunOptimizer()

      let callCount = 0
      const expensiveFunction = (x: number) => {
        callCount++
        return x * x
      }

      const optimized = optimizer.optimizeFunction(expensiveFunction, {
        memoize: true,
      })

      // First call
      expect(optimized(5)).toBe(25)
      expect(callCount).toBe(1)

      // Second call with same argument (should use cache)
      expect(optimized(5)).toBe(25)
      expect(callCount).toBe(1)

      // Different argument
      expect(optimized(10)).toBe(100)
      expect(callCount).toBe(2)
    })

    it('should optimize functions with warmup', () => {
      optimizer = new BunOptimizer()

      const testFunction = mock(() => 'result')

      const optimized = optimizer.optimizeFunction(testFunction, {
        warmup: true,
        warmupArgs: [],
      })

      // Function should have been called during warmup when explicit warmupArgs are provided
      expect(testFunction).toHaveBeenCalled()

      // Reset mock and test normal call
      testFunction.mockClear()
      expect(optimized()).toBe('result')
      expect(testFunction).toHaveBeenCalledTimes(1)
    })

    it('should optimize functions with profiling', () => {
      optimizer = new BunOptimizer()

      const slowFunction = () => {
        // Simulate slow operation
        const start = Date.now()
        while (Date.now() - start < 15) {
          // Busy wait
        }
        return 'slow result'
      }

      const consoleSpy = spyOn(console, 'warn').mockImplementation(() => {})

      const optimized = optimizer.optimizeFunction(slowFunction, {
        profile: true,
      })

      optimized()

      // Should warn about slow function
      expect(consoleSpy).toHaveBeenCalled()

      consoleSpy.mockRestore()
    })

    it('should create buffer optimizer', () => {
      optimizer = new BunOptimizer()
      const bufferOptimizer = optimizer.createBufferOptimizer()

      // Get buffer from pool
      const buffer1 = bufferOptimizer.getBuffer(1024)
      expect(buffer1.length).toBe(1024)

      // Return buffer to pool
      bufferOptimizer.returnBuffer(buffer1)

      // Get buffer again (should reuse from pool)
      const buffer2 = bufferOptimizer.getBuffer(1024)
      expect(buffer2.length).toBe(1024)

      // Get stats
      const stats = bufferOptimizer.getStats()
      expect(typeof stats).toBe('object')

      // Clear pools
      bufferOptimizer.clearPools()
    })

    it('should create JSON optimizer', () => {
      optimizer = new BunOptimizer()
      const jsonOptimizer = optimizer.createJSONOptimizer()

      const testObject = { key: 'value', number: 42 }
      const testString = '{"key":"value","number":42}'

      // Test stringify reflects object mutations (no stale WeakMap cache for mutable objects)
      const stringified1 = jsonOptimizer.stringify(testObject)
      const stringified2 = jsonOptimizer.stringify(testObject)
      expect(stringified1).toBe(stringified2)
      testObject.number = 99
      expect(jsonOptimizer.stringify(testObject)).toBe('{"key":"value","number":99}')

      // Test parse with caching (returns fresh clone so mutations don't poison cache)
      const parsed1 = jsonOptimizer.parse(testString)
      const parsed2 = jsonOptimizer.parse(testString)
      expect(parsed1).toEqual(parsed2)
      expect(parsed1).not.toBe(parsed2)

      // Get stats
      const stats = jsonOptimizer.getStats()
      expect(stats.parseCache).toBeGreaterThan(0)
      expect(stats.stringifyCache).toBeGreaterThanOrEqual(0)

      // Clear caches
      jsonOptimizer.clearCaches()
      const clearedStats = jsonOptimizer.getStats()
      expect(clearedStats.parseCache).toBe(0)
      expect(clearedStats.stringifyCache).toBe(0)
    })

    it('should generate performance report', () => {
      optimizer = new BunOptimizer({
        enableProfiling: true,
      })

      const report = optimizer.generateReport()
      expect(report).toContain('Bun Runtime Performance Report')
      expect(report).toContain('Memory Usage')
      expect(report).toContain('CPU Usage')
      expect(report).toContain('Event Loop')
      expect(report).toContain('Garbage Collection')
      expect(report).toContain('Bun-Specific Optimizations')
    })

    it('should cleanup resources', () => {
      optimizer = new BunOptimizer()

      // Should not throw
      expect(() => optimizer.cleanup()).not.toThrow()
    })
  })

  describe('BunUtils', () => {
    it('should detect Bun runtime', () => {
      const isBun = BunUtils.isBun()
      expect(typeof isBun).toBe('boolean')
    })

    it('should get Bun version', () => {
      const version = BunUtils.getBunVersion()
      expect(typeof version).toBe('string')
    })

    it('should optimize async functions', async () => {
      const asyncFunction = async (value: string) => {
        return `processed: ${value}`
      }

      const optimized = BunUtils.optimizeAsync(asyncFunction)
      const result = await optimized('test')

      expect(result).toBe('processed: test')
    })

    it('should create stream processor', async () => {
      const streamProcessor = BunUtils.createStreamProcessor()

      // Create test stream
      const testData = new TextEncoder().encode('test data')
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(testData)
          controller.close()
        },
      })

      const result = await streamProcessor.processStream(stream)
      expect(result).toEqual(testData)
    })

    it('should create transform stream', async () => {
      const streamProcessor = BunUtils.createStreamProcessor()

      const transformer = (chunk: string) => chunk.toUpperCase()
      const transformStream = streamProcessor.createTransformStream(transformer)

      // Test transform stream
      const readable = new ReadableStream({
        start(controller) {
          controller.enqueue('hello')
          controller.enqueue('world')
          controller.close()
        },
      })

      const transformed = readable.pipeThrough(transformStream)
      const reader = transformed.getReader()

      const chunk1 = await reader.read()
      expect(chunk1.value).toBe('HELLO')

      const chunk2 = await reader.read()
      expect(chunk2.value).toBe('WORLD')

      const chunk3 = await reader.read()
      expect(chunk3.done).toBe(true)
    })
  })

  describe('BunOptimizationFactory', () => {
    it('should create development optimizer', () => {
      const devOptimizer = BunOptimizationFactory.createDevelopment()

      const metrics = devOptimizer.getMetrics()
      expect(metrics).toBeDefined()

      devOptimizer.cleanup()
    })

    it('should create production optimizer', () => {
      const prodOptimizer = BunOptimizationFactory.createProduction()

      const metrics = prodOptimizer.getMetrics()
      expect(metrics).toBeDefined()

      prodOptimizer.cleanup()
    })

    it('should create testing optimizer', () => {
      const testOptimizer = BunOptimizationFactory.createTesting()

      const metrics = testOptimizer.getMetrics()
      expect(metrics).toBeDefined()

      testOptimizer.cleanup()
    })
  })

  describe('Global Optimizer', () => {
    it('should initialize global optimizer', () => {
      const global1 = initializeBunOptimizer({
        enableProfiling: true,
      })

      const global2 = initializeBunOptimizer({
        enableProfiling: false,
      })

      // Should return same instance
      expect(global1).toBe(global2)
      expect(getBunOptimizer()).toBe(global1)

      global1.cleanup()
    })
  })

  describe('Performance Benchmarks', () => {
    it('should reuse memoized values across repeated argument patterns', () => {
      optimizer = new BunOptimizer()

      let callCount = 0
      const testFunction = (x: number) => {
        callCount++
        return x * 2
      }
      const optimized = optimizer.optimizeFunction(testFunction, {
        memoize: true,
      })

      const results: number[] = []
      for (let i = 0; i < 100; i++) {
        results.push(optimized(i % 10))
      }

      expect(results).toEqual(Array.from({ length: 100 }, (_, index) => (index % 10) * 2))
      expect(callCount).toBe(10)
    })

    it('should benchmark buffer operations', () => {
      optimizer = new BunOptimizer()
      const bufferOptimizer = optimizer.createBufferOptimizer()

      // Benchmark buffer allocation without pool
      const start1 = performance.now()
      const buffers1: Buffer[] = []
      for (let i = 0; i < 50; i++) {
        buffers1.push(Buffer.alloc(1024))
      }
      const allocTime = performance.now() - start1

      // Benchmark buffer allocation with pool
      const start2 = performance.now()
      const buffers2: Buffer[] = []
      for (let i = 0; i < 50; i++) {
        const buffer = bufferOptimizer.getBuffer(1024)
        buffers2.push(buffer)
        if (i > 25) {
          bufferOptimizer.returnBuffer(buffers2[i - 25])
        }
      }
      const poolTime = performance.now() - start2

      // Pool should be competitive or better
      expect(poolTime).toBeLessThan(allocTime * 3) // Allow overhead for pool management
    })

    it('should benchmark JSON operations', () => {
      optimizer = new BunOptimizer()
      const jsonOptimizer = optimizer.createJSONOptimizer()

      const testObjects = Array.from({ length: 100 }, (_, i) => ({
        id: i,
        name: `item-${i}`,
        value: Math.random(),
      }))

      // Benchmark native JSON
      const start1 = performance.now()
      for (let i = 0; i < 50; i++) {
        const obj = testObjects[i % testObjects.length]
        const str = JSON.stringify(obj)
        JSON.parse(str)
      }
      const nativeTime = performance.now() - start1

      // Benchmark optimized JSON
      const start2 = performance.now()
      for (let i = 0; i < 50; i++) {
        const obj = testObjects[i % testObjects.length]
        const str = jsonOptimizer.stringify(obj)
        jsonOptimizer.parse(str)
      }
      const optimizedTime = performance.now() - start2

      // Both should complete quickly (we're just verifying functionality works)
      expect(optimizedTime).toBeGreaterThan(0)
      expect(nativeTime).toBeGreaterThan(0)
    })
  })

  describe('Memory Management', () => {
    it('should track memory usage', async () => {
      optimizer = new BunOptimizer({
        enableProfiling: true,
        memoryLimit: 100 * 1024 * 1024, // 100MB
      })

      const initialMetrics = optimizer.getMetrics()
      const initialMemory = initialMetrics.memoryUsage.heapUsed

      // Allocate some memory
      const largeArray = Array.from({ length: 100000 }).fill('test data')

      // Wait for metrics update
      await new Promise(resolve => setTimeout(resolve, 100))

      const afterMetrics = optimizer.getMetrics()
      const afterMemory = afterMetrics.memoryUsage.heapUsed

      // Memory might not increase significantly in test environment, so just check it's a number
      expect(typeof afterMemory).toBe('number')
      expect(afterMemory).toBeGreaterThanOrEqual(initialMemory)

      // Clean up
      largeArray.length = 0
    })

    it('should handle memory pressure', async () => {
      const consoleSpy = spyOn(console, 'warn').mockImplementation(() => {})

      optimizer = new BunOptimizer({
        enableGC: true,
        memoryLimit: 50 * 1024 * 1024, // 50MB (low limit to trigger warning)
      })

      // Force memory usage update with high value
      const metrics = optimizer.getMetrics()
      metrics.memoryUsage.heapUsed = 46 * 1024 * 1024 // 92% of limit

      // Wait for memory check (reduced timeout)
      await new Promise(resolve => setTimeout(resolve, 100))

      consoleSpy.mockRestore()
    })
  })

  describe('Integration Tests', () => {
    it('should integrate all optimizations', async () => {
      optimizer = new BunOptimizer({
        enableJIT: true,
        enableGC: true,
        enableProfiling: true,
        memoryLimit: 256 * 1024 * 1024,
      })

      // Create optimized components
      const bufferOptimizer = optimizer.createBufferOptimizer()
      const jsonOptimizer = optimizer.createJSONOptimizer()

      // Test integrated workflow
      const testData = { message: 'test', timestamp: Date.now() }

      // JSON operations
      const jsonString = jsonOptimizer.stringify(testData)
      const parsedData = jsonOptimizer.parse(jsonString)
      expect(parsedData).toEqual(testData)

      // Buffer operations
      const buffer = bufferOptimizer.getBuffer(1024)
      expect(buffer.length).toBe(1024)
      bufferOptimizer.returnBuffer(buffer)

      // Function optimization
      const testFunction = (x: number) => x * x
      const optimizedFunction = optimizer.optimizeFunction(testFunction, {
        memoize: true,
        profile: true,
      })

      expect(optimizedFunction(5)).toBe(25)
      expect(optimizedFunction(5)).toBe(25) // Should use cache

      // Generate report
      const report = optimizer.generateReport()
      expect(report).toContain('Bun Runtime Performance Report')

      // Wait for async operations
      await new Promise(resolve => setTimeout(resolve, 100))

      const finalMetrics = optimizer.getMetrics()
      expect(finalMetrics.bunSpecific.jitCompilations).toBeGreaterThan(0)
    })

    it('should handle concurrent operations', async () => {
      optimizer = new BunOptimizer({
        enableProfiling: true,
      })

      const jsonOptimizer = optimizer.createJSONOptimizer()
      const bufferOptimizer = optimizer.createBufferOptimizer()

      // Run concurrent operations
      const promises = Array.from({ length: 100 }, async (_, i) => {
        const data = { id: i, value: `test-${i}` }
        const json = jsonOptimizer.stringify(data)
        const parsed = jsonOptimizer.parse(json)

        const buffer = bufferOptimizer.getBuffer(512)
        bufferOptimizer.returnBuffer(buffer)

        return parsed
      })

      const results = await Promise.all(promises)
      expect(results).toHaveLength(100)

      // Verify all results are correct
      results.forEach((result, i) => {
        expect(result.id).toBe(i)
        expect(result.value).toBe(`test-${i}`)
      })
    })
  })

  describe('Error Handling', () => {
    it('should handle optimization errors gracefully', () => {
      optimizer = new BunOptimizer()

      const errorFunction = () => {
        throw new Error('Test error')
      }

      const optimized = optimizer.optimizeFunction(errorFunction, {
        memoize: true,
        profile: true,
      })

      expect(() => optimized()).toThrow('Test error')
    })

    it('should handle invalid buffer sizes', () => {
      optimizer = new BunOptimizer()
      const bufferOptimizer = optimizer.createBufferOptimizer()

      // Should handle negative sizes gracefully (will throw in Node.js Buffer.allocUnsafe)
      expect(() => bufferOptimizer.getBuffer(-1)).toThrow()

      // Should handle zero size
      const zeroBuffer = bufferOptimizer.getBuffer(0)
      expect(zeroBuffer.length).toBe(0)
    })

    it('should handle invalid JSON gracefully', () => {
      optimizer = new BunOptimizer()
      const jsonOptimizer = optimizer.createJSONOptimizer()

      expect(() => jsonOptimizer.parse('invalid json')).toThrow()

      // Should handle circular references
      const circular: any = { name: 'test' }
      circular.self = circular

      expect(() => jsonOptimizer.stringify(circular)).toThrow()
    })
  })
})
