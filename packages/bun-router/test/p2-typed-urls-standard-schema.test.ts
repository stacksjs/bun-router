import type { StandardSchemaV1 } from '../src/typed'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Router } from '../src/router'
import {
  createTypedClient,
  createTypedRouter,
  defineEndpoint,
  isStandardSchema,
  TypedClientError,
  typedJson,
} from '../src/typed'
import {
  clearNamedRoutes,
  hasValidSignature,
  registerNamedRoute,
  signedUrl,
  temporarySignedUrl,
  url,
} from '../src/url'

function createMockStandardSchema<TIn, TOut>(
  validateFn: (value: unknown) => { value: TOut, issues?: undefined } | { issues: Array<{ message: string, path?: string[] }> },
): StandardSchemaV1<TIn, TOut> {
  return {
    '~standard': {
      version: 1,
      vendor: 'mock-standard-schema',
      validate: validateFn,
    },
  }
}

describe('P2-6: Standard Schema v1, TypedResponse, TypedRouter/Client & Signed URLs', () => {
  describe('TypedRouter on native Router with options, prefix, merge, head & options', () => {
    it('applies name, middleware, and rateLimit options directly onto native Router without crashing', async () => {
      clearNamedRoutes()
      const router = new Router()
      const mwLog: string[] = []

      const authHeaderMw = async (req: any, next: any) => {
        mwLog.push('auth')
        if (req.headers.get('x-auth') !== 'secret') {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        return next()
      }

      createTypedRouter(router)
        .get('/secret/{id}', req => typedJson({ id: req.params.id, ok: true }, 200, { 'x-custom': 'yes' }), {
          name: 'secret.show',
          middleware: authHeaderMw,
          rateLimit: { max: 2, window: 'minute' },
        })

      expect(url('secret.show', { id: 7 })).toBe('/secret/7')

      // Missing auth header -> 401 from route middleware
      const unauth = await router.handleRequest(new Request('http://localhost/secret/7'))
      expect(unauth.status).toBe(401)

      // Authorized requests succeed up to rateLimit max (2)
      const ok1 = await router.handleRequest(new Request('http://localhost/secret/7', {
        headers: { 'x-auth': 'secret', 'x-forwarded-for': '10.0.0.1' },
      }))
      expect(ok1.status).toBe(200)
      expect(ok1.headers.get('x-custom')).toBe('yes')
      expect(await ok1.json()).toEqual({ id: '7', ok: true })

      const ok2 = await router.handleRequest(new Request('http://localhost/secret/7', {
        headers: { 'x-auth': 'secret', 'x-forwarded-for': '10.0.0.1' },
      }))
      expect(ok2.status).toBe(200)

      // 3rd request hits inline rate limit -> 429 with Retry-After
      const limited = await router.handleRequest(new Request('http://localhost/secret/7', {
        headers: { 'x-auth': 'secret', 'x-forwarded-for': '10.0.0.1' },
      }))
      expect(limited.status).toBe(429)
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
      expect(mwLog.length).toBeGreaterThanOrEqual(3)
    })

    it('supports prefix() and merge() across separate Router instances', async () => {
      const mainRouter = new Router()
      const billingRouter = new Router()

      const billingApi = createTypedRouter(billingRouter)
        .prefix('/v1/billing')
        .get('/invoices/{id}', req => ({ invoiceId: req.params.id }))

      const mainApi = createTypedRouter(mainRouter)
        .prefix('/v1')
        .get('/health', () => ({ status: 'ok' }))
        .merge(billingApi)

      void mainApi

      const healthRes = await mainRouter.handleRequest(new Request('http://localhost/v1/health'))
      expect(healthRes.status).toBe(200)
      expect(await healthRes.json()).toEqual({ status: 'ok' })

      const invRes = await mainRouter.handleRequest(new Request('http://localhost/v1/billing/invoices/99'))
      expect(invRes.status).toBe(200)
      expect(await invRes.json()).toEqual({ invoiceId: '99' })
    })
  })

  describe('Standard Schema v1 endpoints', () => {
    it('detects Standard Schema v1 via isStandardSchema()', () => {
      const valid = createMockStandardSchema<{ name: string }, { name: string }>(v => ({ value: v as any }))
      expect(isStandardSchema(valid)).toBe(true)
      expect(isStandardSchema({})).toBe(false)
      expect(isStandardSchema(null)).toBe(false)
    })

    it('validates & transforms payload at runtime and returns 422 on failure', async () => {
      const router = new Router()
      const createProjectSchema = createMockStandardSchema<
        { name: string, budget: string | number },
        { name: string, budget: number }
      >((raw) => {
        if (!raw || typeof raw !== 'object') {
          return { issues: [{ message: 'Expected object' }] }
        }
        const obj = raw as Record<string, unknown>
        if (typeof obj.name !== 'string' || obj.name.trim().length < 2) {
          return { issues: [{ message: 'Name must be at least 2 chars', path: ['name'] }] }
        }
        const budget = Number(obj.budget)
        if (!Number.isFinite(budget) || budget < 0) {
          return { issues: [{ message: 'Budget must be a non-negative number', path: ['budget'] }] }
        }
        return { value: { name: obj.name.trim(), budget } }
      })

      const createProject = defineEndpoint({
        input: createProjectSchema,
        handle: (_req, data) => typedJson({ id: 42, ...data }, 201, { 'x-created': 'true' }),
      })

      createTypedRouter(router).post('/projects', createProject)

      // Invalid payload -> 422 with issues
      const bad = await router.handleRequest(new Request('http://localhost/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x', budget: -5 }),
      }))
      expect(bad.status).toBe(422)
      const badJson = await bad.json() as any
      expect(badJson.error).toBe('Validation failed')
      expect(badJson.issues[0].path).toEqual(['name'])

      // Valid payload -> transformed value handed to handler, 201 TypedResponse returned
      const good = await router.handleRequest(new Request('http://localhost/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '  Apollo  ', budget: '1500' }),
      }))
      expect(good.status).toBe(201)
      expect(good.headers.get('x-created')).toBe('true')
      expect(await good.json()).toEqual({ id: 42, name: 'Apollo', budget: 1500 })
    })
  })

  describe('TypedClient upgrades against live server', () => {
    let server: any
    let port = 0
    let api: any

    beforeAll(async () => {
      const router = new Router()
      api = createTypedRouter(router)
        .head('/ping', () => new Response(null, { status: 200, headers: { 'x-pong': '1' } }))
        .options('/items', () => typedJson({ allow: ['GET', 'POST'] }))
        .get('/tags', (req) => {
          const params = new URL(req.url).searchParams
          return { tags: params.getAll('tag') }
        })
        .get('/files/*', req => ({ path: req.params.wildcard }))
        .get('/binary', () => new Response(new Uint8Array([0x89, 0x50, 0x4E, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }))
        .get('/slow', async () => {
          await Bun.sleep(150)
          return { done: true }
        })
        .delete('/items/{id}', async req => ({
          id: req.params.id,
          reason: ((await req.json()) as any).reason,
        }))

      server = await router.serve({ port: 0, hostname: '127.0.0.1' })
      port = Number(server.port)
    })

    afterAll(() => {
      server?.stop?.()
    })

    it('supports head(), options(), delete() with body, array query params, and wildcard params', async () => {
      const client = createTypedClient<typeof api>({ baseUrl: `http://127.0.0.1:${port}` })

      const headHeaders = await client.head('/ping')
      expect(headHeaders.get('x-pong')).toBe('1')

      const optsRes = await client.options('/items')
      expect(optsRes).toEqual({ allow: ['GET', 'POST'] })

      const delRes = await client.delete('/items/{id}', {
        params: { id: '5' },
        body: { reason: 'duplicate' },
      })
      expect(delRes).toEqual({ id: '5', reason: 'duplicate' })

      const tagsRes = await client.get('/tags', { query: { tag: ['bun', 'router', 'fast'] } })
      expect(tagsRes).toEqual({ tags: ['bun', 'router', 'fast'] })

      const fileRes = await client.get('/files/*', { params: { wildcard: 'docs/v1/readme file.md' } })
      expect(fileRes).toEqual({ path: 'docs/v1/readme file.md' })
    })

    it('decodes binary responses as ArrayBuffer without corrupting bytes', async () => {
      const client = createTypedClient<typeof api>({ baseUrl: `http://127.0.0.1:${port}` })
      const buf = await client.get('/binary') as unknown as ArrayBuffer
      expect(buf).toBeInstanceOf(ArrayBuffer)
      expect(Array.from(new Uint8Array(buf))).toEqual([0x89, 0x50, 0x4E, 0x47])
    })

    it('runs onRequest / onResponse interceptors and enforces timeout', async () => {
      const events: string[] = []
      const client = createTypedClient<typeof api>({
        baseUrl: `http://127.0.0.1:${port}`,
        onRequest: (u, init) => {
          events.push(`req:${init.method}:${new URL(u).pathname}`)
          return init
        },
        onResponse: (res) => {
          events.push(`res:${res.status}`)
        },
      })

      await client.options('/items')
      expect(events).toEqual(['req:OPTIONS:/items', 'res:200'])

      // Timeout aborts slow request
      await expect(client.get('/slow', { timeout: 30 })).rejects.toThrow()
    })

    it('uses error field as detail fallback in TypedClientError', () => {
      const res = new Response(null, { status: 400, statusText: 'Bad Request' })
      const err = new TypedClientError(res, { error: 'Invalid token' })
      expect(err.message).toBe('400 Invalid token')
    })
  })

  describe('url() upgrades and HMAC-SHA256 signed URLs', () => {
    beforeAll(() => {
      clearNamedRoutes()
      registerNamedRoute('colon.user', '/users/:id/:tab?')
      registerNamedRoute('wild.files', '/files/*')
      registerNamedRoute('invoices.download', '/invoices/{id}/download')
      registerNamedRoute('posts.opt', '/posts/{slug?}')
    })

    it('supports :param, :param?, *, and skips undefined param values', () => {
      expect(url('colon.user', { id: 42 })).toBe('/users/42')
      expect(url('colon.user', { id: 42, tab: 'settings' })).toBe('/users/42/settings')
      expect(url('colon.user', { id: 42, tab: undefined, extra: undefined })).toBe('/users/42')
      expect(url('wild.files', { '*': 'a/b/c d.pdf' })).toBe('/files/a/b/c%20d.pdf')
      expect(url('posts.opt', { slug: undefined })).toBe('/posts')
    })

    it('generates and verifies permanent & temporary signed URLs with tamper and expiry checks', () => {
      const secret = 'super-secret-signing-key-256'

      // Absolute signed URL
      const absLink = signedUrl('invoices.download', { id: 101, format: 'pdf' }, {
        secret,
        absolute: true,
        base: 'https://billing.example.com',
      })
      expect(absLink).toContain('https://billing.example.com/invoices/101/download?')
      expect(absLink).toContain('signature=')
      expect(hasValidSignature(absLink, secret)).toBe(true)
      expect(hasValidSignature(new Request(absLink), secret)).toBe(true)

      // Tampering with query param, path, host, or secret invalidates signature
      expect(hasValidSignature(absLink.replace('format=pdf', 'format=csv'), secret)).toBe(false)
      expect(hasValidSignature(absLink.replace('/101/', '/102/'), secret)).toBe(false)
      expect(hasValidSignature(absLink.replace('billing.example.com', 'evil.example.com'), secret)).toBe(false)
      expect(hasValidSignature(absLink, 'wrong-secret')).toBe(false)

      // Relative signed URL
      const relLink = signedUrl('invoices.download', { id: 55 }, { secret })
      expect(relLink.startsWith('/invoices/55/download?signature=')).toBe(true)
      expect(hasValidSignature(relLink, secret)).toBe(true)
      expect(hasValidSignature(new Request(`https://any-host.test${relLink}`), secret, { relative: true })).toBe(true)
      expect(hasValidSignature(new Request(`https://any-host.test${relLink}`), secret, { relative: false })).toBe(false)

      // Temporary signed URL with expiration check
      const nowMs = 1_700_000_000_000
      const expDate = new Date(nowMs + 60_000)
      const tempLink = temporarySignedUrl('invoices.download', expDate, { id: 8 }, {
        secret,
        absolute: true,
        base: 'https://app.test',
      })
      expect(hasValidSignature(tempLink, secret, { now: nowMs + 30_000 })).toBe(true)
      expect(hasValidSignature(tempLink, secret, { now: nowMs + 61_000 })).toBe(false)

      // Extra ignored query params (e.g. utm_source) allowed when listed in ignoreQuery
      expect(hasValidSignature(`${absLink}&utm_source=email`, secret)).toBe(false)
      expect(hasValidSignature(`${absLink}&utm_source=email`, secret, { ignoreQuery: ['utm_source'] })).toBe(true)

      // Reserved signature param collision rejected
      expect(() => signedUrl('invoices.download', { id: 1, signature: 'forged' }, { secret })).toThrow(/reserved signature/)
    })
  })
})
