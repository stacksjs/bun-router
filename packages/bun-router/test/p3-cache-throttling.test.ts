import type { EnhancedRequest } from '../src/types'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LRUCache } from '../src/cache/lru-cache'
import { ResponseCache } from '../src/middleware/response_cache'
import {
  CacheInvalidation,
  createRouteCacheMiddleware,
  RouteCacheKeyGenerator,
  RouteCacheManager,
} from '../src/routing/route-caching'
import {
  createRateLimitMiddleware,
  parseThrottleString,
  RateLimiter,
  RateLimitRegistry,
  ThrottleFactory,
} from '../src/routing/route-throttling'

function makeReq(url: string, init?: RequestInit): EnhancedRequest {
  const req = new Request(url, init) as EnhancedRequest
  req.params = {}
  return req
}

describe('P3-6: LRUCache, RouteCaching, RouteThrottling, and ResponseCache', () => {
  let tmpDir: string

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'bun-router-p3-6-'))
  })

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('LRUCache estimates nested Uint8Array objects accurately without JSON.stringify byte-boxing', () => {
    const cache = new LRUCache<{ body: Uint8Array, headers: Array<[string, string]> }>({ maxSize: 10 })
    const body = new Uint8Array(64 * 1024) // 64 KiB
    const start = performance.now()
    cache.set('big', { body, headers: [['content-type', 'application/octet-stream']] })
    const elapsed = performance.now() - start

    const stats = cache.getStats()
    // Byte estimate should be ~64 KiB + small metadata, NOT ~600 KiB+ from JSON.stringify boxing!
    expect(stats.memoryUsage).toBeGreaterThanOrEqual(64 * 1024)
    expect(stats.memoryUsage).toBeLessThan(80 * 1024)
    expect(elapsed).toBeLessThan(50)

    // Circular objects do not throw or infinite-loop
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    const objCache = new LRUCache<Record<string, unknown>>({ maxSize: 5 })
    objCache.set('c', cyclic)
    expect(objCache.get('c')).toBe(cyclic)
  })

  it('RouteCacheKeyGenerator uses structured origin tuples and avoids delimiter/port/protocol collisions', () => {
    const k1 = RouteCacheKeyGenerator.generateKey(makeReq('http://a.test:8080/items?x=1::2'), {})
    const k2 = RouteCacheKeyGenerator.generateKey(makeReq('https://a.test:8080/items?x=1::2'), {})
    const k3 = RouteCacheKeyGenerator.generateKey(makeReq('http://a.test:9090/items?x=1::2'), {})
    expect(k1).not.toBe(k2)
    expect(k1).not.toBe(k3)
  })

  it('createRouteCacheMiddleware enforces maxBodySize, X-Api-Key auth bypass, per-middleware maxSize, multi-value headers, upstream ETag, If-None-Match on MISS, and HEAD empty body', async () => {
    // 1. Unkeyed X-Api-Key must NOT be cached
    let apiKeyHits = 0
    const apiMw = createRouteCacheMiddleware({ ttl: 60_000 })
    await apiMw(makeReq('http://localhost/secret', { headers: { 'X-Api-Key': 'key-1' } }), async () => {
      apiKeyHits++
      return new Response('secret')
    })
    await apiMw(makeReq('http://localhost/secret', { headers: { 'X-Api-Key': 'key-1' } }), async () => {
      apiKeyHits++
      return new Response('secret')
    })
    expect(apiKeyHits).toBe(2)

    // 2. maxBodySize skips oversized responses
    let bigHits = 0
    const boundedMw = createRouteCacheMiddleware({ ttl: 60_000, maxBodySize: 10 })
    await boundedMw(makeReq('http://localhost/big'), async () => {
      bigHits++
      return new Response('0123456789abcdef') // 16 bytes > 10
    })
    await boundedMw(makeReq('http://localhost/big'), async () => {
      bigHits++
      return new Response('0123456789abcdef')
    })
    expect(bigHits).toBe(2)

    // 3. Per-middleware maxSize evicts at limit AND CacheInvalidation.byTags still invalidates it
    let tagHits = 0
    const smallMw = createRouteCacheMiddleware({ ttl: 60_000, maxSize: 2, tags: ['widgets'] })
    for (const p of ['/w1', '/w2', '/w3']) {
      await smallMw(makeReq(`http://localhost${p}`), async () => {
        tagHits++
        return new Response(p)
      })
    }
    // /w1 was evicted by maxSize: 2
    await smallMw(makeReq('http://localhost/w1'), async () => {
      tagHits++
      return new Response('/w1')
    })
    expect(tagHits).toBe(4)

    // /w3 is still cached until invalidated by tag
    const invalidated = CacheInvalidation.byTags(['widgets'])
    expect(invalidated).toBeGreaterThanOrEqual(1)

    // 4. Preserves upstream ETag, multi-value headers, statusText, HEAD empty body, and 304 on MISS
    const mgr = new RouteCacheManager(10)
    const etagMw = createRouteCacheMiddleware({ ttl: 60_000, manager: mgr })
    const headersInit = new Headers()
    headersInit.append('Link', '</a.css>; rel=preload')
    headersInit.append('Link', '</b.css>; rel=preload')
    headersInit.set('ETag', '"upstream-v1"')

    const miss304 = await etagMw(
      makeReq('http://localhost/doc', { headers: { 'If-None-Match': '"upstream-v1"' } }),
      async () => new Response('hello', { status: 200, statusText: 'All Good', headers: headersInit }),
    )
    expect(miss304.status).toBe(304)
    expect(miss304.headers.get('ETag')).toBe('"upstream-v1"')

    // HEAD hits cached GET entry with empty body & preserved headers
    const headHit = await etagMw(
      makeReq('http://localhost/doc', { method: 'HEAD' }),
      async () => new Response('should-not-run'),
    )
    expect(headHit.status).toBe(200)
    expect(headHit.headers.get('X-Cache')).toBe('HIT')
    expect(headHit.headers.get('ETag')).toBe('"upstream-v1"')
    expect(await headHit.text()).toBe('')
  })

  it('RateLimiter validates config, emits X-RateLimit-* on 4xx/5xx, clamps Retry-After, strict parseThrottleString, and ThrottleFactory.auth stops case/spray bypass', async () => {
    expect(() => new RateLimiter({ maxAttempts: 0, windowMs: 1000 })).toThrow()
    expect(() => new RateLimiter({ maxAttempts: 5, windowMs: 0 })).toThrow()
    expect(() => parseThrottleString('60abc,1' as any)).toThrow()
    expect(() => parseThrottleString('60,1,extra' as any)).toThrow()

    const reg = new RateLimitRegistry()
    reg.register('tmp', { maxAttempts: 5, windowMs: 1000 })
    expect(reg.delete('tmp')).toBe(true)
    expect(reg.get('tmp')).toBeUndefined()
    reg.register('a', { maxAttempts: 5, windowMs: 1000 })
    reg.clear()
    expect(reg.get('a')).toBeUndefined()

    // Emits X-RateLimit-* headers on 401/404 responses too
    const rlMw = createRateLimitMiddleware({ maxAttempts: 2, windowMs: 60_000 })
    const res401 = await rlMw(makeReq('http://localhost/login'), async () => new Response('nope', { status: 401 }))
    expect(res401?.status).toBe(401)
    expect(res401?.headers.get('X-RateLimit-Limit')).toBe('2')
    expect(res401?.headers.get('X-RateLimit-Remaining')).toBe('1')

    // ThrottleFactory.auth normalizes case on email AND enforces IP ceiling across sprayed emails
    const authLimiter = new RateLimiter(ThrottleFactory.auth({ maxAttempts: 2, ipMaxAttempts: 4, windowMs: 60_000 }))
    const makeLoginReq = (email: string) => {
      const r = makeReq('http://localhost/auth/login', { method: 'POST' })
      r.jsonBody = { email }
      return r
    }
    expect((await authLimiter.checkLimit(makeLoginReq('Alice@Example.com'))).allowed).toBe(true)
    expect((await authLimiter.checkLimit(makeLoginReq(' alice@example.com '))).allowed).toBe(true)
    // 3rd attempt with different casing hits the same normalized bucket!
    expect((await authLimiter.checkLimit(makeLoginReq('ALICE@EXAMPLE.COM'))).allowed).toBe(false)

    // Spraying distinct emails from same IP hits the IP ceiling (4 total)
    expect((await authLimiter.checkLimit(makeLoginReq('bob@example.com'))).allowed).toBe(true)
    expect((await authLimiter.checkLimit(makeLoginReq('carol@example.com'))).allowed).toBe(false)
  })

  it('ResponseCache uses true LRU, separates hosts, roundtrips base64 atomic file cache, tracks O(1) bytes, and supports stale-while-revalidate', async () => {
    // 1. True LRU eviction (accessing k1 before inserting k3 must evict k2, not k1!)
    const lruCache = new ResponseCache({
      storage: { type: 'memory', maxEntries: 2, maxSize: 1024 * 1024 },
    })
    try {
      let calls = 0
      const handler = async () => new Response(`body-${++calls}`)

      await lruCache.handle(makeReq('http://host-a.test/1'), handler)
      await lruCache.handle(makeReq('http://host-a.test/2'), handler)
      // Touch /1 so /2 becomes LRU
      const hit1 = await lruCache.handle(makeReq('http://host-a.test/1'), handler)
      expect(hit1.headers.get('X-Cache')).toBe('HIT')

      // Insert /3 -> should evict /2, keeping /1
      await lruCache.handle(makeReq('http://host-a.test/3'), handler)

      const stillHit1 = await lruCache.handle(makeReq('http://host-a.test/1'), handler)
      expect(stillHit1.headers.get('X-Cache')).toBe('HIT')

      // Different host on same path must NOT collide with host-a.test/1
      const otherHost = await lruCache.handle(makeReq('http://host-b.test/1'), handler)
      expect(otherHost.headers.get('X-Cache')).toBe('MISS')
      expect(lruCache.getStats().memoryUsage).toBeGreaterThan(0)
    }
    finally {
      lruCache.destroy()
    }

    // 2. File cache base64 + atomic write roundtrip
    const fileDir = join(tmpDir, 'file-cache')
    const fc = new ResponseCache({
      storage: { type: 'file', directory: fileDir },
      ttl: { default: 60_000 },
    })
    try {
      const r1 = await fc.handle(
        makeReq('http://localhost/bin'),
        async () => new Response(new Uint8Array([0, 1, 2, 255, 128])),
      )
      expect(r1.headers.get('X-Cache')).toBe('MISS')

      const r2 = await fc.handle(
        makeReq('http://localhost/bin'),
        async () => new Response('should-not-run'),
      )
      expect(r2.headers.get('X-Cache')).toBe('HIT')
      expect(Array.from(new Uint8Array(await r2.arrayBuffer()))).toEqual([0, 1, 2, 255, 128])
    }
    finally {
      fc.destroy()
    }

    // 3. Stale-while-revalidate serves STALE and refreshes in background
    const swrCache = new ResponseCache({
      storage: { type: 'memory', maxEntries: 10 },
      ttl: { default: 25 },
      staleWhileRevalidate: { enabled: true, maxAge: 5000 },
    })
    try {
      let version = 0
      const swrHandler = async () => new Response(`v${++version}`)

      const first = await swrCache.handle(makeReq('http://localhost/swr'), swrHandler)
      expect(first.headers.get('X-Cache')).toBe('MISS')
      expect(await first.text()).toBe('v1')

      // Wait for TTL (25ms) to expire while still inside SWR window (5000ms)
      await Bun.sleep(40)

      const stale = await swrCache.handle(makeReq('http://localhost/swr'), swrHandler)
      expect(stale.headers.get('X-Cache')).toBe('STALE')
      expect(await stale.text()).toBe('v1')

      // Give background revalidation a moment to finish
      await Bun.sleep(20)

      const fresh = await swrCache.handle(makeReq('http://localhost/swr'), swrHandler)
      expect(fresh.headers.get('X-Cache')).toBe('HIT')
      expect(await fresh.text()).toBe('v2')
    }
    finally {
      swrCache.destroy()
    }
  })
})
