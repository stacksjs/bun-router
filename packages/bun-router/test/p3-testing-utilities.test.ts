import { describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { ModelNotFoundError } from '../src/model-binding'
import { Router } from '../src/router'
import {
  AuthTester,
  benchmarkTests,
  constraintHelpers,
  createFileUploadTester,
  createJWTTester,
  createLoadTester,
  createMockRequest,
  createMockServerWebSocket,
  createModelBindingTester,
  createSessionTester,
  createTestClient,
  createTestResponse,
  createWebSocketTester,
  fileUploadAssertions,
  fileUploadMocks,
  fileUploadScenarios,
  FileValidationTester,
  memoryTests,
  modelMocks,
  routeModelHelpers,
  stressTests,
  testMiddleware,
  testMiddlewareChain,
  testRequest,
  wsTestScenarios,
  wsTestUtils,
} from '../src/testing'

describe('P3-14: Testing utilities hardening', () => {
  it('TestClient does not double-execute matched {param} routes on 404, honors timeout/followRedirects/validateStatus, and preserves headers in withConfig', async () => {
    const router = new Router()
    let hitCount = 0
    router.get('/items/{id}', (req) => {
      hitCount++
      return new Response(`Missing item ${req.params.id}`, { status: 404 })
    })
    router.get('/old', () => new Response(null, { status: 302, headers: { Location: '/new' } }))
    router.get('/new', req => new Response(JSON.stringify({ x: req.headers.get('x-custom') }), {
      headers: { 'Content-Type': 'application/json' },
    }))
    router.get('/slow', async () => {
      await Bun.sleep(60)
      return new Response('slow')
    })

    const client = createTestClient(router).setDefaultHeaders({ 'x-custom': 'kept' })

    // 1. Legitimate 404 from matched {param} route must run handler ONCE
    const notFound = await client.get('/items/42')
    notFound.expectStatus(404)
    expect(hitCount).toBe(1)

    // 2. withConfig preserves mutated defaultHeaders
    const configured = client.withConfig({ followRedirects: true })
    const redirected = await configured.get('/old')
    redirected.expectStatus(200).expectJson({ x: 'kept' })
    expect(redirected.redirected).toBe(true)

    // 3. Default followRedirects: false preserves 302 for expectRedirect()
    const rawRedirect = await client.get('/old')
    rawRedirect.expectRedirect('/new')

    // 4. Explicit validateStatus rejects non-matching status
    const strictClient = client.withConfig({ validateStatus: s => s === 200 })
    await expect(strictClient.get('/items/99')).rejects.toThrow('status code 404')

    // 5. Per-request options.timeout aborts slow route without unhandled rejection
    await expect(client.get('/slow', { timeout: 15 })).rejects.toThrow('timed out')
    await Bun.sleep(70)
  })

  it('TestRequestBuilder uses single discriminated body mode (form-urlencoded, JSON strings, raw/falsy, multipart FormData) and syncs cookies', async () => {
    // 1. Form-urlencoded serializes as URLSearchParams, NOT JSON
    const formReq = testRequest.post('/login')
      .form({ email: 'a@b.com', remember: true })
      .build()
    expect(formReq.headers.get('content-type')).toContain('application/x-www-form-urlencoded')
    expect(await formReq.text()).toBe('email=a%40b.com&remember=true')

    // 2. Pre-serialized JSON string is NOT double-stringified
    const jsonStrReq = createMockRequest('POST', '/raw-json', {
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
    })
    expect(await jsonStrReq.text()).toBe('{"ok":true}')
    expect(jsonStrReq.jsonBody).toEqual({ ok: true })

    // 3. Falsy primitive bodies are preserved
    const zeroReq = createMockRequest('POST', '/zero', { body: 0 })
    expect(await zeroReq.text()).toBe('0')

    // 4. .files() builds a real FormData payload with valid multipart boundary & sanitized path
    const uploadReq = testRequest.post('/upload')
      .files([{ fieldName: 'doc', filename: '../../evil.txt', content: 'hello', mimetype: 'text/plain' }])
      .build()
    expect(uploadReq.headers.get('content-type')).toContain('multipart/form-data; boundary=')
    expect(uploadReq.files?.[0].path).toBe('/tmp/test-uploads/evil.txt')
    const parsedForm = await uploadReq.formData()
    const uploaded = parsedForm.get('doc') as File
    expect(uploaded).toBeInstanceOf(File)
    expect(await uploaded.text()).toBe('hello')

    // 5. Cookies stay synchronized between req.cookies and Cookie header
    const cookieReq = testRequest.get('/me', { headers: { Cookie: 'a=1' } })
      .cookies({ b: '2' })
      .build()
    expect(cookieReq.headers.get('cookie')).toContain('a=1')
    expect(cookieReq.headers.get('cookie')).toContain('b=2')
    expect(cookieReq.cookies.get('b')).toBe('2')
  })

  it('TestResponseWrapper clones original response, evaluates asymmetricMatch & all array elements & primitives, partial nested JSON, and header/cookie helpers', async () => {
    const raw = new Response(
      JSON.stringify({
        id: 7,
        user: { name: 'Ada', role: 'admin', extra: true },
        items: [{ score: 10 }, { score: 'not-a-number' }],
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Request-Id': 'req-12345',
          'Set-Cookie': 'sid=abc; HttpOnly; Secure; SameSite=Strict; Path=/',
        },
      },
    )

    const wrapped = await createTestResponse(raw)
    // Original Response remains readable because createTestResponse cloned it
    expect(raw.bodyUsed).toBe(false)
    expect(JSON.parse(await raw.text()).id).toBe(7)

    // Nested partial JSON containment works
    wrapped.expectJsonContains({ user: { name: 'Ada' } })
    wrapped.expectHeaderMatches('x-request-id', /^req-\d+$/)
    wrapped.expectCookieAttributes('sid', { httpOnly: true, secure: true, sameSite: 'Strict', path: '/' })

    // expectJsonStructure evaluates asymmetric matchers AND every element in arrays AND primitive equality
    expect(() => wrapped.expectJsonStructure({ id: expect.any(String) })).toThrow()
    expect(() => wrapped.expectJsonStructure({ id: 999 })).toThrow()
    expect(() => wrapped.expectJsonStructure({ items: [{ score: expect.any(Number) }] })).toThrow()
    expect(() => wrapped.expectJsonStructure({ toString: expect.any(Function) })).toThrow()
    wrapped.expectJsonStructure({ id: expect.any(Number), user: { name: 'Ada' } })
  })

  it('AuthTester, JWTTester, and SessionTester handle real RS256, UTF-8 BasicAuth, maxAge:0, and full unauthenticated cleanup', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })

    // Real RS256 signing & verification (not HMAC!)
    const signer = createJWTTester({ secret: privateKey, algorithm: 'RS256' })
    const verifier = createJWTTester({ secret: publicKey, algorithm: 'RS256' })
    const token = signer.generateToken({ sub: 'u1' })
    const decoded = signer.decodeToken(token)
    expect(decoded.header.alg).toBe('RS256')
    expect(verifier.verifyToken(token)?.sub).toBe('u1')

    // UTF-8 BasicAuth + cookie sync + unauthenticated clears X-API-Key & Cookie
    const authTester = new AuthTester()
      .withBasicAuth('üser', 'päss🔑')
      .withApiKey('secret-key')
      .withApiKey('custom-key', 'X-Custom-Key')
      .withAuthCookies({ session: 's1' })

    const authedReq = authTester.getRequest()
    expect(authedReq.headers.get('cookie')).toContain('session=s1')
    expect(authedReq.headers.get('authorization')).toStartWith('Basic ')
    authTester.unauthenticated()
    expect(authedReq.headers.get('authorization')).toBeNull()
    expect(authedReq.headers.get('x-api-key')).toBeNull()
    expect(authedReq.headers.get('x-custom-key')).toBeNull()
    expect(authedReq.headers.get('cookie')).toBeNull()

    // SessionTester honors maxAge: 0
    const session = createSessionTester({ maxAge: 0 }).createSession()
    expect(session.cookie).toContain('Max-Age=0')
  })

  it('ModelBindingTester honors routeKey/constraints/params, throws ModelNotFoundError, aligns req.models, and fails closed on belongsTo', async () => {
    class SlugPost {
      static async where(cond: Record<string, any>) {
        if (cond.slug === 'hello')
          return [{ id: 1, slug: 'hello', published: true, userId: 10 }]
        return []
      }
    }

    const tester = createModelBindingTester()
      .withModel(SlugPost)
      .withRouteKey('slug')
      .withParams({ slug: 'hello' })
      .withConstraints({ published: true })

    const resolved = await tester.testResolution()
    expect(resolved.slug).toBe('hello')

    // Constraint mismatch throws ModelNotFoundError
    const failingTester = createModelBindingTester()
      .withModel(SlugPost)
      .withRouteKey('slug')
      .withConstraints({ published: false })
    await expect(failingTester.testResolution('hello')).rejects.toBeInstanceOf(ModelNotFoundError)
    await failingTester.testNotFound('hello')

    // belongsTo fails closed on undefined === undefined
    const check = constraintHelpers.belongsTo('userId')
    const reqNoId = createMockRequest('GET', '/', { user: {} as any })
    expect(await check({}, reqNoId)).toBe(false)
    expect(await check({ userId: 5 }, createMockRequest('GET', '/', { user: { id: 5 } }))).toBe(true)

    // routeModelHelpers populates canonical req.models
    const routeReq = await routeModelHelpers.testRoute('/users/1', { user: '1' }, { user: { id: 1 } })
    expect(routeReq.models?.user).toEqual({ id: 1 })

    const userTester = createModelBindingTester().withModel(modelMocks.User)
    await userTester.testNotFound('not-found')
  })

  it('LoadTester counts HTTP 500s as failures and computes percentiles; benchmarks/memory/rampUp work cleanly', async () => {
    const router = new Router()
    let n = 0
    router.get('/flaky', () => {
      n++
      return new Response(n % 2 === 0 ? 'err' : 'ok', { status: n % 2 === 0 ? 500 : 200 })
    })
    router.get('/ok', () => new Response('ok', { status: 200 }))

    const client = createTestClient(router)
    const loadResult = await createLoadTester(client, { duration: 1000, concurrency: 2, maxRequests: 6 }).run('/flaky')
    expect(loadResult.totalRequests).toBe(6)
    expect(loadResult.successfulRequests).toBe(3)
    expect(loadResult.failedRequests).toBe(3)
    expect(loadResult.errors.some(e => e.error === 'HTTP 500')).toBe(true)
    expect(loadResult.p95).toBeGreaterThanOrEqual(0)

    const bench = await benchmarkTests.routeHandler(async req => new Response(req.url), 10)
    expect(bench.p50).toBeGreaterThanOrEqual(0)
    expect(bench.p99).toBeGreaterThanOrEqual(bench.p50)

    const matchBench = await benchmarkTests.routeMatching(
      [{ path: '/v1.0/users/{id}', handler: () => {} }],
      ['/v1.0/users/42', '/v1X0/users/42'],
      10,
    )
    expect(matchBench.matchRate).toBe(0.5)

    // memoryTests runs fn exactly `iterations` times (not 2x)
    let memRuns = 0
    const memRes = await memoryTests.measureMemoryUsage(() => ++memRuns, 5)
    expect(memRuns).toBe(5)
    expect(memRes.results.length).toBe(5)

    // rampUpTest reaches exact endConcurrency
    const ramp = await stressTests.rampUpTest(client, '/ok', {
      startConcurrency: 1,
      endConcurrency: 4,
      rampUpTime: 10,
      testDuration: 20,
    })
    expect(ramp[0].concurrency).toBe(1)
    expect(ramp[ramp.length - 1].concurrency).toBe(4)
  })

  it('FileUploadTester sanitizes stored paths, validates empty/dot/CRLF filenames, compares buffers by byte, and supports configurable sizeInMB', () => {
    const tester = createFileUploadTester().addFile({
      fieldName: 'doc',
      filename: '../../../etc/passwd',
      content: new Uint8Array([1, 2, 3]),
      mimetype: 'text/plain',
    })
    const [file] = tester.getFiles()
    expect(file.path).toBe('/tmp/test-uploads/passwd')
    expect(file.originalName).toBe('../../../etc/passwd')
    expect(FileValidationTester.testFilename(file)).toBe(false)

    // Reject empty, ".", and CRLF filenames
    expect(FileValidationTester.testFilename({ ...file, originalName: '' })).toBe(false)
    expect(FileValidationTester.testFilename({ ...file, originalName: '.' })).toBe(false)
    expect(FileValidationTester.testFilename({ ...file, originalName: 'a\r\nb.txt' })).toBe(false)
    expect(FileValidationTester.testFilename({ ...file, originalName: 'clean.txt' })).toBe(true)

    // Configurable fileSizeExceeded (1MB instead of forcing 50MB)
    const smallExceeded = fileUploadScenarios.fileSizeExceeded(1)
    expect(smallExceeded.getFiles()[0].size).toBe(1024 * 1024)

    // Byte-level ArrayBuffer comparison in fileMatches
    const expectedBuf = new Uint8Array([1, 2, 3]).buffer
    fileUploadAssertions.fileMatches(file, { buffer: expectedBuf })

    // Isolated storageService mocks per access
    const s1 = fileUploadMocks.storageService
    const s2 = fileUploadMocks.storageService
    expect(s1).not.toBe(s2)
  })

  it('MiddlewareTester supports { handle } class instances, clears stale errors, and guards double next()', async () => {
    class ClassMw {
      async handle(_req: any, next: any) {
        const res = await next()
        return new Response(`wrapped:${await res.text()}`)
      }
    }

    const tester = testMiddleware(new ClassMw())
    const r1 = await tester.execute()
    expect(await r1?.text()).toBe('wrapped:Next called')
    expect(tester.getContext().response).toBe(r1 ?? undefined)

    // Stale error is cleared on subsequent successful execution
    let shouldFail = true
    const flakyTester = testMiddleware(async (_req, next) => {
      if (shouldFail)
        throw new Error('boom')
      return await next()
    })
    await expect(flakyTester.execute()).rejects.toThrow('boom')
    flakyTester.expectError('boom')
    shouldFail = false
    await flakyTester.execute()
    expect(flakyTester.getContext().error).toBeUndefined()

    // Double next() throws in MiddlewareChainTester
    const doubleNextChain = testMiddlewareChain([
      async (_req, next) => {
        await next()
        return await next()
      },
    ])
    await expect(doubleNextChain.execute()).rejects.toThrow('next() called multiple times')
  })

  it('WebSocketTester records received & topic-published messages, snapshots listeners during emit, and honors withPacketLoss(0)', () => {
    const ws = createWebSocketTester().connect()
    const calls: string[] = []
    const h1 = () => {
      calls.push('h1')
      ws.off('message', h1)
    }
    const h2 = () => {
      calls.push('h2')
    }
    ws.on('message', h1).on('message', h2)
    ws.receive('hello')
    expect(calls).toEqual(['h1', 'h2'])
    expect(ws.getReceivedMessages().length).toBe(1)
    expect(ws.getReceivedMessages()[0].data).toBe('hello')

    // Topic-keyed publish tracking
    const serverWs = createMockServerWebSocket()
    serverWs.publish('room:a', 'msg1')
    serverWs.publish('room:b', 'msg2')
    expect(serverWs.getPublishedMessages('room:a').length).toBe(1)
    expect(serverWs.getPublishedMessages('room:a')[0].data).toBe('msg1')
    expect(serverWs.getPublishedMessages().length).toBe(2)

    // withPacketLoss(0) never drops
    const lossless = wsTestUtils.withPacketLoss(createWebSocketTester().connect(), 0)
    for (let i = 0; i < 20; i++) {
      lossless.send(`m${i}`)
    }
    expect(lossless.getSentMessages().length).toBe(20)

    // connectionTimeout timer is unref'd (just verify it returns a tester cleanly)
    const timeoutTester = wsTestScenarios.connectionTimeout()
    expect(timeoutTester).toBeDefined()
  })
})
