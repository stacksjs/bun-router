import { describe, expect, test } from 'bun:test'
import { applyResponseCompression, negotiateEncoding } from '../src/response/compression'
import { BuiltInResponseMacros, ResponseHelpers, ResponseWithMacros } from '../src/response/macros'
import { methodNotAllowedResponse } from '../src/response/method-not-allowed'
import { response, responseBuilder, serializeCookie } from '../src/response/response-factory'

describe('P3-1: compression RFC 1950 deflate, HEAD, Vary, Content-Digest & x-gzip', () => {
  test('sync unknown-length deflate emits RFC 1950 zlib-wrapped bytes decodable by DecompressionStream', async () => {
    const payload = 'Hello compressed world! '.repeat(120)
    // Unknown-length Response (no Content-Length) hits peekBody -> ended -> sync deflate path
    const res = new Response(payload, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    const req = new Request('http://localhost/data', { headers: { 'Accept-Encoding': 'deflate' } })

    const compressed = await applyResponseCompression(res, req, { threshold: 100 })
    expect(compressed.headers.get('content-encoding')).toBe('deflate')

    const bytes = new Uint8Array(await compressed.clone().arrayBuffer())
    // RFC 1950 zlib header: CMF lower nibble is 8 (deflate) and (CMF*256 + FLG) % 31 === 0
    expect(bytes[0]! & 0x0F).toBe(8)
    expect(((bytes[0]! << 8) + bytes[1]!) % 31).toBe(0)

    const decoded = await new Response(compressed.body!.pipeThrough(new DecompressionStream('deflate'))).text()
    expect(decoded).toBe(payload)
  })

  test('HEAD requests do not compress body streams and keep Content-Length', async () => {
    const body = 'x'.repeat(2048)
    const res = new Response(body, {
      headers: { 'Content-Type': 'text/html', 'Content-Length': String(body.length) },
    })
    const req = new Request('http://localhost/page', {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'gzip' },
    })

    const out = await applyResponseCompression(res, req)
    expect(out.headers.get('content-encoding')).toBeNull()
    expect(out.headers.get('content-length')).toBe(String(body.length))
    expect(out.headers.get('vary')).toBe('Accept-Encoding')
  })

  test('does not pollute Vary: Accept-Encoding on uncompressible assets (PNG, SSE, redirects)', async () => {
    const png = new Response(new Uint8Array(2048), { headers: { 'Content-Type': 'image/png' } })
    const sse = new Response('data: hi\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    const redirect = Response.redirect('https://example.com/next', 302)
    const req = new Request('http://localhost/asset', { headers: { 'Accept-Encoding': 'gzip' } })

    const outPng = await applyResponseCompression(png, req)
    const outSse = await applyResponseCompression(sse, req)
    const outRedirect = await applyResponseCompression(redirect, req)

    expect(outPng.headers.get('vary')).toBeNull()
    expect(outSse.headers.get('vary')).toBeNull()
    expect(outRedirect.headers.get('vary')).toBeNull()
  })

  test('deletes Content-Digest and Content-MD5 when compressing', async () => {
    const payload = 'digest test payload '.repeat(100)
    const res = new Response(payload, {
      headers: {
        'Content-Type': 'application/json',
        'Content-Digest': 'sha-256=:abc:',
        'Content-MD5': 'deadbeef',
        'Accept-Ranges': 'bytes',
      },
    })
    const req = new Request('http://localhost/api', { headers: { 'Accept-Encoding': 'gzip' } })
    const out = await applyResponseCompression(res, req)

    expect(out.headers.get('content-encoding')).toBe('gzip')
    expect(out.headers.get('content-digest')).toBeNull()
    expect(out.headers.get('content-md5')).toBeNull()
    expect(out.headers.get('accept-ranges')).toBeNull()
  })

  test('negotiateEncoding keeps highest quality across gzip and x-gzip', () => {
    expect(negotiateEncoding('gzip;q=0.8, deflate;q=0.5, x-gzip;q=0.2')).toBe('gzip')
    expect(negotiateEncoding('x-gzip;q=0.2, deflate;q=0.5, gzip;q=0.9')).toBe('gzip')
  })

  test('threshold <= 0 streams compression without needless peekBody wrapper', async () => {
    const res = new Response('hello', { headers: { 'Content-Type': 'text/plain' } })
    const req = new Request('http://localhost/s', { headers: { 'Accept-Encoding': 'gzip' } })
    const out = await applyResponseCompression(res, req, { threshold: 0 })
    expect(out.headers.get('content-encoding')).toBe('gzip')
    const decoded = await new Response(out.body!.pipeThrough(new DecompressionStream('gzip'))).text()
    expect(decoded).toBe('hello')
  })
})

describe('P3-1: response-factory, macros & 405 security and correctness', () => {
  test('response.back() blocks scheme-relative Referer open redirects', () => {
    const req1 = new Request('https://app.example.com/login', {
      headers: { referer: 'https://app.example.com//evil.com/phish' },
    })
    const req2 = new Request('https://app.example.com/login', {
      headers: { referer: 'https://app.example.com/\\evil.com/phish' },
    })
    const reqOk = new Request('https://app.example.com/login', {
      headers: { referer: 'https://app.example.com/dashboard?tab=1#top' },
    })

    expect(response.back(req1, '/home').headers.get('location')).toBe('/home')
    expect(response.back(req2, '/home').headers.get('location')).toBe('/home')
    expect(response.back(reqOk, '/home').headers.get('location')).toBe('/dashboard?tab=1#top')
  })

  test('response.created() sanitizes Location against CRLF injection', () => {
    expect(() => response.created({ id: 1 }, '/items/1\r\nX-Injected: 1')).toThrow()
    const ok = response.created({ id: 1 }, '/items/1')
    expect(ok.status).toBe(201)
    expect(ok.headers.get('location')).toBe('/items/1')
  })

  test('mixed-case caller headers do not emit duplicate comma-joined Content-Type or Allow', () => {
    const r1 = response.json({ a: 1 }, { headers: { 'content-type': 'application/problem+json' } })
    expect(r1.headers.get('content-type')).toBe('application/problem+json')

    const r2 = responseBuilder().header('Content-Type', 'text/plain').header('content-type', 'text/csv').text('a,b')
    expect(r2.headers.get('content-type')).toBe('text/csv')

    const r3 = methodNotAllowedResponse('/x', 'DELETE', ['GET', 'POST'], { 'content-type': 'application/problem+json', 'allow': 'FAKE' })
    expect(r3.headers.get('content-type')).toBe('application/problem+json')
    expect(r3.headers.get('allow')).toBe('GET, POST')

    const r4 = methodNotAllowedResponse('/x', 'HEAD', ['GET'], {})
    expect(r4.headers.get('content-type')).toBe('application/json')
    expect(r4.body).toBeNull()
  })

  test('204/205/304 statuses produce null body without throwing in response.json and Response macros', () => {
    expect(response.json({ ignored: true }, 204).body).toBeNull()
    expect(response.text('ignored', 304).body).toBeNull()
    expect(BuiltInResponseMacros.json({ a: 1 }, 204).body).toBeNull()
    expect(BuiltInResponseMacros.text('ignored', 205).body).toBeNull()
  })

  test('pagination clamps from/to to 0 on out-of-range pages and preserves hash/existing query params', async () => {
    const res = response.paginate([], { page: 5, perPage: 10, total: 15, path: '/items?sort=asc&page=1#list' })
    const body = await res.json() as any
    expect(body.meta.from).toBe(0)
    expect(body.meta.to).toBe(0)
    expect(body.meta.first_page_url).toBe('/items?sort=asc&page=1#list')
    expect(body.meta.last_page_url).toBe('/items?sort=asc&page=2#list')

    const mRes = BuiltInResponseMacros.paginated([], { current_page: 5, per_page: 10, total: 15, path: '/items?page=1#top' })
    const mBody = await mRes.json() as any
    expect(mBody.meta.from).toBe(0)
    expect(mBody.meta.to).toBe(0)
    expect(mBody.meta.first_page_url).toBe('/items?page=1#top')
  })

  test('tooManyRequests includes success: false and validates Retry-After including 0', async () => {
    const r0 = response.tooManyRequests('Slow down', 0)
    expect(r0.headers.get('retry-after')).toBe('0')
    expect(await r0.json()).toEqual({ success: false, message: 'Slow down' })

    const rNeg = response.tooManyRequests('Slow down', -5)
    expect(rNeg.headers.get('retry-after')).toBeNull()
  })

  test('serializeCookie supports Priority, Partitioned (+ Secure), full CTL stripping, and withoutCookie attributes', () => {
    const header = serializeCookie('sid', 'abc', {
      path: '/app\x01\x7f;evil=1',
      priority: 'high',
      partitioned: true,
    })
    expect(header).toContain('; Secure')
    expect(header).toContain('; Priority=High')
    expect(header).toContain('; Partitioned')
    expect(header).toContain('; Path=/appevil=1')

    const delRes = responseBuilder()
      .withoutCookie('__Host-sid', { path: '/', secure: true, partitioned: true })
      .noContent()
    const setCookie = delRes.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('Secure')
    expect(setCookie).toContain('Partitioned')
    expect(setCookie).toContain('Max-Age=0')
  })

  test('SSE omits forbidden HTTP/2 Connection header; download sets Content-Length; macro restore works', () => {
    const sseRes = BuiltInResponseMacros.sse('hello')
    expect(sseRes.headers.get('connection')).toBeNull()

    const dlRes = BuiltInResponseMacros.download('hello', 'hi.txt')
    expect(dlRes.headers.get('content-length')).toBe('5')

    const cacheRes = BuiltInResponseMacros.cache({ ok: true }, Number.NaN)
    expect(cacheRes.headers.get('cache-control')).toBe('public, max-age=0')

    const withSt = ResponseHelpers.withStatus(new Response('ok', { status: 200, statusText: 'OK' }), 404)
    expect(withSt.status).toBe(404)
    expect(withSt.statusText).not.toBe('OK')

    expect(() => ResponseWithMacros.macro('__proto__', () => new Response('x'))).toThrow()
    ResponseWithMacros.macro('customPingTest', () => new Response('pong'))
    expect(typeof (Response as any).customPingTest).toBe('function')
    ResponseWithMacros.removeMacro('customPingTest')
    expect((Response as any).customPingTest).toBeUndefined()
  })
})
