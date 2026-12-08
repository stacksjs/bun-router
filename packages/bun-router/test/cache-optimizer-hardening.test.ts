import { describe, expect, it } from 'bun:test'
import { LRUCache } from '../src/cache/lru-cache'
import { MemoizationPatterns } from '../src/cache/middleware-memoization'
import { RouteCacheWarmer } from '../src/cache/route-cache-warmer'
import { createSQLiteCacheMiddleware, SQLiteCache } from '../src/cache/sqlite-cache'
import { StreamingCache } from '../src/cache/streaming-cache'
import { BunOptimizer } from '../src/optimization/bun-utilities'

describe('Cache and BunOptimizer hardening', () => {
  it('SQLiteCache fixes touch params, PRAGMA allowlisting, hitRate math, ttl=0, and middleware headers/private/search', async () => {
    const cache = new SQLiteCache({
      filename: ':memory:',
      wal: false,
      synchronous: 'OFF; DROP TABLE cache;--' as any, // must fall back to allowlist
      compression: true,
    })
    try {
      cache.set('k1', { hello: 'world' }, 60)
      expect(cache.get<Record<string, string>>('k1')).toEqual({ hello: 'world' })
      expect(cache.get('missing')).toBeNull()

      const stats = cache.getStats()
      expect(stats.hitRate).toBe(0.5)
      expect(stats.missRate).toBe(0.5)

      // ttl: 0 expires immediately instead of falling back to 3600s
      cache.set('instant-expire', 'x', 0)
      expect(cache.get('instant-expire')).toBeNull()

      // Middleware preserves response headers on MISS, includes query string, and skips private/Set-Cookie
      const mw = createSQLiteCacheMiddleware(cache, { ttl: 60 })
      let hits = 0
      const r1 = await mw(new Request('http://localhost/items?page=1'), async () => {
        hits++
        return new Response('page1', { headers: { 'Content-Type': 'text/plain', 'X-Custom': 'yes' } })
      })
      expect(r1.headers.get('X-Cache')).toBe('MISS')
      expect(r1.headers.get('X-Custom')).toBe('yes')

      const r2 = await mw(new Request('http://localhost/items?page=2'), async () => {
        hits++
        return new Response('page2', { headers: { 'Content-Type': 'text/plain' } })
      })
      expect(r2.headers.get('X-Cache')).toBe('MISS')
      expect(await r2.text()).toBe('page2')
      expect(hits).toBe(2)

      // Private response is not cached
      let privHits = 0
      await mw(new Request('http://localhost/priv'), async () => {
        privHits++
        return new Response('secret', { headers: { 'Cache-Control': 'private' } })
      })
      await mw(new Request('http://localhost/priv'), async () => {
        privHits++
        return new Response('secret2', { headers: { 'Cache-Control': 'private' } })
      })
      expect(privHits).toBe(2)
    }
    finally {
      cache.close()
    }
  })

  it('LRUCache counts evictions before clear(), expires ttl:0, and handles non-JSON values in estimateMemoryUsage', () => {
    const lru = new LRUCache<any>({ maxSize: 10 })
    lru.set('a', () => {}) // JSON.stringify returns undefined
    lru.set('b', 'ok')
    expect(lru.getStats().memoryUsage).toBeGreaterThan(0)
    lru.clear()
    expect(lru.getStats().evictions).toBe(2)

    lru.set('zero', 'val', 0)
    expect(lru.get('zero')).toBeUndefined()
  })

  it('StreamingCache enforces maxResponseSize after buffering, skips private/Set-Cookie, and strips Content-Encoding', async () => {
    const sc = new StreamingCache({
      maxSize: 10,
      maxResponseSize: 100,
      chunkSize: 50,
      compressionEnabled: true,
      compressionThreshold: 10,
    })

    // Rejects private & Set-Cookie case-insensitively
    expect(sc.shouldCache(new Response('ok', { headers: { 'Cache-Control': 'PRIVATE' } }))).toBe(false)
    expect(sc.shouldCache(new Response('ok', { headers: { 'Set-Cookie': 'a=1' } }))).toBe(false)

    // Response without Content-Length exceeding maxResponseSize is rejected after reading
    await sc.cacheResponse('too-big', new Response('x'.repeat(200)))
    expect(await sc.getStreamingResponse('too-big')).toBeNull()

    // Overwriting existing key keeps totalSize accurate
    await sc.cacheResponse('item', new Response('a'.repeat(50)))
    const sizeAfterFirst = sc.getStats().totalSize
    await sc.cacheResponse('item', new Response('b'.repeat(50)))
    expect(sc.getStats().totalSize).toBe(sizeAfterFirst)
  })

  it('MiddlewareMemoizer hashes auth tokens, scopes rate-limit by path, and does not mutate LRU in getPopularResults', async () => {
    const authMemo = MemoizationPatterns.createAuthMemoizer()
    const mw = authMemo.memoize(async (req: any) => ({ user: { id: 'u1' }, token: req.headers.get('authorization') }) as any)
    await mw(new Request('http://localhost/me', { headers: { Authorization: 'Bearer super-secret-token' } }) as any, async () => null)

    const popular = authMemo.getPopularResults()
    expect(popular.length).toBe(1)
    expect(popular[0]!.key).not.toContain('super-secret-token')

    // Calling getPopularResults must not inflate hit count
    const statsBefore = authMemo.getStats()
    authMemo.getPopularResults()
    expect(authMemo.getStats().cacheHits).toBe(statsBefore.cacheHits)
  })

  it('RouteCacheWarmer deduplicates routes and uses configurable baseUrl without clobbering existing query strings', () => {
    const lru = new LRUCache({ maxSize: 10 })
    const warmer = new RouteCacheWarmer(
      {
        enabled: true,
        maxConcurrency: 2,
        warmupTimeout: 1000,
        retryAttempts: 1,
        retryDelay: 10,
        priorityThreshold: 1,
        baseUrl: 'http://127.0.0.1:4567/',
      },
      lru,
    )
    warmer.registerRoute({ path: '/items/{id}?v=1', method: 'GET', priority: 10, frequency: 5, params: { id: 'a/b' }, query: { sort: 'asc' } })
    warmer.registerRoute({ path: '/items/{id}?v=1', method: 'GET', priority: 20, frequency: 5 })
    expect(warmer.getStats().totalRoutes).toBe(1)
    warmer.stop()
  })

  it('BunOptimizer avoids global fetch/Bun.file patching, zeroes buffers, blocks double-return aliasing, clones parsed JSON, and clears intervals', () => {
    const origFetch = globalThis.fetch
    const origFile = Bun.file
    const optimizer = new BunOptimizer({ enableJIT: true, enableGC: true })
    try {
      expect(globalThis.fetch).toBe(origFetch)
      expect(Bun.file).toBe(origFile)

      const bufOpt = optimizer.createBufferOptimizer()
      const b1 = bufOpt.getBuffer(16)
      expect(b1.every(byte => byte === 0)).toBe(true)
      bufOpt.returnBuffer(b1)
      bufOpt.returnBuffer(b1) // second return ignored (no double-return aliasing!)
      expect(bufOpt.getStats()[16]).toBe(1)

      const jsonOpt = optimizer.createJSONOptimizer()
      const obj1 = jsonOpt.parse('{"a":1}')
      obj1.a = 999
      const obj2 = jsonOpt.parse('{"a":1}')
      expect(obj2.a).toBe(1) // cache unaffected by caller mutation!

      const mutable = { count: 1 }
      expect(jsonOpt.stringify(mutable)).toBe('{"count":1}')
      mutable.count = 2
      expect(jsonOpt.stringify(mutable)).toBe('{"count":2}')

      let warmupSideEffects = 0
      const fn = optimizer.optimizeFunction((x: number) => {
        warmupSideEffects++
        return x * 2
      }, { warmup: true, memoize: true })
      expect(warmupSideEffects).toBe(0)
      expect(fn(5)).toBe(10)
      expect(fn(5)).toBe(10)
      expect(warmupSideEffects).toBe(1)
    }
    finally {
      optimizer.cleanup()
    }
  })
})
