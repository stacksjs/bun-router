import { describe, expect, it } from 'bun:test'
import { clientAddressChain, normalizeAddress } from '../src/request/client-address'
import { CollectionImpl, enhanceRequestWithMethods } from '../src/request/enhanced-request'
import { RequestWithMacros } from '../src/request/macros'
import { appendVary, applyResponseCompression, isCompressible } from '../src/response/compression'
import { BuiltInResponseMacros, ResponseMacroFactory } from '../src/response/macros'
import { responseBuilder } from '../src/response/response-factory'
import { Router } from '../src/router'
import { RouteTrie } from '../src/router/route-trie'
import { createSubdomainMiddleware, DomainMatcher, SubdomainRouter } from '../src/routing/subdomain-routing'

describe('Pass 2.4: Hot-path performance, trie/compiler, compression, and macros', () => {
  it('RouteTrie index-walking matches static, param, mixed, optional, constrained, and wildcard routes without split', () => {
    const trie = new RouteTrie()
    trie.addRoute({ method: 'GET', path: '/users', handler: () => new Response('list') } as any)
    trie.addRoute({ method: 'GET', path: '/users/{id}', constraints: { id: '\\d+' }, handler: () => new Response('num') } as any)
    trie.addRoute({ method: 'GET', path: '/users/{slug}', handler: () => new Response('slug') } as any)
    trie.addRoute({ method: 'GET', path: '/files/{path}*', handler: () => new Response('file') } as any)
    trie.addRoute({ method: 'GET', path: '/posts/{page?}', handler: () => new Response('posts') } as any)

    expect(trie.match('/users', 'GET')?.params).toEqual({})
    expect(trie.match('///users///', 'GET')?.params).toEqual({})
    expect(trie.match('/users/42', 'GET')?.params).toEqual({ id: '42' })
    expect(trie.match('/users/alice', 'GET')?.params).toEqual({ slug: 'alice' })
    expect(trie.match('/files/docs/a%20b/readme.md', 'GET')?.params).toEqual({ path: 'docs/a b/readme.md' })
    expect(trie.match('/posts', 'GET')?.params).toEqual({})
    expect(trie.match('/posts/3', 'GET')?.params).toEqual({ page: '3' })
    expect(trie.match('/unknown', 'GET')).toBeNull()
    expect(trie.match('/users', 'DELETE')).toBeNull()
  })

  it('Router uses O(1) static fast path, lazy .where() trie rebuild, case-insensitive domain matching, and SubdomainRouter wildcard "*"', async () => {
    const router = new Router()
    // Register many routes with chained .where() (lazy single rebuild, not O(N^2))
    for (let i = 0; i < 50; i++) {
      router.get(`/items-${i}/{id}`, req => new Response(`item-${i}-${req.params.id}`)).whereNumber('id')
    }
    router.get('/health', () => new Response('ok'))

    // Domain route with mixed case host
    router.domain('API.Example.COM', () => {
      router.get('/status', () => new Response('api-domain'))
    })

    const staticRes = await router.handleRequest(new Request('http://localhost/health'))
    expect(await staticRes.text()).toBe('ok')

    const numRes = await router.handleRequest(new Request('http://localhost/items-25/99'))
    expect(await numRes.text()).toBe('item-25-99')

    const badNumRes = await router.handleRequest(new Request('http://localhost/items-25/abc'))
    expect(badNumRes.status).toBe(404)

    // Case-insensitive DNS host matching
    const domainRes = await router.handleRequest(new Request('http://api.example.com/status'))
    expect(await domainRes.text()).toBe('api-domain')

    // SubdomainRouter wildcard '*' matches multi-label domains & preserves params on plain Request
    const sub = new SubdomainRouter()
    sub.domain('*').get('/', () => new Response('any'))
    const starPattern = DomainMatcher.parseDomainPattern('*')
    expect(DomainMatcher.matchDomain('app.example.com', starPattern)).not.toBeNull()

    const mw = createSubdomainMiddleware(sub)
    const plainReq = new Request('http://tenant1.example.com/') as any
    await mw(plainReq, async () => new Response('ok'))
    expect(plainReq.params.subdomain).toBe('tenant1')
  })

  it('Compression fast-paths JSON charset, compresses gzip cleanly, and uses zero-alloc appendVary', async () => {
    expect(isCompressible('application/json; charset=utf-8')).toBe(true)

    const payload = JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `item-${i}` })) })
    const rawRes = new Response(payload, { headers: { 'Content-Type': 'application/json; charset=utf-8' } })
    const req = new Request('http://localhost/items', { headers: { 'Accept-Encoding': 'gzip, deflate' } })

    const compressed = await applyResponseCompression(rawRes, req, { threshold: 256, level: 6 })
    expect(compressed.headers.get('Content-Encoding')).toBe('gzip')
    expect(compressed.headers.get('Vary')).toContain('Accept-Encoding')

    const bytes = new Uint8Array(await compressed.arrayBuffer())
    expect(bytes.byteLength).toBeLessThan(payload.length)
    const roundtrip = new TextDecoder().decode(Bun.gunzipSync(bytes))
    expect(roundtrip).toBe(payload)

    // appendVary deduplicates case-insensitively and respects '*'
    const h = new Headers({ Vary: 'Origin, accept-encoding' })
    appendVary(h, 'Accept-Encoding')
    expect(h.get('Vary')).toBe('Origin, accept-encoding')
    appendVary(h, 'Accept-Language')
    expect(h.get('Vary')).toBe('Origin, accept-encoding, Accept-Language')
  })

  it('ResponseFactory skips Response rebuild on zero cookies, ResponseMacroFactory sets Content-Length, and response/macros does not monkey-patch native Response.json', () => {
    const res = responseBuilder().status(201).header('X-Fast', '1').json({ ok: true })
    expect(res.status).toBe(201)
    expect(res.headers.get('X-Fast')).toBe('1')
    expect(res.headers.get('Content-Length')).toBeTruthy()

    const apiMacro = ResponseMacroFactory.api({ service: 'router' })
    const apiRes = apiMacro({ hello: 'world' })
    expect(apiRes.headers.get('Content-Length')).toBe(String(Buffer.byteLength(JSON.stringify({ data: { hello: 'world' }, meta: { service: 'router' } }))))

    // Native Response.json must NOT be overwritten on module import
    expect(Response.json).not.toBe(BuiltInResponseMacros.json as any)
  })

  it('Request macros, enhancedRequestWithMethods (shared proto), CollectionImpl, and client-address fast paths work accurately', () => {
    const r1 = RequestWithMacros.applyMacros(new Request('http://localhost/users/42?a=1', {
      headers: { Cookie: 'plain=abc; encoded=hello%20world', 'X-Custom': 'yes' },
    }) as any)
    expect(r1.path()).toBe('/users/42')
    expect(r1.is('/users/*')).toBe(true)
    expect(r1.hasHeader('X-Custom')).toBe(true)
    expect(r1.header('X-Custom')).toBe('yes')
    expect(r1.cookie('plain')).toBe('abc')
    expect(r1.cookie('encoded')).toBe('hello world')

    // Shared prototype for enhanceRequestWithMethods (no per-request closure properties)
    const e1 = enhanceRequestWithMethods(new Request('http://localhost/x') as any)
    const e2 = enhanceRequestWithMethods(new Request('http://localhost/y') as any)
    expect(e1.string).toBe(e2.string)
    expect(Object.hasOwn(e1, 'string')).toBe(false)
    e1.jsonBody = { count: '7', active: 'true' }
    expect(e1.integer('count')).toBe(7)
    expect(e1.boolean('active')).toBe(true)

    // CollectionImpl owned fast path preserves immutability
    const src = [1, 2, 3, 4]
    const col = new CollectionImpl(src)
    const doubled = col.filter(n => n > 1).map(n => n * 2).toArray()
    expect(doubled).toEqual([4, 6, 8])
    expect(src).toEqual([1, 2, 3, 4])

    // client-address normalizeAddress IPv4 fast path + chain ordering without unshift
    expect(normalizeAddress('203.0.113.5:8080')).toBe('203.0.113.5')
    expect(normalizeAddress('::ffff:198.51.100.2')).toBe('198.51.100.2')
    const fwdReq = new Request('http://localhost/', {
      headers: { 'X-Forwarded-For': '198.51.100.1, 10.0.0.1, 127.0.0.1' },
    })
    expect(clientAddressChain(fwdReq)).toEqual(['198.51.100.1', '10.0.0.1', '127.0.0.1'])
  })
})
