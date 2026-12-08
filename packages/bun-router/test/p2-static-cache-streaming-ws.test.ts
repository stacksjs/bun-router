import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StaticFileServer } from '../src/file-serving/static-files'
import { ResponseCache } from '../src/middleware/response_cache'
import { createRouteCacheMiddleware, RouteCacheManager } from '../src/routing/route-caching'
import { createSSEMiddleware, SSEConnectionManager, SSEHandler, SSEUtils } from '../src/streaming/sse-handler'
import { FileStreamHandler, StreamHandler } from '../src/streaming/stream-handler'
import { WebSocketCluster } from '../src/websocket/clustering'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Pass 2.3: Static files, HTTP caches, streaming/SSE, and WebSocket hardening', () => {
  it('StaticFileServer serves directory index.html, honors gzip;q=0, RFC 9110 304 headers & If-None-Match precedence, and Range + If-Range', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-static-p2-'))
    tempDirs.push(dir)
    const sub = join(dir, 'docs')
    mkdirSync(sub)
    const html = `<html><body>${'hello world '.repeat(200)}</body></html>`
    writeFileSync(join(sub, 'index.html'), html)

    const server = new StaticFileServer({ root: dir, compression: true, compressionThreshold: 64 })

    // Directory path resolves index.html (previously broken because Bun.file(dir).exists() === false!)
    const dirRes = await server.serve(new Request('http://localhost/docs', {
      headers: { 'Accept-Encoding': 'gzip' },
    }))
    expect(dirRes).not.toBeNull()
    expect(dirRes!.status).toBe(200)
    expect(dirRes!.headers.get('Content-Encoding')).toBe('gzip')
    expect(dirRes!.headers.get('Vary')).toBe('Accept-Encoding')

    // gzip;q=0 must NOT receive gzipped body
    const noGzip = await server.serve(new Request('http://localhost/docs', {
      headers: { 'Accept-Encoding': 'gzip;q=0, identity' },
    }))
    expect(noGzip!.status).toBe(200)
    expect(noGzip!.headers.get('Content-Encoding')).toBeNull()
    expect(await noGzip!.text()).toBe(html)

    // 304 Not Modified retains Cache-Control, Vary, ETag, Last-Modified
    const etag = noGzip!.headers.get('ETag')!
    const res304 = await server.serve(new Request('http://localhost/docs', {
      headers: { 'If-None-Match': `W/${etag}` },
    }))
    expect(res304!.status).toBe(304)
    expect(res304!.headers.get('Cache-Control')).toContain('max-age=')
    expect(res304!.headers.get('Vary')).toBe('Accept-Encoding')

    // RFC 9110 §13.1.3: When If-None-Match fails to match, If-Modified-Since MUST be ignored (return 200, not 304)
    const mismatchRes = await server.serve(new Request('http://localhost/docs', {
      headers: {
        'If-None-Match': '"non-matching-etag"',
        'If-Modified-Since': 'Wed, 01 Jan 2099 00:00:00 GMT',
      },
    }))
    expect(mismatchRes!.status).toBe(200)

    // Range on cached file returns 206; mismatched If-Range returns full 200
    const rangeRes = await server.serve(new Request('http://localhost/docs', {
      headers: { Range: 'bytes=0-5' },
    }))
    expect(rangeRes!.status).toBe(206)
    expect(await rangeRes!.text()).toBe('<html>')

    const badIfRange = await server.serve(new Request('http://localhost/docs', {
      headers: { 'Range': 'bytes=0-5', 'If-Range': '"stale-etag"' },
    }))
    expect(badIfRange!.status).toBe(200)
    expect((await badIfRange!.text()).length).toBe(html.length)
  })

  it('ResponseCache refuses Authorization caching without public, honors request no-cache, response Vary/max-age, and skips invalidation on 4xx', async () => {
    const cache = new ResponseCache({ storage: { type: 'memory' }, ttl: { default: 60_000 } })
    try {
      let calls = 0
      const handler = async () => {
        calls++
        return new Response(`resp-${calls}`, {
          headers: { 'Cache-Control': 'max-age=60', 'Vary': 'Accept-Language' },
        })
      }

      // Authorization header without Cache-Control: public MUST NOT be cached
      const authReq = () => new Request('http://localhost/secret', { headers: { Authorization: 'Bearer tok' } }) as any
      await cache.handle(authReq(), handler)
      await cache.handle(authReq(), handler)
      expect(calls).toBe(2)

      // Public request cached, but response Vary: Accept-Language separates en vs fr
      calls = 0
      const en1 = await cache.handle(new Request('http://localhost/pub', { headers: { 'Accept-Language': 'en' } }) as any, handler)
      expect(en1.headers.get('X-Cache')).toBe('MISS')
      const en2 = await cache.handle(new Request('http://localhost/pub', { headers: { 'Accept-Language': 'en' } }) as any, handler)
      expect(en2.headers.get('X-Cache')).toBe('HIT')
      const fr = await cache.handle(new Request('http://localhost/pub', { headers: { 'Accept-Language': 'fr' } }) as any, handler)
      expect(fr.headers.get('X-Cache')).toBe('MISS')

      // Request Cache-Control: no-cache bypasses cached entry
      const nocache = await cache.handle(
        new Request('http://localhost/pub', { headers: { 'Accept-Language': 'fr', 'Cache-Control': 'no-cache' } }) as any,
        handler,
      )
      expect(nocache.headers.get('X-Cache')).toBe('MISS')

      // Failed POST (403) must NOT invalidate cache
      await cache.handle(
        new Request('http://localhost/pub', { method: 'POST' }) as any,
        async () => new Response('Forbidden', { status: 403 }),
      )
      const stillCached = await cache.handle(new Request('http://localhost/pub', { headers: { 'Accept-Language': 'fr' } }) as any, handler)
      expect(stillCached.headers.get('X-Cache')).toBe('HIT')

      // 304 retains Cache-Control & Vary
      const etag = stillCached.headers.get('ETag')!
      const res304 = await cache.handle(
        new Request('http://localhost/pub', { headers: { 'Accept-Language': 'fr', 'If-None-Match': etag } }) as any,
        handler,
      )
      expect(res304.status).toBe(304)
      expect(res304.headers.get('Cache-Control')).toBe('max-age=60')
      expect(res304.headers.get('Vary')).toBe('Accept-Language')
    }
    finally {
      cache.destroy()
    }
  })

  it('RouteCacheManager cleans stale tags on overwrite and route cache middleware skips unkeyed Authorization', async () => {
    const mgr = new RouteCacheManager(100)
    await mgr.set('k1', {
      response: new Response('a'),
      headers: {},
      status: 200,
      body: 'a',
      timestamp: Date.now(),
      tags: ['old-tag'],
    })
    await mgr.set('k1', {
      response: new Response('b'),
      headers: {},
      status: 200,
      body: 'b',
      timestamp: Date.now(),
      tags: ['new-tag'],
    })
    // Invalidating old-tag must NOT delete k1 anymore
    expect(mgr.invalidateByTags(['old-tag'])).toBe(0)
    expect(await mgr.get('k1')).not.toBeNull()

    // Unkeyed Authorization request must NOT be cached
    let hits = 0
    const mw = createRouteCacheMiddleware({ ttl: 60_000 })
    const makeAuthReq = () => new Request('http://localhost/me', { headers: { Authorization: 'Bearer abc' } }) as any
    await mw(makeAuthReq(), async () => {
      hits++
      return new Response('me')
    })
    await mw(makeAuthReq(), async () => {
      hits++
      return new Response('me')
    })
    expect(hits).toBe(2)
  })

  it('FileStreamHandler ignores non-bytes Range and supports HEAD; StreamHandler.buffered tolerates cancel during flush; SSE handles double-close, sync throw, and wildcard Accept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-stream-p2-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'sample.txt')
    writeFileSync(filePath, '0123456789')

    // Non-bytes Range unit returns 200 full representation per RFC 9110 §14.2
    const nonBytesRes = await FileStreamHandler.streamFile(
      filePath,
      new Request('http://localhost/f', { headers: { Range: 'items=0-5' } }) as any,
    )
    expect(nonBytesRes.status).toBe(200)
    expect(await nonBytesRes.text()).toBe('0123456789')

    // HEAD returns empty body with Content-Length
    const headRes = await FileStreamHandler.streamFile(
      filePath,
      new Request('http://localhost/f', { method: 'HEAD' }) as any,
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('Content-Length')).toBe('10')
    expect(await headRes.text()).toBe('')

    // Buffered stream cancel does not throw unhandled interval errors
    async function* slowGen() {
      yield { n: 1 }
      await Bun.sleep(50)
      yield { n: 2 }
    }
    const bufferedRes = StreamHandler.buffered(slowGen(), { flushInterval: 5, bufferSize: 1000 }).toResponse()
    await bufferedRes.body!.cancel()

    // SSE double-close is idempotent
    const sse = new SSEHandler({ enableHeartbeat: false })
    sse.createStream()
    sse.close()
    expect(() => sse.close()).not.toThrow()

    // SSE middleware allows missing Accept and */*
    const sseMw = createSSEMiddleware({ enableHeartbeat: false })
    const noAccept = await sseMw(new Request('http://localhost/events') as any, async () => new Response('ok'))
    expect(noAccept.status).toBe(200)
    const starAccept = await sseMw(new Request('http://localhost/events', { headers: { Accept: '*/*' } }) as any, async () => new Response('ok'))
    expect(starAccept.status).toBe(200)
    const jsonOnly = await sseMw(new Request('http://localhost/events', { headers: { Accept: 'application/json' } }) as any, async () => new Response('ok'))
    expect(jsonOnly.status).toBe(406)

    // SSEUtils.createHandler cleans up timers on sync throw
    const badHandler = SSEUtils.createHandler(() => {
      throw new Error('sync boom')
    })
    await expect(badHandler(new Request('http://localhost/events') as any)).rejects.toThrow('sync boom')

    // SSEConnectionManager enforces default maxConnections
    const cm = new SSEConnectionManager()
    const c1 = cm.createConnection('c1', { maxConnections: 1, enableHeartbeat: false })
    expect(() => cm.createConnection('c2', { maxConnections: 1, enableHeartbeat: false })).toThrow(/Maximum connections/)
    c1.close()
  })

  it('WebSocketCluster enforces allowedOrigins, broadcasts to remote workers when local room is empty, and avoids totalRooms underflow', async () => {
    const cluster = new WebSocketCluster({
      workers: 1,
      allowedOrigins: ['https://trusted.example'],
    })
    const server = cluster.createServer({ port: 0 })
    try {
      const port = server.port
      // Disallowed origin gets 403
      const denied = await fetch(`http://localhost:${port}/ws`, {
        headers: { Origin: 'https://evil.example' },
      })
      expect(denied.status).toBe(403)

      // Cross-worker broadcast still calls broadcastToWorkers even when room is absent locally
      const posted: any[] = []
      ;(cluster as any).workers.set('worker_1', {
        postMessage: (m: any) => posted.push(m),
        terminate: () => {},
      })
      cluster.broadcastToRoom('remote-only-room', 'hello-remote')
      expect(posted.some(m => m.type === 'broadcast' && m.roomId === 'remote-only-room')).toBe(true)

      // totalRooms never underflows below 0
      ;(cluster as any).stats.totalRooms = 0
      ;(cluster as any).rooms.set('r1', { id: 'r1', connections: new Set(['c1']), metadata: {}, created: Date.now() })
      ;(cluster as any).connections.set('c1', { id: 'c1', workerId: 'w', socket: { close: () => {} } as any, rooms: new Set(['r1']), metadata: {}, lastHeartbeat: Date.now(), connected: true })
      cluster.leaveRoom('c1', 'r1')
      expect(cluster.getStats().totalRooms).toBe(0)
    }
    finally {
      server.stop(true)
      cluster.shutdown()
    }
  })
})
