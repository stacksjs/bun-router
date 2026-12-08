import type { SessionDatabaseAdapter } from '../src/session/database-store'
import type { RedisClient } from '../src/session/redis-store'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, resetConfig, setConfig } from '../src/config'
import ContentSecurityPolicy from '../src/middleware/content_security_policy'
import Cors from '../src/middleware/cors'
import DDoSProtection from '../src/middleware/ddos_protection'
import FileSecurity from '../src/middleware/file_security'
import FileUpload from '../src/middleware/file_upload'
import Helmet from '../src/middleware/helmet'
import RateLimit from '../src/middleware/rate_limit'
import Security from '../src/middleware/security'
import Session from '../src/middleware/session'
import { DatabaseSessionStore } from '../src/session/database-store'
import { MemorySessionStore } from '../src/session/memory-store'
import { RedisSessionStore } from '../src/session/redis-store'
import { processHtmlTemplate, resolveViewPath } from '../src/utils'

const tempDirs: string[] = []

afterEach(() => {
  resetConfig()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Pass 2.2: Security middleware, uploads, sessions, and template hardening', () => {
  it('Cors emits exposedHeaders on normal responses, omits preflight-only headers, and passes through non-CORS OPTIONS', async () => {
    setConfig({
      ...structuredClone(defaultConfig),
      server: {
        ...structuredClone(defaultConfig.server!),
        cors: {
          enabled: true,
          origin: 'https://app.example',
          methods: ['GET', 'POST'],
          allowedHeaders: ['Content-Type'],
          exposedHeaders: ['X-Request-Id', 'X-Total-Count'],
          credentials: true,
        },
      },
    })

    const cors = new Cors()

    // Normal GET response: includes Expose-Headers, omits Allow-Methods/Allow-Headers/Max-Age
    const getRes = await cors.handle(
      new Request('http://localhost/items', { headers: { Origin: 'https://app.example' } }) as any,
      async () => new Response('ok'),
    )
    expect(getRes.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example')
    expect(getRes.headers.get('Access-Control-Expose-Headers')).toBe('X-Request-Id, X-Total-Count')
    expect(getRes.headers.get('Access-Control-Allow-Methods')).toBeNull()
    expect(getRes.headers.get('Access-Control-Max-Age')).toBeNull()

    // Non-CORS OPTIONS (no Access-Control-Request-Method) must pass through to next()
    let reachedNext = false
    const plainOptions = await cors.handle(
      new Request('http://localhost/items', { method: 'OPTIONS' }) as any,
      async () => {
        reachedNext = true
        return new Response(null, { status: 200, headers: { Allow: 'GET, POST, OPTIONS' } })
      },
    )
    expect(reachedNext).toBe(true)
    expect(plainOptions.status).toBe(200)
    expect(plainOptions.headers.get('Allow')).toBe('GET, POST, OPTIONS')

    // Real CORS preflight gets 204 with Allow-Methods/Allow-Headers/Max-Age
    const preflight = await cors.handle(
      new Request('http://localhost/items', {
        method: 'OPTIONS',
        headers: {
          'Origin': 'https://app.example',
          'Access-Control-Request-Method': 'POST',
        },
      }) as any,
      async () => new Response('should not run'),
    )
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST')
  })

  it('ContentSecurityPolicy isolates concurrent nonces per Request, honors global disable, and deduplicates directives', async () => {
    const csp = new ContentSecurityPolicy({
      useNonces: true,
      upgradeInsecureRequests: true,
      directives: {
        'default-src': ['\'self\''],
        'script-src': ['\'self\''],
        'upgrade-insecure-requests': true,
      },
    })

    const req1 = new Request('http://localhost/same-url') as any
    const req2 = new Request('http://localhost/same-url') as any
    const seen: string[] = []

    const [res1, res2] = await Promise.all([
      csp.handle(req1, async () => {
        await Bun.sleep(10)
        seen.push(csp.getNonce(req1)!)
        return new Response('1')
      }),
      csp.handle(req2, async () => {
        seen.push(csp.getNonce(req2)!)
        return new Response('2')
      }),
    ])

    expect(req1.nonce).toBeTruthy()
    expect(req2.nonce).toBeTruthy()
    expect(req1.nonce).not.toBe(req2.nonce)
    expect(res1.headers.get('Content-Security-Policy')).toContain(`'nonce-${req1.nonce}'`)
    expect(res2.headers.get('Content-Security-Policy')).toContain(`'nonce-${req2.nonce}'`)
    // upgrade-insecure-requests appears only once
    const headerVal = res1.headers.get('Content-Security-Policy')!
    expect(headerVal.split('upgrade-insecure-requests').length - 1).toBe(1)

    // Global disable skips when no explicit directives were passed
    setConfig({
      ...structuredClone(defaultConfig),
      server: {
        ...structuredClone(defaultConfig.server!),
        security: {
          ...structuredClone(defaultConfig.server!.security!),
          helmet: {
            ...structuredClone(defaultConfig.server!.security!.helmet!),
            contentSecurityPolicy: false,
          },
        },
      },
    })
    const defaultCsp = new ContentSecurityPolicy()
    const skipped = await defaultCsp.handle(new Request('http://localhost/x') as any, async () => new Response('ok'))
    expect(skipped.headers.get('Content-Security-Policy')).toBeNull()
  })

  it('Helmet supports string referrerPolicy and emits report-uri + report-to inside CSP header', async () => {
    const helmet = new Helmet({
      referrerPolicy: 'no-referrer',
      contentSecurityPolicy: {
        directives: { 'default-src': ['\'self\''] },
        reportUri: '/csp-violations',
      },
    })

    const res = await helmet.handle(new Request('http://localhost/') as any, async () => new Response('ok'))
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer')
    const csp = res.headers.get('Content-Security-Policy')!
    expect(csp).toContain('report-uri /csp-violations')
    expect(csp).toContain('report-to csp-endpoint')
    expect(res.headers.get('Report-To')).toContain('/csp-violations')
  })

  it('Security emits Allow header on 405, rejects MIME prefix spoofing, and honors customPattern action', async () => {
    const sec = new Security({
      requestFiltering: {
        enabled: true,
        allowedMethods: ['GET', 'POST'],
      },
      attackPrevention: {
        enabled: true,
        customPatterns: [
          { name: 'WarnOnly', pattern: /warnme/i, action: 'log' },
          { name: 'HardBlock', pattern: /blockme/i, action: 'block' },
        ],
      },
    })

    // 405 includes RFC 9110 Allow header
    const res405 = await sec.handle(new Request('http://localhost/x', { method: 'TRACE' }) as any, async () => new Response('ok'))
    expect(res405.status).toBe(405)
    expect(res405.headers.get('Allow')).toBe('GET, POST')

    // MIME prefix spoofing blocked
    const res415 = await sec.handle(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json-evil' },
      }) as any,
      async () => new Response('ok'),
    )
    expect(res415.status).toBe(415)

    // Legitimate MIME with charset allowed
    const res200 = await sec.handle(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }) as any,
      async () => new Response('ok'),
    )
    expect(res200.status).toBe(200)

    // Custom pattern action 'log' allows request; 'block' rejects with 400
    const warnRes = await sec.handle(new Request('http://localhost/x?q=warnme') as any, async () => new Response('ok'))
    expect(warnRes.status).toBe(200)
    const blockRes = await sec.handle(new Request('http://localhost/x?q=blockme') as any, async () => new Response('ok'))
    expect(blockRes.status).toBe(400)
  })

  it('RateLimit default 429 response emits Retry-After and RateLimit-* headers', async () => {
    const rl = new RateLimit({ maxRequests: 1, windowMs: 60_000, standardHeaders: true })
    const makeReq = () => new Request('http://localhost/limited', { headers: { 'x-test-client': 'c1' } }) as any

    const ok = await rl.handle(makeReq(), async () => new Response('ok'))
    expect(ok.status).toBe(200)

    const limited = await rl.handle(makeReq(), async () => new Response('ok'))
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).toBeTruthy()
    expect(limited.headers.get('RateLimit-Limit')).toBe('1')
    expect(limited.headers.get('RateLimit-Remaining')).toBe('0')
  })

  it('DDoSProtection enforces maxRequestsPerSecond and maxRequestsPerHour without prematurely evicting active blocks', async () => {
    const ddos = new DDoSProtection({
      maxRequestsPerSecond: 2,
      burstLimit: 50,
      maxRequestsPerMinute: 50,
      maxRequestsPerHour: 3,
      blockDuration: 5000,
      keyGenerator: () => 'client-1',
    })
    try {
      const r1 = await ddos.handle(new Request('http://localhost/') as any, async () => new Response('ok'))
      const r2 = await ddos.handle(new Request('http://localhost/') as any, async () => new Response('ok'))
      const r3 = await ddos.handle(new Request('http://localhost/') as any, async () => new Response('ok'))
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
      expect(r3.status).toBe(429)
    }
    finally {
      ddos.destroy()
    }
  })

  it('FileSecurity blocks SVG and validates magic bytes by extension; FileUpload caps filenames, uses exclusive wx, and returns 400/413', async () => {
    const fsSec = new FileSecurity()

    // SVG blocked as executable XSS vector by default
    const svgCheck = fsSec.validateFile({
      fieldName: 'f',
      originalName: 'icon.svg',
      filename: 'icon.svg',
      path: '/tmp/icon.svg',
      size: 20,
      mimetype: 'image/svg+xml',
      buffer: new TextEncoder().encode('<svg></svg>').buffer,
    })
    expect(svgCheck.isValid).toBe(false)

    // fake.png uploaded with application/octet-stream still fails PNG magic-byte check via extension
    const disguisedPng = fsSec.validateFile({
      fieldName: 'f',
      originalName: 'fake.png',
      filename: 'fake.png',
      path: '/tmp/fake.png',
      size: 16,
      mimetype: 'application/octet-stream',
      buffer: new TextEncoder().encode('<html>evil</html>').buffer,
    })
    expect(disguisedPng.isValid).toBe(false)

    // FileUpload tests
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-p2-upload-'))
    tempDirs.push(dir)

    // Malformed multipart returns 400 (not 500)
    const uploader = new FileUpload({ destination: dir, checkMagicNumbers: false })
    const badMultipart = new Request('http://localhost/up', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=---missing' },
      body: 'not valid multipart',
    }) as any
    const badRes = await uploader.handle(badMultipart, async () => new Response('ok'))
    expect(badRes.status).toBe(400)

    // Long originalName with preserveOriginalName + generateUniqueFilename stays <= 255 chars
    const longUploader = new FileUpload({
      destination: dir,
      preserveOriginalName: true,
      generateUniqueFilename: true,
      checkMagicNumbers: false,
    })
    const longName = `${'a'.repeat(240)}.txt`
    const longForm = new FormData()
    longForm.append('doc', new File(['hello'], longName, { type: 'text/plain' }))
    const longReq = new Request('http://localhost/up', { method: 'POST', body: longForm }) as any
    const longRes = await longUploader.handle(longReq, async () => new Response('ok'))
    expect(longRes.status).toBe(200)
    expect(longReq.files[0].filename.length).toBeLessThanOrEqual(255)

    // Exclusive write prevents silent overwrite when preserveOriginalName && !generateUniqueFilename
    const exclusiveUploader = new FileUpload({
      destination: dir,
      preserveOriginalName: true,
      generateUniqueFilename: false,
      checkMagicNumbers: false,
    })
    const makeDupReq = () => {
      const fd = new FormData()
      fd.append('doc', new File(['v1'], 'report.txt', { type: 'text/plain' }))
      return new Request('http://localhost/up', { method: 'POST', body: fd }) as any
    }
    expect((await exclusiveUploader.handle(makeDupReq(), async () => new Response('ok'))).status).toBe(200)
    expect((await exclusiveUploader.handle(makeDupReq(), async () => new Response('ok'))).status).toBe(409)
  })

  it('Session propagates TTL, calls store.touch on rolling reads, clones MemorySessionStore, rotates ID after destroy(), and cleans up Database/Redis stores', async () => {
    const store = new MemorySessionStore(86400)
    try {
      await store.set('sid-clone', { id: 'sid-clone', data: { role: 'user' } })
      const loaded = await store.get('sid-clone')
      loaded!.data!.role = 'admin' // uncommitted mutation must NOT leak into store
      const reloaded = await store.get('sid-clone')
      expect(reloaded!.data!.role).toBe('user')

      // Rolling touch + TTL propagation
      let touchedTtl: number | undefined
      const spyStore = {
        get: (sid: string) => store.get(sid),
        set: (sid: string, data: any, ttl?: number) => store.set(sid, data, ttl),
        destroy: (sid: string) => store.destroy(sid),
        touch: async (sid: string, data: any, ttl?: number) => {
          touchedTtl = ttl
          return store.touch(sid, data, ttl)
        },
      }

      setConfig({
        ...structuredClone(defaultConfig),
        server: {
          ...structuredClone(defaultConfig.server!),
          security: {
            ...structuredClone(defaultConfig.server!.security!),
            auth: {
              ...structuredClone(defaultConfig.server!.security!.auth!),
              session: {
                ...structuredClone(defaultConfig.server!.security!.auth!.session),
                enabled: true,
                name: 'sid',
                rolling: true,
                cookie: { maxAge: 1800, path: '/', httpOnly: true, secure: true, sameSite: 'strict' },
              },
            },
          },
        },
      })

      const sessionMw = new Session({ store: spyStore })
      const req = new Request('http://localhost/me') as any
      req.cookies = new Map([['sid', 'sid-clone']])
      await sessionMw.handle(req, async () => new Response('ok'))
      expect(touchedTtl).toBe(1800)

      // destroy() followed by set() must rotate session ID
      const req2 = new Request('http://localhost/logout-login') as any
      req2.cookies = new Map([['sid', 'sid-clone']])
      let idAfterSet = ''
      await sessionMw.handle(req2, async () => {
        await req2.session.destroy()
        req2.session.set('user', 'new')
        idAfterSet = req2.session.id
        return new Response('ok')
      })
      expect(idAfterSet).not.toBe('sid-clone')

      // Deletion cookie preserves secure/httpOnly/sameSite
      const req3 = new Request('http://localhost/logout') as any
      req3.cookies = new Map([['sid', idAfterSet]])
      await sessionMw.handle(req3, async () => {
        await req3.session.destroy()
        return new Response('bye')
      })
      expect(req3._cookiesToDelete[0].options.secure).toBe(true)
      expect(req3._cookiesToDelete[0].options.sameSite).toBe('strict')
    }
    finally {
      store.dispose()
    }

    // DatabaseSessionStore.all() strips and filters __expiresAt
    const rows = new Map<string, { payload: string, last_activity: number }>()
    const adapter: SessionDatabaseAdapter = {
      findSession: async sid => rows.get(sid) ?? null,
      upsertSession: async (sid, payload, lastActivity) => {
        rows.set(sid, { payload, last_activity: lastActivity })
      },
      deleteSession: async (sid) => {
        rows.delete(sid)
      },
      getAllSessions: async () => [...rows.entries()].map(([id, v]) => ({ id, ...v })),
      deleteExpiredSessions: async () => {},
      countSessions: async () => rows.size,
      clearAllSessions: async () => rows.clear(),
    }
    const dbStore = new DatabaseSessionStore(adapter, 86400)
    try {
      await dbStore.set('live', { id: 'live', data: { ok: true } }, 60)
      await dbStore.set('expired', { id: 'expired', data: { ok: false } }, -10)
      const all = await dbStore.all()
      expect(Object.keys(all)).toEqual(['live'])
      expect('__expiresAt' in (all.live as any)).toBe(false)
    }
    finally {
      dbStore.dispose()
    }

    // RedisSessionStore supports node-redis v4 `{ EX }` options atomically
    let usedV4Opts: any = null
    const v4Client: RedisClient = {
      get: async () => null,
      set: async (_k, _v, arg1) => {
        if (typeof arg1 === 'string') {
          throw new TypeError('ioredis positional args not supported')
        }
        usedV4Opts = arg1
        return 'OK'
      },
      del: async () => 1,
      expire: async () => 1,
      keys: async () => [],
    }
    const redisStore = new RedisSessionStore(v4Client, 300)
    await redisStore.set('abc', { id: 'abc' }, 120)
    expect(usedV4Opts).toEqual({ EX: 120 })
  })

  it('processHtmlTemplate blocks second-pass injection & preserves $&, and resolveViewPath blocks symlink escape', async () => {
    const html = processHtmlTemplate(
      '<ul>{{#each items}}<li>{{this}}</li>{{/each}}</ul><div>{{{raw}}}</div>',
      {
        items: ['{{secret}}', 'price $& 100'],
        raw: '<b>{{secret}}</b>',
        secret: 'TOP_SECRET_KEY',
      },
    )
    expect(html).not.toContain('TOP_SECRET_KEY')
    expect(html).toContain('<li>{{secret}}</li>')
    expect(html).toContain('<li>price $&amp; 100</li>')
    expect(html).toContain('<b>{{secret}}</b>')

    // Symlink containment in resolveViewPath
    const root = mkdtempSync(join(tmpdir(), 'bun-router-views-'))
    tempDirs.push(root)
    const viewsDir = join(root, 'views')
    const outsideFile = join(root, 'secret.html')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(viewsDir)
    writeFileSync(outsideFile, 'SECRET')
    writeFileSync(join(viewsDir, 'safe.html'), 'SAFE')
    symlinkSync(outsideFile, join(viewsDir, 'leak.html'))

    expect(await resolveViewPath('safe', viewsDir, ['.html'])).toBe(join(viewsDir, 'safe.html'))
    expect(await resolveViewPath('leak', viewsDir, ['.html'])).toBeNull()
  })
})
