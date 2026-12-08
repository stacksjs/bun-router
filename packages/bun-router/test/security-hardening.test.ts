import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '../src/config'
import ContentSecurityPolicy from '../src/middleware/content_security_policy'
import Cors from '../src/middleware/cors'
import Csrf from '../src/middleware/csrf'
import FileSecurity from '../src/middleware/file_security'
import FileUpload, { imageUpload } from '../src/middleware/file_upload'
import Helmet from '../src/middleware/helmet'
import Security from '../src/middleware/security'
import { securityPresets } from '../src/middleware/security_suite'

describe('Security middleware hardening', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('FileSecurity sanitizes multiple path separators and blocks trailing-dot executables', () => {
    const fsSec = new FileSecurity()
    expect(fsSec.getSafeFilename('a/../../etc/passwd')).toBe('passwd')
    expect(fsSec.getSafeFilename('..\\..\\evil.txt')).toBe('evil.txt')

    const trailingDot = fsSec.validateFile({
      fieldName: 'file',
      originalName: 'payload.exe.',
      filename: 'payload.exe',
      path: '/tmp/payload.exe',
      size: 10,
      mimetype: 'application/octet-stream',
      buffer: new ArrayBuffer(10),
    })
    expect(trailingDot.isValid).toBe(false)
    expect(trailingDot.errors).toContain('Executable files are not allowed')

    // MIME type with charset still triggers PNG magic-number validation
    const fakePng = fsSec.validateFile({
      fieldName: 'img',
      originalName: 'fake.png',
      filename: 'fake.png',
      path: '/tmp/fake.png',
      size: 16,
      mimetype: 'image/png; charset=utf-8',
      buffer: new TextEncoder().encode('not a real png!!').buffer,
    })
    expect(fakePng.isValid).toBe(false)
  })

  test('FileUpload propagates downstream errors and imageUpload blocks SVG by default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-upload-'))
    dirs.push(dir)

    const uploader = imageUpload({ destination: dir, checkMagicNumbers: false })
    const svgForm = new FormData()
    svgForm.append('avatar', new File(['<svg onload=alert(1)/>'], 'xss.svg', { type: 'image/svg+xml' }))
    const svgReq = new Request('http://localhost/upload', { method: 'POST', body: svgForm }) as any
    const svgRes = await uploader.handle(svgReq, async () => new Response('OK'))
    expect(svgRes.status).toBe(415)

    // Downstream handler error should propagate rather than be masked as 500 "File upload failed"
    const plainUploader = new FileUpload({ destination: dir, checkMagicNumbers: false })
    const okForm = new FormData()
    okForm.append('doc', new File(['hello'], 'note.txt', { type: 'text/plain' }))
    const okReq = new Request('http://localhost/upload', { method: 'POST', body: okForm }) as any
    await expect(
      plainUploader.handle(okReq, async () => {
        throw new Error('downstream boom')
      }),
    ).rejects.toThrow('downstream boom')
  })

  test('ContentSecurityPolicy does not mutate shared directives across requests', async () => {
    const csp = new ContentSecurityPolicy({
      useNonces: true,
      directives: { 'script-src': ['\'self\''], 'style-src': ['\'self\''] },
    })

    const req1 = new Request('http://localhost/a') as any
    const res1 = await csp.handle(req1, async () => new Response('1'))
    const header1 = res1.headers.get('Content-Security-Policy')!

    const req2 = new Request('http://localhost/b') as any
    const res2 = await csp.handle(req2, async () => new Response('2'))
    const header2 = res2.headers.get('Content-Security-Policy')!

    expect(req1.nonce).not.toBe(req2.nonce)
    expect(header2).toContain(`'nonce-${req2.nonce}'`)
    expect(header2).not.toContain(req1.nonce)
    expect(header1).not.toContain(req2.nonce)
  })

  test('Csrf reuses valid cookie on safe GETs and validates formBody tokens statelessly', async () => {
    const csrf = new Csrf()
    const first = await csrf.handle(new Request('http://localhost/form') as any, async () => new Response('ok'))
    const setCookie = first.headers.get('set-cookie')!
    const cookiePair = setCookie.split(';')[0]
    const token = cookiePair.slice(cookiePair.indexOf('=') + 1)

    // Second GET with valid cookie should NOT rotate/overwrite cookie
    const second = await csrf.handle(
      new Request('http://localhost/form', { headers: { cookie: cookiePair } }) as any,
      async () => new Response('ok'),
    )
    expect(second.headers.get('set-cookie')).toBeNull()

    // POST with formBody._token succeeds
    const postReq = new Request('http://localhost/submit', {
      method: 'POST',
      headers: { cookie: cookiePair },
    }) as any
    postReq.formBody = { _token: token }
    const postRes = await csrf.handle(postReq, async () => new Response('saved'))
    expect(postRes.status).toBe(200)
  })

  test('Cors respects enabled: false and appends to existing Vary header', async () => {
    const orig = (config.server as any).cors
    try {
      ;(config.server as any).cors = { enabled: false }
      const cors = new Cors()
      const res = await cors.handle(
        new Request('http://localhost/api', { headers: { origin: 'https://evil.test' } }) as any,
        async () => new Response('ok'),
      )
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()

      ;(config.server as any).cors = { enabled: true, origin: ['https://good.test'], maxAge: 0 }
      const varyRes = await cors.handle(
        new Request('http://localhost/api', { headers: { origin: 'https://good.test' } }) as any,
        async () => new Response('ok', { headers: { Vary: 'Accept-Encoding' } }),
      )
      expect(varyRes.headers.get('Vary')).toBe('Accept-Encoding, Origin')
      const preflightRes = cors.preflight(new Request('http://localhost/api', {
        method: 'OPTIONS',
        headers: { 'origin': 'https://good.test', 'access-control-request-method': 'POST' },
      }))
      expect(preflightRes.headers.get('Access-Control-Max-Age')).toBe('0')
    }
    finally {
      ;(config.server as any).cors = orig
    }
  })

  test('Security middleware is stateless across repeated attacks and allows normal browser headers', async () => {
    const sec = new Security()
    for (let i = 0; i < 4; i++) {
      const attack = new Request('http://localhost/test?q=<script>alert(1)</script>') as any
      const res = await sec.handle(attack, async () => new Response('ok'))
      expect(res.status).toBe(400)
    }

    const browserReq = new Request('http://localhost/page', {
      headers: {
        'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cookie': 'session=abc; theme=dark',
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      },
    }) as any
    const ok = await sec.handle(browserReq, async () => new Response('ok'))
    expect(ok.status).toBe(200)
  })

  test('Helmet handles boolean true options and SecuritySuite preserves strict CSP / api frameguard', async () => {
    const helmet = new Helmet({ hsts: true, frameguard: true, contentSecurityPolicy: true })
    const res = await helmet.handle(new Request('http://localhost/') as any, async () => new Response('ok'))
    expect(res.headers.get('Strict-Transport-Security')).toContain('max-age=31536000')
    expect(res.headers.get('X-Frame-Options')).toBe('DENY')
    expect(res.headers.get('Content-Security-Policy')).toContain('default-src')

    const high = securityPresets.high()
    const highRes = await high(new Request('http://localhost/') as any, async () => new Response('ok'))
    const csp = highRes?.headers.get('Content-Security-Policy') ?? ''
    expect(csp).not.toContain('unsafe-inline')

    const api = securityPresets.api()
    const apiRes = await api(new Request('http://localhost/api') as any, async () => new Response('ok'))
    expect(apiRes?.headers.get('X-Frame-Options')).toBeNull()
  })
})
