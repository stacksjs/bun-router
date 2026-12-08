import { describe, expect, test } from 'bun:test'
import { Router } from '../src/router'
import { matchPath, processHtmlTemplate, resolveViewPath } from '../src/utils'

describe('Route matching, RouteTrie & utils hardening', () => {
  test('matchPath enforces wildcard segment boundaries and populates wildcard param', () => {
    const p1: Record<string, string> = {}
    expect(matchPath('/api/*', '/api/v1/users', p1)).toBe(true)
    expect(p1.wildcard).toBe('v1/users')

    const p2: Record<string, string> = {}
    expect(matchPath('/api/*', '/apiv2/users', p2)).toBe(false)
    expect(matchPath('/api/*', '/api-keys', p2)).toBe(false)

    // Middle optional parameter support
    const p3: Record<string, string> = {}
    expect(matchPath('/a/{v?}/b', '/a/b', p3)).toBe(true)
    expect(p3.v).toBeUndefined()
    const p4: Record<string, string> = {}
    expect(matchPath('/a/{v?}/b', '/a/42/b', p4)).toBe(true)
    expect(p4.v).toBe('42')
  })

  test('whereIn escapes values and wraps alternation inside anchors', async () => {
    const router = new Router()
    router.get('/orders/{status}', req => new Response(req.params.status)).whereIn('status', ['active', 'pending.v2'])

    const ok1 = await router.handleRequest(new Request('http://localhost/orders/active'))
    expect(ok1.status).toBe(200)
    expect(await ok1.text()).toBe('active')

    const ok2 = await router.handleRequest(new Request('http://localhost/orders/pending.v2'))
    expect(ok2.status).toBe(200)

    // Previously matched because /^active|pending$/ didn't group alternation or escape '.'
    const bad1 = await router.handleRequest(new Request('http://localhost/orders/active-extra'))
    expect(bad1.status).toBe(404)
    const bad2 = await router.handleRequest(new Request('http://localhost/orders/extra-pending.v2'))
    expect(bad2.status).toBe(404)
    const bad3 = await router.handleRequest(new Request('http://localhost/orders/pendingXv2'))
    expect(bad3.status).toBe(404)
  })

  test('RouteTrie preserves sibling constrained routes, mixed segments, colons in constraints, and optional params', async () => {
    const router = new Router()
    router.get('/items/{id}', req => new Response(`num:${req.params.id}`)).where('id', /^\d+$/)
    router.get('/items/{slug}', req => new Response(`slug:${req.params.slug}`)).where('slug', /^[a-z-]+$/)
    router.get('/files/user-{id}', req => new Response(`user:${req.params.id}`))
    router.get('/range/{from}-{to}', req => new Response(`${req.params.from}->${req.params.to}`))
    router.get('/time/{at:\\d{2}:\\d{2}}', req => new Response(`at:${req.params.at}`))
    router.get('/posts/{page?}', req => new Response(`page:${req.params.page ?? '1'}`))

    expect(await (await router.handleRequest(new Request('http://localhost/items/42'))).text()).toBe('num:42')
    expect(await (await router.handleRequest(new Request('http://localhost/items/hello-world'))).text()).toBe('slug:hello-world')
    expect(await (await router.handleRequest(new Request('http://localhost/files/user-99'))).text()).toBe('user:99')
    expect(await (await router.handleRequest(new Request('http://localhost/range/10-20'))).text()).toBe('10->20')
    expect(await (await router.handleRequest(new Request('http://localhost/time/12:30'))).text()).toBe('at:12:30')
    expect(await (await router.handleRequest(new Request('http://localhost/posts'))).text()).toBe('page:1')
    expect(await (await router.handleRequest(new Request('http://localhost/posts/3'))).text()).toBe('page:3')
  })

  test('clearRouteCache preserves compiled routes in RouteTrie', async () => {
    const router = new Router()
    router.get('/hello/{name}', req => new Response(`hi ${req.params.name}`))

    expect(await (await router.handleRequest(new Request('http://localhost/hello/world'))).text()).toBe('hi world')
    router.clearRouteCache()
    // Trie must still have the compiled route after clearing cache
    expect(router.getRouteStats().methodDistribution.GET).toBe(1)
    expect(await (await router.handleRequest(new Request('http://localhost/hello/bun'))).text()).toBe('hi bun')
  })

  test('wildcard and parameterized domain routing matches and falls back to global routes', async () => {
    const router = new Router()
    router.get('/health', () => new Response('global-ok'))
    router.domain('{tenant}.example.com', () => {
      router.get('/dashboard', req => new Response(`tenant:${(req.params as Record<string, string>).tenant}`))
    })
    router.domain('*.internal.test', () => {
      router.get('/status', () => new Response('internal-ok'))
    })

    const t = await router.handleRequest(new Request('http://acme.example.com/dashboard'))
    expect(t.status).toBe(200)
    expect(await t.text()).toBe('tenant:acme')

    // Global route still reachable on the same tenant host
    const g = await router.handleRequest(new Request('http://acme.example.com/health'))
    expect(g.status).toBe(200)
    expect(await g.text()).toBe('global-ok')

    const w = await router.handleRequest(new Request('http://api.internal.test/status'))
    expect(w.status).toBe(200)
    expect(await w.text()).toBe('internal-ok')
  })

  test('processHtmlTemplate escapes HTML by default, supports triple-brace raw, and blocks prototype lookups', () => {
    const html = processHtmlTemplate(
      '<p>{{name}}</p><div>{{{raw}}}</div><span>{{constructor.name}}</span>{{#each items}}[{{@index}}:{{this}}]{{/each}}',
      { name: '<script>x</script>', raw: '<b>ok</b>', items: ['a', 'a'] },
    )
    expect(html).toBe('<p>&lt;script&gt;x&lt;/script&gt;</p><div><b>ok</b></div><span>{{constructor.name}}</span>[0:a][1:a]')
  })

  test('resolveViewPath blocks path traversal attempts', async () => {
    const escaped = await resolveViewPath('../../package.json', 'packages/bun-router/resources/views', ['.html', '.json'])
    expect(escaped).toBeNull()
  })
})
