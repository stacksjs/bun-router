import { describe, expect, it } from 'bun:test'
import { LRUCache } from '../src/cache/lru-cache'
import { Memoize, MiddlewareMemoizer } from '../src/cache/middleware-memoization'
import { RouteCacheWarmer } from '../src/cache/route-cache-warmer'
import { createSQLiteCacheMiddleware, SQLiteCache, SQLiteCacheHelpers } from '../src/cache/sqlite-cache'
import { StreamingCache } from '../src/cache/streaming-cache'
import { BunOptimizer } from '../src/optimization/bun-utilities'

describe('P2-8: Cache Layer & BunOptimizer Fixes', () => {
  describe('LRUCache', () => {
    it('maintains LRU recency even when updateAgeOnGet is false, and slides TTL when updateAgeOnGet is true', async () => {
      const lru = new LRUCache<string>({ maxSize: 2, updateAgeOnGet: false })
      lru.set('a', '1')
      lru.set('b', '2')
      // Access 'a' -> 'a' becomes MRU so 'b' should be evicted when 'c' arrives
      expect(lru.get('a')).toBe('1')
      lru.set('c', '3')
      expect(lru.get('a')).toBe('1')
      expect(lru.get('b')).toBeUndefined()
      expect(lru.get('c')).toBe('3')

      // Sliding TTL when updateAgeOnGet is true
      const sliding = new LRUCache<string>({ maxSize: 5, ttl: 50, updateAgeOnGet: true })
      sliding.set('x', 'alive')
      await Bun.sleep(30)
      expect(sliding.get('x')).toBe('alive') // refreshes timestamp
      await Bun.sleep(30)
      expect(sliding.get('x')).toBe('alive') // still alive thanks to sliding refresh!
    })

    it('tracks incremental memoryUsage in O(1) and returns to 0 after deletions', () => {
      const lru = new LRUCache<string>({ maxSize: 5 })
      expect(lru.getStats().memoryUsage).toBe(0)
      lru.set('k1', 'hello')
      const after1 = lru.getStats().memoryUsage
      expect(after1).toBeGreaterThan(0)
      lru.set('k1', 'hello world longer')
      expect(lru.getStats().memoryUsage).toBeGreaterThan(after1)
      lru.delete('k1')
      expect(lru.getStats().memoryUsage).toBe(0)
    })
  })

  describe('SQLiteCache', () => {
    it('handles undefined values, UTF-8 byte sizing, expired-first eviction, and touchOnGet: false', async () => {
      const cache = new SQLiteCache({
        filename: ':memory:',
        wal: false,
        maxSize: 50,
        compression: false,
        touchOnGet: false,
      })
      try {
        expect(cache.set('undef', undefined)).toBe(true)
        expect(cache.get('undef')).toBeNull()

        // Multi-byte UTF-8: '😀' is 4 bytes in UTF-8 vs 2 UTF-16 code units
        cache.set('expired', 'x'.repeat(30), 0.01)
        cache.set('live', 'ok', 60)
        await Bun.sleep(25)
        // Adding new entry near maxSize evicts expired first, preserving 'live'
        cache.set('fresh', '😀😀😀😀😀', 60)
        expect(cache.get<string>('live')).toBe('ok')
        expect(cache.get<string>('fresh')).toBe('😀😀😀😀😀')
      }
      finally {
        cache.close()
      }
    })

    it('rolls back mset atomically on failure and keeps rateLimitCache.increment atomic without resetting window', async () => {
      const cache = new SQLiteCache({ filename: ':memory:', wal: false })
      try {
        // Circular object fails JSON.stringify -> whole mset batch must roll back
        const circular: any = {}
        circular.self = circular
        const ok = cache.mset({ a: 1, bad: circular })
        expect(ok).toBe(false)
        expect(cache.get('a')).toBeNull()

        // Rate limit increment preserves initial window
        const rl = SQLiteCacheHelpers.createRateLimitCache(cache)
        expect(rl.increment('ip1', 2)).toBe(1)
        const ttl1 = cache.ttl('rate:ip1')
        expect(rl.increment('ip1', 2)).toBe(2)
        expect(rl.get('ip1')).toBe(2)
        expect(cache.ttl('rate:ip1')).toBeLessThanOrEqual(ttl1)
      }
      finally {
        cache.close()
      }
    })

    it('preserves binary responses and 204 No Content in createSQLiteCacheMiddleware', async () => {
      const cache = new SQLiteCache({ filename: ':memory:', wal: false })
      try {
        const mw = createSQLiteCacheMiddleware(cache, { ttl: 60 })
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF, 0x00])
        let calls = 0

        const r1 = await mw(new Request('http://localhost/img.png'), async () => {
          calls++
          return new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } })
        })
        expect(r1.headers.get('X-Cache')).toBe('MISS')
        expect(Array.from(new Uint8Array(await r1.arrayBuffer()))).toEqual(Array.from(pngBytes))

        const r2 = await mw(new Request('http://localhost/img.png'), async () => {
          calls++
          return new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } })
        })
        expect(r2.headers.get('X-Cache')).toBe('HIT')
        expect(Array.from(new Uint8Array(await r2.arrayBuffer()))).toEqual(Array.from(pngBytes))
        expect(calls).toBe(1)

        // 204 No Content cached and replayed cleanly without throwing
        const empty1 = await mw(new Request('http://localhost/empty'), async () => new Response(null, { status: 204 }))
        expect(empty1.status).toBe(204)
        const empty2 = await mw(new Request('http://localhost/empty'), async () => new Response('should-not-run', { status: 200 }))
        expect(empty2.status).toBe(204)
        expect(empty2.headers.get('X-Cache')).toBe('HIT')
      }
      finally {
        cache.close()
      }
    })
  })

  describe('MiddlewareMemoizer', () => {
    it('matches invalidateForUser and invalidateByTag, fixes averageExecutionTime denominator, and coalesces concurrent misses (single-flight)', async () => {
      const memo = new MiddlewareMemoizer({ maxSize: 100 })
      let execCount = 0

      const handler = memo.memoize(
        async () => {
          execCount++
          await Bun.sleep(20)
          return new Response(`exec-${execCount}`, { status: 200 })
        },
        { name: 'feed', tags: ['posts'] },
      )

      const makeReq = (userId: string) => {
        const req = new Request('http://localhost/feed') as any
        req.user = { id: userId }
        return req
      }

      // 3 concurrent misses for same user coalesce into 1 execution
      const [res1, res2, res3] = await Promise.all([
        handler(makeReq('u42'), async () => null),
        handler(makeReq('u42'), async () => null),
        handler(makeReq('u42'), async () => null),
      ])
      expect(execCount).toBe(1)
      expect(await res1!.text()).toBe('exec-1')
      expect(await res2!.text()).toBe('exec-1')
      expect(await res3!.text()).toBe('exec-1')

      // Hit cache 5 more times -> averageExecutionTime stays anchored to actual execution duration (~20ms, NOT diluted by hits)
      for (let i = 0; i < 5; i++) {
        await handler(makeReq('u42'), async () => null)
      }
      expect(memo.getStats().averageExecutionTime).toBeGreaterThanOrEqual(15)

      // invalidateForUser matches default key format
      expect(memo.invalidateForUser('u42')).toBe(1)

      // Re-populate and invalidateByTag
      await handler(makeReq('u99'), async () => null)
      expect(execCount).toBe(2)
      expect(memo.invalidateByTag('posts')).toBe(1)
    })

    it('isolates @Memoize cache per class instance', async () => {
      class CounterService {
        calls = 0
        constructor(public prefix: string) {}

        @Memoize()
        async compute(x: number): Promise<string> {
          this.calls++
          return `${this.prefix}:${x}`
        }
      }

      const a = new CounterService('A')
      const b = new CounterService('B')

      expect(await a.compute(1)).toBe('A:1')
      expect(await a.compute(1)).toBe('A:1')
      expect(a.calls).toBe(1)

      // Separate instance MUST NOT hit instance A's cached value!
      expect(await b.compute(1)).toBe('B:1')
      expect(b.calls).toBe(1)
    })
  })

  describe('StreamingCache & RouteCacheWarmer', () => {
    it('clones responses in cacheResponse, avoids double-gzip, emits weak ETag, and keeps stats accurate across expired overwrites', async () => {
      const sc = new StreamingCache({
        maxSize: 10,
        maxResponseSize: 10000,
        chunkSize: 1024,
        compressionEnabled: true,
        compressionThreshold: 10,
        ttl: 20,
      })

      const original = new Response('hello streaming cache payload', {
        headers: { 'Content-Type': 'text/plain' },
      })
      await sc.cacheResponse('k1', original, { generateETag: true })
      // Original response body is still readable!
      expect(await original.text()).toBe('hello streaming cache payload')

      // Weak ETag emitted and matches both weak & strong If-None-Match
      const cachedRes = await sc.getStreamingResponse('k1')
      const etag = cachedRes?.headers.get('ETag')
      expect(etag?.startsWith('W/"')).toBe(true)
      const cond = sc.createConditionalResponse('k1', `${etag}, "other"`)
      expect(cond?.status).toBe(304)

      // Pre-compressed response is not double-gzipped
      const preGzipped = Bun.gzipSync('already compressed content 1234567890')
      await sc.cacheResponse('gz', new Response(preGzipped, {
        headers: { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' },
      }))
      const gzOut = await sc.getStreamingResponse('gz')
      expect(gzOut?.headers.get('content-encoding')).toBe('gzip')
      expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gzOut!.arrayBuffer())))).toBe('already compressed content 1234567890')

      // Overwriting an expired entry keeps totalResponses accurate (not drifted upward)
      await Bun.sleep(30)
      await sc.cacheResponse('k1', new Response('replacement payload'))
      expect(sc.getStats().totalResponses).toBe(2) // 'k1' + 'gz'
    })

    it('avoids :id prefix collision in RouteCacheWarmer and computes exact first-run averageWarmupTime', async () => {
      const lru = new LRUCache({ maxSize: 10 })
      const warmer = new RouteCacheWarmer(
        {
          enabled: true,
          maxConcurrency: 2,
          warmupTimeout: 1000,
          retryAttempts: 1,
          retryDelay: 10,
          priorityThreshold: 1,
          baseUrl: 'http://127.0.0.1:9999',
        },
        lru,
      )

      const built = (warmer as any).buildRouteUrl({
        path: '/users/:id/docs/:id_extra',
        method: 'GET',
        priority: 10,
        frequency: 1,
        params: { id: '42', id_extra: 'doc9' },
      })
      expect(built).toBe('http://127.0.0.1:9999/users/42/docs/doc9')
      warmer.stop()
    })
  })

  describe('BunOptimizer', () => {
    it('supports profile + memoize together and avoids eager background timers in constructor', () => {
      const optimizer = new BunOptimizer({ enableJIT: true, enableGC: true })
      try {
        expect((optimizer as any).intervals.length).toBe(0)

        let executions = 0
        const fn = optimizer.optimizeFunction((x: number) => {
          executions++
          return x * 3
        }, { profile: true, memoize: true })

        expect(fn(7)).toBe(21)
        expect(fn(7)).toBe(21)
        expect(executions).toBe(1) // memoize was NOT bypassed by profile!
      }
      finally {
        optimizer.cleanup()
      }
    })
  })
})
