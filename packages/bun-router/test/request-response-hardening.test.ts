import { describe, expect, it } from 'bun:test'
import { parseBearerToken } from '../src/request/bearer'
import { clientAddress, clientAddressChain, normalizeAddress, registerPeerSource, unregisterPeerSource } from '../src/request/client-address'
import { getCurrentRequest, runWithRequest } from '../src/request/context'
import { createInMemoryCookieAccessor } from '../src/request/cookie-accessor'
import { CollectionImpl, enhanceRequestWithMethods } from '../src/request/enhanced-request'
import { BuiltInRequestMacros, getParsedQuery, RequestHelpers } from '../src/request/macros'
import { applyResponseCompression, isCompressible, negotiateEncoding } from '../src/response/compression'
import { BuiltInResponseMacros } from '../src/response/macros'
import { response, responseBuilder } from '../src/response/response-factory'
import { Router } from '../src/router'

describe('Request/Response, context, clientAddress, compression, and factory hardening', () => {
  it('isolates concurrent async requests inside runWithRequest from the very first request', async () => {
    const reqA = new Request('http://localhost/a') as any
    const reqB = new Request('http://localhost/b') as any

    const [seenA, seenB] = await Promise.all([
      runWithRequest(reqA, async () => {
        await Bun.sleep(15)
        return getCurrentRequest()?.url
      }),
      runWithRequest(reqB, async () => {
        await Bun.sleep(5)
        return getCurrentRequest()?.url
      }),
    ])

    expect(seenA).toBe('http://localhost/a')
    expect(seenB).toBe('http://localhost/b')
    expect(getCurrentRequest()).toBeUndefined()
  })

  it('clientAddress supports direct-to-Cloudflare, hex IPv4-mapped IPv6, zone IDs, hop validation, and multiple servers', () => {
    expect(normalizeAddress('::ffff:7f00:1')).toBe('127.0.0.1')
    expect(normalizeAddress('fe80::1%en0')).toBe('fe80::1')

    const cfServer = {
      requestIP: (r: Request) => (r.headers.get('x-test-srv') === 'cf' ? { address: '173.245.48.10' } : null),
    }
    const localServer = {
      requestIP: (r: Request) => (r.headers.get('x-test-srv') === 'local' ? { address: '127.0.0.1' } : null),
    }

    registerPeerSource(cfServer)
    registerPeerSource(localServer)
    try {
      const cfReq = new Request('http://example.com/', {
        headers: {
          'x-test-srv': 'cf',
          'cf-connecting-ip': '203.0.113.55',
        },
      })
      // Direct-to-Cloudflare peer (not in private ranges) still resolves CF-Connecting-IP
      expect(clientAddress(cfReq)).toBe('203.0.113.55')
      expect(clientAddressChain(cfReq)).toEqual(['203.0.113.55', '173.245.48.10'])

      // Non-IP garbage in X-Forwarded-For is ignored
      const localReq = new Request('http://example.com/', {
        headers: {
          'x-test-srv': 'local',
          'x-forwarded-for': 'not-an-ip, 198.51.100.42, garbage',
        },
      })
      expect(clientAddress(localReq)).toBe('198.51.100.42')
    }
    finally {
      unregisterPeerSource(cfServer)
      unregisterPeerSource(localServer)
    }
  })

  it('tightens parseBearerToken to printable ASCII only', () => {
    expect(parseBearerToken('Bearer abc.123-XYZ_~')).toBe('abc.123-XYZ_~')
    expect(parseBearerToken('Bearer café')).toBeNull()
    expect(parseBearerToken('Bearer a b')).toBeNull()
  })

  it('keeps cookie-accessor direct properties in sync on set/delete and blocks prototype keys', () => {
    const cookies = createInMemoryCookieAccessor({ theme: 'dark' })
    expect(cookies.theme).toBe('dark')
    cookies.set('lang', 'en')
    expect(cookies.lang).toBe('en')
    expect(cookies.get('lang')).toBe('en')
    cookies.delete('theme')
    expect(cookies.theme).toBeUndefined()
    expect(cookies.get('__proto__')).toBeUndefined()
  })

  it('hardens Request macros: isSecure, basicAuth, wantsJson q=0, is(), signature HMAC, UTF-8 fingerprint, prototype safety', async () => {
    const spoofed = new Request('http://example.com/users/1.json', {
      headers: {
        'X-Forwarded-Proto': 'https',
        'Accept': 'application/json; q=0, text/html; q=0.9',
        'Authorization': `basic ${Buffer.from('alice:p:a:s:s:ü', 'utf8').toString('base64')}`,
      },
    }) as any

    // No trusted proxy peer → spoofed X-Forwarded-Proto must not report secure
    expect(BuiltInRequestMacros.isSecure.call(spoofed)).toBe(false)
    expect(BuiltInRequestMacros.wantsJson.call(spoofed)).toBe(false)
    expect(BuiltInRequestMacros.wantsHtml.call(spoofed)).toBe(true)
    expect(BuiltInRequestMacros.basicAuth.call(spoofed)).toEqual({ username: 'alice', password: 'p:a:s:s:ü' })

    // Glob escaping: '.' must be literal, not regex any-char
    expect(BuiltInRequestMacros.is.call(spoofed, '/users/1.json')).toBe(true)
    expect(BuiltInRequestMacros.is.call(spoofed, '/users/1Xjson')).toBe(false)

    // HMAC-SHA256 signature (64 hex chars) & UTF-8 safe fingerprint
    const sig1 = BuiltInRequestMacros.signature.call(spoofed, 'secret-key')
    const sig2 = BuiltInRequestMacros.signature.call(spoofed, 'other-key')
    expect(sig1).toMatch(/^[0-9a-f]{64}$/)
    expect(sig1).not.toBe(sig2)

    const utf8Req = new Request('http://example.com/café?name=ünicode') as any
    expect(() => BuiltInRequestMacros.fingerprint.call(utf8Req)).not.toThrow()

    // Prototype pollution blocked in query & cookies
    const evilQueryReq = new Request('http://example.com/?__proto__=polluted&ok=1') as any
    const parsedQuery = getParsedQuery(evilQueryReq)
    expect(Object.getPrototypeOf(parsedQuery)).toBeNull()
    expect(parsedQuery.ok).toBe('1')
    expect(RequestHelpers.parseCookies('a=1=2; bad=%ZZ; __proto__=evil')).toEqual(
      Object.assign(Object.create(null), { a: '1=2', bad: '%ZZ' }),
    )
  })

  it('prevents mass assignment in enhancedRequest.validate() and guards Collection.chunk(<=0) and falsy collect()', async () => {
    expect(() => new CollectionImpl([1, 2, 3]).chunk(0)).toThrow(RangeError)
    expect(() => new CollectionImpl([1, 2, 3]).chunk(-2)).toThrow(RangeError)

    const req = new Request('http://localhost/profile', { method: 'POST' }) as any
    req.jsonBody = { name: 'Alice', isAdmin: true, count: 0 }
    req.query = {}
    req.params = {}
    const enhanced = enhanceRequestWithMethods(req)

    expect(enhanced.collect('count').toArray()).toEqual([0])

    const validated = await enhanced.validate<{ name: string }>({ name: 'required|string' })
    expect(validated).toEqual({ name: 'Alice' })
    expect((validated as any).isAdmin).toBeUndefined()
  })

  it('compression weakens strong ETags, strips Accept-Ranges, respects no-transform, supports x-gzip/+json, excludes 205', async () => {
    expect(negotiateEncoding('x-gzip')).toBe('gzip')
    expect(isCompressible('application/vnd.api+json')).toBe(true)
    expect(isCompressible('TEXT/EVENT-STREAM')).toBe(false)

    const bigBody = JSON.stringify({ data: 'x'.repeat(2048) })
    const req = new Request('http://localhost/data', { headers: { 'Accept-Encoding': 'gzip' } })

    const res = new Response(bigBody, {
      headers: {
        'Content-Type': 'application/json',
        'ETag': '"strong-tag"',
        'Accept-Ranges': 'bytes',
      },
    })
    const compressed = await applyResponseCompression(res, req)
    expect(compressed.headers.get('Content-Encoding')).toBe('gzip')
    expect(compressed.headers.get('ETag')).toBe('W/"strong-tag"')
    expect(compressed.headers.get('Accept-Ranges')).toBeNull()

    // Cache-Control: no-transform skips compression
    const noTransformRes = new Response(bigBody, {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, no-transform',
      },
    })
    const untouched = await applyResponseCompression(noTransformRes, req)
    expect(untouched.headers.get('Content-Encoding')).toBeNull()

    // 205 Reset Content is never compressed
    const resetRes = new Response(null, { status: 205 })
    const untouched205 = await applyResponseCompression(resetRes, req)
    expect(untouched205.status).toBe(205)
    expect(untouched205.headers.get('Vary')).toBeNull()
  })

  it('hardens response factory & macros: back() open redirect, redirect CRLF, paginate edge cases, cookie SameSite=None, SSE framing', async () => {
    // Open redirect blocked in response.back()
    const evilRef = new Request('https://app.example.com/login', {
      headers: { Referer: 'https://evil.com/phish' },
    })
    expect(response.back(evilRef, '/home').headers.get('Location')).toBe('/home')

    const protoRelRef = new Request('https://app.example.com/login', {
      headers: { Referer: '//evil.com/phish' },
    })
    expect(response.back(protoRelRef, '/home').headers.get('Location')).toBe('/home')

    const sameOriginRef = new Request('https://app.example.com/login', {
      headers: { Referer: 'https://app.example.com/dashboard?tab=1' },
    })
    expect(response.back(sameOriginRef, '/home').headers.get('Location')).toBe('/dashboard?tab=1')

    // CRLF rejected in redirect
    expect(() => response.redirect('/ok\r\nSet-Cookie: a=1')).toThrow()
    expect(() => BuiltInResponseMacros.redirect('/ok\nEvil: 1')).toThrow()

    // response.json(undefined) does not throw
    const undefJson = response.json(undefined)
    expect(await undefJson.text()).toBe('null')

    // paginate handles total=0, perPage<=0, and existing query strings
    const pagRes = response.paginate([], { page: 1, perPage: 0, total: 0, path: '/items?sort=asc' })
    const pagBody = await pagRes.json() as any
    expect(pagBody.meta.last_page).toBe(1)
    expect(pagBody.meta.from).toBe(0)
    expect(pagBody.meta.to).toBe(0)
    expect(pagBody.meta.first_page_url).toBe('/items?sort=asc&page=1')

    // ResponseBuilder cookie sanitization + SameSite=None → Secure
    const built = responseBuilder()
      .cookie('sid', '1', { path: '/x; Evil\r\n', sameSite: 'none' })
      .text('ok')
    const sc = built.headers.get('Set-Cookie')!
    expect(sc).not.toContain('\r')
    expect(sc).not.toContain('\n')
    expect(sc).toContain('; Secure')
    expect(sc).toContain('; SameSite=None')

    // BuiltInResponseMacros.sse multiline & CRLF sanitization
    const sse = BuiltInResponseMacros.sse('a\r\nb', 'ev\r\n', 'id\n1')
    const sseBody = await sse.text()
    expect(sseBody).toBe('id: id1\nevent: ev\ndata: a\ndata: b\n\n')

    // BuiltInResponseMacros.cors sets Vary: Origin for specific origins
    const corsSpecific = BuiltInResponseMacros.cors({ ok: true }, 'https://app.example.com')
    expect(corsSpecific.headers.get('Vary')).toBe('Origin')

    // Multi-value headers preserved in Response.json
    const multiHeaders = new Headers()
    multiHeaders.append('Set-Cookie', 'a=1')
    multiHeaders.append('Set-Cookie', 'b=2')
    const jsonMulti = BuiltInResponseMacros.json({ ok: true }, { status: 200, statusText: 'All Good', headers: multiHeaders })
    expect(jsonMulti.statusText).toBe('All Good')
    expect(jsonMulti.headers.getSetCookie()).toEqual(['a=1', 'b=2'])

    // Verify Router still integrates cleanly
    const router = new Router()
    router.get('/ping', () => response.text('pong'))
    const r = await router.handleRequest(new Request('http://localhost/ping'))
    expect(await r.text()).toBe('pong')
  })
})
