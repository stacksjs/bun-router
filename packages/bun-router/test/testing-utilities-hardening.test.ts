import { describe, expect, it } from 'bun:test'
import { Router } from '../src/router'
import {
  createAuthTester,
  createFileUploadTester,
  createJWTTester,
  createLoadTester,
  createMockServerWebSocket,
  createModelBindingTester,
  createTestClient,
  createTestResponse,
  createWebSocketTester,
  fileUploadAssertions,
  FileValidationTester,
  modelMocks,
  spyOnMiddleware,
  testMiddlewareChain,
  testRequest,
  wsAssertions,
} from '../src/testing'

describe('Testing Utilities hardening', () => {
  it('AuthTester preserves Request.prototype methods and JWTTester signs real base64url HMAC JWTs', () => {
    const jwt = createJWTTester({ secret: 'super-secret', algorithm: 'HS256' })
    const token = jwt.generateToken({ sub: 'u1', name: 'Alice+Bob/Test' })
    expect(token).not.toContain('+')
    expect(token).not.toContain('/')
    expect(token).not.toContain('=')
    expect(jwt.decodeToken(token).payload.name).toBe('Alice+Bob/Test')

    const req = createAuthTester()
      .withJWT(token)
      .withApiKey('k-123')
      .withBasicAuth('alice', 'p:w')
      .getRequest()

    expect(req instanceof Request).toBe(true)
    expect(typeof req.clone).toBe('function')
    expect(req.method).toBe('GET')
    expect(req.headers.get('X-API-Key')).toBe('k-123')
  })

  it('TestRequestBuilder preserves Uint8Array bytes, csrfToken, urlencoded form body, GET without body, and null-proto query', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47])
    const postReq = testRequest
      .post('/upload')
      .files([{ fieldName: 'img', filename: 'a.png', content: bytes, mimetype: 'image/png' }])
      .csrf('csrf-xyz')
      .build()

    expect(postReq.csrfToken).toBe('csrf-xyz')
    expect(postReq.files![0].size).toBe(4)
    expect(Array.from(new Uint8Array(postReq.files![0].buffer!))).toEqual([0x89, 0x50, 0x4E, 0x47])

    const formReq = testRequest
      .post('/submit')
      .form({ a: '1', b: 'hello world' })
      .build()
    expect(await formReq.text()).toBe('a=1&b=hello+world')

    // GET request with query params including __proto__ does not throw or pollute
    const getReq = testRequest.get('/items?__proto__=polluted&tag=a&tag=b', { body: { ignored: true } }).build()
    expect(getReq.method).toBe('GET')
    expect(Object.getPrototypeOf(getReq.query)).toBeNull()
    expect(getReq.query.tag).toEqual(['a', 'b'])
  })

  it('TestClient delegates to real Router.handleRequest supporting canonical {param} routes and TestResponseWrapper parses Set-Cookie & key-order-independent JSON', async () => {
    const router = new Router()
    router.get('/projects/{id}', async (req) => {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', 'session=abc==def; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/')
      headers.append('Set-Cookie', 'theme=dark; Path=/')
      return new Response(JSON.stringify({ b: 2, a: req.params.id }), { status: 200, headers })
    })

    const client = createTestClient(router)
    const res = await client.get('/projects/p-42')
    res
      .expectStatus(200)
      .expectJson({ a: 'p-42', b: 2 }) // different key order!
      .expectCookie('session', 'abc==def') // preserves '=' and ignores Expires comma!
      .expectCookie('theme', 'dark')

    // Direct createTestResponse also handles multiple Set-Cookie headers
    const rawHeaders = new Headers()
    rawHeaders.append('Set-Cookie', 'token=x=y=z; HttpOnly')
    const wrapped = await createTestResponse(new Response('ok', { headers: rawHeaders }))
    wrapped.expectCookie('token', 'x=y=z')
  })

  it('LoadTester accurately enforces concurrency limit and awaits all in-flight requests', async () => {
    let active = 0
    let peakActive = 0
    let completed = 0

    const router = new Router()
    router.get('/slow', async () => {
      active++
      peakActive = Math.max(peakActive, active)
      await Bun.sleep(10)
      active--
      completed++
      return new Response('ok')
    })

    const client = createTestClient(router)
    const tester = createLoadTester(client, { duration: 1000, concurrency: 2, maxRequests: 6 })
    const summary = await tester.run('/slow')

    expect(summary.totalRequests).toBe(6)
    expect(summary.successfulRequests).toBe(6)
    expect(completed).toBe(6)
    expect(peakActive).toBeLessThanOrEqual(2)
  })

  it('MiddlewareChainTester tracks real short-circuit order, spyOnMiddleware fires, ModelBindingTester uses find(), FileUploadTester handles Uint8Array/SVG/hasFiles(0)', async () => {
    const mw1 = spyOnMiddleware(async (_req, next) => await next())
    const mw2 = spyOnMiddleware(async () => new Response('blocked', { status: 403 }))
    const mw3 = spyOnMiddleware(async (_req, next) => await next())

    const chain = testMiddlewareChain([mw1, mw2, mw3])
    const res = await chain.execute()
    expect(res?.status).toBe(403)
    expect(chain.getExecutionOrder()).toEqual([0, 1]) // mw3 never ran!
    expect(mw1).toHaveBeenCalledTimes(1)
    expect(mw2).toHaveBeenCalledTimes(1)
    expect(mw3).toHaveBeenCalledTimes(0)

    // ModelBindingTester calls ModelClass.find() and properly tests not-found
    const modelTester = createModelBindingTester().withModel(modelMocks.User)
    const foundUser = await modelTester.testResolution('42')
    expect(foundUser.id).toBe(42)
    await modelTester.testNotFound('not-found')

    // FileUploadTester Uint8Array, extensionless filename, SVG default exclusion, hasFiles(req, 0)
    const uploadReq = createFileUploadTester().getRequest()
    fileUploadAssertions.hasFiles(uploadReq, 0)

    const tester = createFileUploadTester().addFile({
      fieldName: 'bin',
      filename: 'README',
      content: new Uint8Array([1, 2, 3]),
    })
    const uploaded = tester.getFiles()[0]
    expect(uploaded.size).toBe(3)
    expect(FileValidationTester.testFileExtension(uploaded, ['readme'])).toBe(false)
    expect(FileValidationTester.testImageFile({ ...uploaded, mimetype: 'image/svg+xml' })).toBe(false)
    expect(FileValidationTester.testImageFile({ ...uploaded, mimetype: 'image/svg+xml' }, true)).toBe(true)
  })

  it('WebSocketTester exposes live client getters, MockServerWebSocket works out of the box with topic tracking, and binary messageSent checks bytes', () => {
    const wsTester = createWebSocketTester()
    const client = wsTester.getTestClient()
    expect(client.isConnected).toBe(false)

    wsTester.connect()
    expect(client.isConnected).toBe(true)
    expect(client.readyState).toBe(1)

    client.send(new Uint8Array([10, 20, 30]))
    expect(client.messages.length).toBe(1)
    wsAssertions.messageSent(wsTester, new Uint8Array([10, 20, 30]))

    const mockWs = createMockServerWebSocket({ userId: 7 })
    expect(mockWs.readyState).toBe(1)
    mockWs.send('hello')
    mockWs.subscribe('news')
    expect(mockWs.isSubscribed('news')).toBe(true)
    expect(mockWs.isSubscribed('other')).toBe(false)
    mockWs.unsubscribe('news')
    expect(mockWs.isSubscribed('news')).toBe(false)
  })
})
