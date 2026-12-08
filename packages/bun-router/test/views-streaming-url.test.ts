import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Router } from '../src/router'
import { clearNamedRoutes, registerNamedRoute, url } from '../src/url'
import { generateQueryPreservationScript, injectQueryPreservationScript } from '../src/utils/query-preservation'

describe('File-based routing, views, handlers, streaming, url, and query preservation', () => {
  it('supports constrained and wildcard params and strict http/https base check in url()', () => {
    clearNamedRoutes()
    registerNamedRoute('users.show', '/users/{id:\\d+}')
    registerNamedRoute('docs.page', '/docs/{slug}*')

    expect(url('users.show', { id: 42 })).toBe('/users/42')
    expect(url('docs.page', { slug: 'guides/getting started' })).toBe('/docs/guides/getting%20started')
    expect(url('users.show', { id: 1 }, { absolute: true, base: 'httpbin.org' })).toBe('https://httpbin.org/users/1')
    expect(url('users.show', { id: 1 }, { absolute: true, base: 'https://app.example.com/' })).toBe('https://app.example.com/users/1')
  })

  it('injects query preservation script when enabled is omitted and escapes inline script JSON', () => {
    const html = '<html><head></head><body>hi</body></html>'
    const injected = injectQueryPreservationScript(html, { preserve: ['theme', '</script><script>alert(1)</script>'] })
    expect(injected).toContain('data-query-preservation')
    expect(injected).not.toContain('</script><script>alert(1)')
    expect(injected).toContain('\\u003c/script\\u003e')

    const disabled = injectQueryPreservationScript(html, { enabled: false, preserve: ['theme'] })
    expect(disabled).toBe(html)

    const script = generateQueryPreservationScript({ preserve: ['theme'] })
    expect(script).toContain('target instanceof Element')
    expect(script).toContain("parsed.protocol !== 'http:'")
  })

  it('does not corrupt $& in view layouts, disambiguates { status: "paid" } data, and preserves <pre> in minifier', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-views-'))
    try {
      mkdirSync(join(dir, 'layouts'), { recursive: true })
      writeFileSync(join(dir, 'layouts', 'main.html'), '<main>{{content}}</main>')
      writeFileSync(
        join(dir, 'invoice.html'),
        '<div>Status: {{status}} Price: $&amp;</div><pre>  keep   spaces\n  line2  </pre><!-- comment -->',
      )

      const router = new Router({
        views: {
          engine: 'auto',
          viewsPath: dir,
          extensions: ['.html'],
          cache: false,
          minify: { enabled: true },
        },
      })

      router.view('/invoice', 'invoice', { status: 'paid' }, { layout: 'main' })
      const res = await router.handleRequest(new Request('http://localhost/invoice'))
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(body).toContain('Status: paid')
      expect(body).toContain('Price: $&amp;')
      expect(body).toContain('<pre>  keep   spaces\n  line2  </pre>')
      expect(body).not.toContain('<!-- comment -->')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('properly frames SSE multiline data, strips CRLF from id/event, JSON-escapes streamJson keys, and sanitizes streamDownload filename', async () => {
    const router = new Router()

    const sseRes = router.eventStream(async function* () {
      yield { id: '1\r\nX-Bad: 1', event: 'msg\ninjected', data: 'line1\r\nline2\rline3' }
    })
    expect(sseRes.headers.get('Access-Control-Allow-Origin')).toBeNull()
    const sseText = await sseRes.text()
    expect(sseText).toContain('id: 1X-Bad: 1\n')
    expect(sseText).toContain('event: msginjected\n')
    expect(sseText).toContain('data: line1\ndata: line2\ndata: line3\n\n')

    const jsonRes = router.streamJson({
      'a"b': [1, undefined as any, 'ok'],
    })
    const parsed = JSON.parse(await jsonRes.text())
    expect(parsed['a"b']).toEqual([1, null, 'ok'])

    const dlRes = router.streamDownload(async function* () {
      yield 'hello'
    }, '../../evil"\r\nX-Inject: 1.txt')
    const disp = dlRes.headers.get('Content-Disposition')!
    expect(disp).not.toContain('\r')
    expect(disp).not.toContain('\n')
    expect(disp).toContain("filename*=UTF-8''")
    expect(await dlRes.text()).toBe('hello')
  })

  it('propagates stream errors instead of silently closing truncated streams', async () => {
    const router = new Router()
    const res = router.stream(async function* () {
      yield 'partial'
      throw new Error('upstream failure')
    })

    await expect(res.text()).rejects.toThrow('upstream failure')
  })

  it('enforces root directory containment in streamFile when root option is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-stream-'))
    try {
      writeFileSync(join(dir, 'ok.txt'), 'safe-content')
      const router = new Router()
      const req = new Request('http://localhost/file') as any

      const blocked = await router.streamFile('../etc/passwd', req, { root: dir })
      expect(blocked.status).toBe(403)

      const ok = await router.streamFile('ok.txt', req, { root: dir })
      expect(ok.status).toBe(200)
      expect(await ok.text()).toBe('safe-content')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not exclude valid pages like styles-guide.html and sorts catch-alls after single dynamic params', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-fbr-'))
    try {
      mkdirSync(join(dir, 'components'), { recursive: true })
      mkdirSync(join(dir, 'posts'), { recursive: true })
      writeFileSync(join(dir, 'components', 'Button.html'), '<button>x</button>')
      writeFileSync(join(dir, 'styles-guide.html'), '<h1>Styles Guide</h1>')
      writeFileSync(join(dir, 'posts', '[id].html'), '<h1>Single Post</h1>')
      writeFileSync(join(dir, 'posts', '[...slug].html'), '<h1>Catch-all</h1>')

      const router = new Router()
      ;(router as any).views(dir)
      await (router as any)._initFileRoutes()

      const stylesRes = await router.handleRequest(new Request('http://localhost/styles-guide'))
      expect(stylesRes.status).toBe(200)
      expect(await stylesRes.text()).toContain('Styles Guide')

      const compRes = await router.handleRequest(new Request('http://localhost/components/Button'))
      expect(compRes.status).toBe(404)

      const singlePostRes = await router.handleRequest(new Request('http://localhost/posts/42'))
      expect(singlePostRes.status).toBe(200)
      expect(await singlePostRes.text()).toContain('Single Post')

      const catchAllRes = await router.handleRequest(new Request('http://localhost/posts/2026/05/hello'))
      expect(catchAllRes.status).toBe(200)
      expect(await catchAllRes.text()).toContain('Catch-all')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
