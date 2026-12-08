import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearHotModuleCache,
  createHotReloadMiddleware,
  DevelopmentTools,
  HotReloadHelpers,
  HotReloadManager,
  PerformanceProfiler,
  RouteDebugger,
  RouteInspectionHelpers,
  RouteInspector,
  TypeScriptUtilities,
} from '../src/development'
import {
  createPerformanceProfilingMiddleware,
  getPerformanceProfiler,
  initializePerformanceProfiler,
} from '../src/development/performance-profiler'
import { getRouteDebugger, initializeRouteDebugger } from '../src/development/route-debugger'
import { getRouteInspector, initializeRouteInspector } from '../src/development/route-inspector'

const tempDir = mkdtempSync(join(tmpdir(), 'bun-router-p3-13-'))

afterAll(() => {
  clearHotModuleCache()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('P3-13: Development tools hardening', () => {
  it('hot-reload caches hot handlers/middleware by mtimeMs and reloads only when file mtime changes', async () => {
    const handlerFile = join(tempDir, 'hot-handler.ts')
    writeFileSync(
      handlerFile,
      `let count = 0
export default function handler() {
  count++
  return new Response(JSON.stringify({ version: 1, count }), {
    headers: { 'Content-Type': 'application/json' },
  })
}
`,
    )

    const hotHandler = HotReloadHelpers.createHotHandler(handlerFile)
    const r1 = await (await hotHandler(new Request('http://localhost/test'))).json()
    const r2 = await (await hotHandler(new Request('http://localhost/test'))).json()

    // Same module instance reused (count increments from 1 -> 2 instead of re-importing fresh every request)
    expect(r1).toEqual({ version: 1, count: 1 })
    expect(r2).toEqual({ version: 1, count: 2 })

    // Update file and bump mtime so hot reload actually re-imports the new version
    writeFileSync(
      handlerFile,
      `let count = 0
export default function handler() {
  count++
  return new Response(JSON.stringify({ version: 2, count }), {
    headers: { 'Content-Type': 'application/json' },
  })
}
`,
    )
    const futureTime = new Date(Date.now() + 5000)
    utimesSync(handlerFile, futureTime, futureTime)

    const r3 = await (await hotHandler(new Request('http://localhost/test'))).json()
    expect(r3).toEqual({ version: 2, count: 1 })
  })

  it('HotReloadManager guards prototype keys in preserveState/restoreState and queues reloads', async () => {
    const reloads: string[][] = []
    let releaseFirst!: () => void
    const firstReloadBarrier = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const manager = new HotReloadManager({
      enabled: false,
      debounceMs: 5,
      preserveState: true,
      onReload: async (files) => {
        reloads.push([...files])
        if (reloads.length === 1) {
          await firstReloadBarrier
        }
      },
    })

    // Prototype keys must not leak or pollute
    expect(manager.restoreState('toString')).toBeUndefined()
    expect(manager.restoreState('constructor')).toBeUndefined()
    manager.preserveState('__proto__', { polluted: true })
    expect(({} as any).polluted).toBeUndefined()

    manager.preserveState('appKey', 42)
    expect(manager.restoreState<number>('appKey')).toBe(42)

    // Simulate a file change arriving while a reload is in-flight
    ;(manager as any).handleFileChange('change', join(tempDir, 'a.ts'))
    await Bun.sleep(20)
    expect(reloads.length).toBe(1)

    ;(manager as any).handleFileChange('change', join(tempDir, 'b.ts'))
    releaseFirst()
    await Bun.sleep(30)

    expect(reloads.length).toBe(2)
    expect(reloads[1]).toContain(join(tempDir, 'b.ts'))

    const mw = createHotReloadMiddleware(manager)
    const res = await mw(new Request('http://localhost/'), async () => new Response('ok'))
    expect(res.status).toBe(200)

    manager.stop()
  })

  it('PerformanceProfiler attributes next() to handlerExecution (not middleware), handles relative URLs, and bounds activeProfiles', async () => {
    const profiler = new PerformanceProfiler({
      enabled: true,
      sampleRate: 1.0,
      includeMemory: false,
      includeCpu: false,
      includeGc: false,
      maxProfiles: 5,
      outputFormat: 'flamegraph', // silent console output
    })

    const mw = createPerformanceProfilingMiddleware(undefined, profiler)

    const req = new Request('http://localhost/users/123') as any
    req.route = { path: '/users/{id}' }
    const res = await mw(req, async () => {
      await Bun.sleep(5)
      return new Response('ok')
    })
    expect(res.status).toBe(200)

    const completed = profiler.getProfiles()
    expect(completed.length).toBe(1)
    expect(completed[0].pattern).toBe('/users/{id}')
    // Middleware overhead warning must NOT fire when downstream handler did the work
    expect(completed[0].recommendations.some(r => r.includes('Middleware overhead'))).toBe(false)
    expect(completed[0].phases.handlerExecution.length).toBeGreaterThanOrEqual(2)

    // Relative URL safety
    const relReq = { method: 'GET', url: '/relative/path?foo=bar', headers: new Headers() } as any
    const relId = profiler.startProfiling(relReq, '/relative/path')
    expect(relId).toBeTruthy()
    expect(profiler.getProfile(relId!)?.path).toBe('/relative/path')
    profiler.finishProfiling(relId!)

    // Bound activeProfiles (maxActiveProfiles >= 100)
    for (let i = 0; i < 150; i++) {
      profiler.startProfiling({ method: 'GET', url: `/aborted/${i}`, headers: new Headers() } as any, '/aborted')
    }
    expect((profiler as any).activeProfiles.size).toBeLessThanOrEqual(100)

    profiler.dispose()

    // Re-initializing global profiler disposes prior instance cleanly
    const g1 = initializePerformanceProfiler({ includeGc: false, outputFormat: 'flamegraph' })
    const g2 = initializePerformanceProfiler({ includeGc: false, outputFormat: 'flamegraph' })
    expect(getPerformanceProfiler()).toBe(g2)
    expect(g1).not.toBe(g2)
    g2.dispose()
  })

  it('RouteDebugger stream-bounds bodies, redacts query params & deep nested fields, bounds sessions, and strips ANSI/CRLF', async () => {
    const logged: string[] = []
    const origLog = console.log
    console.log = (...args: any[]) => {
      logged.push(args.map(String).join(' '))
    }

    try {
      const dbg = new RouteDebugger({
        enabled: true,
        logLevel: 'info',
        includeHeaders: true,
        includeQuery: true,
        includeBody: true,
        maxBodySize: 64,
        maxSessions: 3,
        colorOutput: false,
        outputFormat: 'console',
      })

      // 1. Oversized chunked body is rejected via readBoundedText
      const largeStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: 'x'.repeat(500) })))
          controller.close()
        },
      })
      const largeReq = new Request('http://localhost/upload?token=supersecret&page=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer top-secret' },
        body: largeStream,
      }) as any
      const id1 = dbg.startDebugging(largeReq)
      await Bun.sleep(15)
      const info1 = dbg.getDebugSession(id1)
      expect(info1?.query?.token).toBe('[REDACTED]')
      expect(info1?.query?.page).toBe('1')
      expect(info1?.headers?.authorization).toBe('[REDACTED]')
      expect(String(info1?.body)).toContain('Body too large')

      // 2. Deeply nested JSON secret (> depth 5) is redacted
      const deepPayload = { a: { b: { c: { d: { e: { f: { password: 'hunter2', ok: true } } } } } } }
      const deepDbg = new RouteDebugger({
        enabled: true,
        logLevel: 'error',
        includeBody: true,
        maxBodySize: 4096,
      })
      const deepReq = new Request('http://localhost/deep', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(deepPayload),
      }) as any
      const deepId = deepDbg.startDebugging(deepReq)
      await Bun.sleep(15)
      const deepInfo = deepDbg.getDebugSession(deepId)
      expect(deepInfo?.body.a.b.c.d.e.f.password).toBe('[REDACTED]')
      expect(deepInfo?.body.a.b.c.d.e.f.ok).toBe(true)

      // 3. ANSI + CRLF log injection is sanitized
      const evilReq = {
        method: 'GET',
        url: '/safe\x1B[31mRED\x1B[0m\r\nFAKE_LOG_LINE',
        headers: new Headers(),
      } as any
      dbg.startDebugging(evilReq)
      const joinedLogs = logged.join('\n')
      expect(joinedLogs).not.toContain('\x1B[31m')
      expect(joinedLogs).not.toContain('\r\nFAKE_LOG_LINE')

      // 4. Session bounding (maxSessions: 3)
      for (let i = 0; i < 6; i++) {
        dbg.startDebugging({ method: 'GET', url: `/s/${i}`, headers: new Headers() } as any)
      }
      expect((dbg as any).debugSessions.size).toBeLessThanOrEqual(3)
    }
    finally {
      console.log = origLog
    }
  })

  it('RouteInspector handles balanced braces, optional params, escaped literal regexes, OpenAPI required:true, escaped Markdown, and mkdir on export', async () => {
    const inspector = new RouteInspector()
    inspector.registerRoute('GET', '/v1.0/items+all/{id:[0-9]{1,5}}', () => new Response('ok'))
    inspector.registerRoute('GET', '/docs/{section?}', () => new Response('ok'))
    inspector.registerRoute('POST', '/users:export', () => new Response('ok'))
    inspector.registerRoute('GET', '/pipe|route', function pipeHandler() { return new Response('ok') })

    // Literal dots & pluses are escaped (must not match 'v1X0')
    expect(inspector.findMatchingRoutes('GET', '/v1.0/items+all/123').length).toBe(1)
    expect(inspector.findMatchingRoutes('GET', '/v1X0/items+all/123').length).toBe(0)

    // Optional parameter matches both with and without the segment
    expect(inspector.findMatchingRoutes('GET', '/docs').length).toBe(1)
    expect(inspector.findMatchingRoutes('GET', '/docs/intro').length).toBe(1)

    // Optional param name strips trailing '?'
    const docsRoute = inspector.getRoutes({ pattern: '/docs/*' })[0]
    expect(docsRoute.params).toEqual([{ name: 'section', type: 'string', optional: true, constraint: undefined }])

    // Balanced brace numeric param extraction
    const itemsRoute = inspector.getRoutes({ pattern: '*items+all*' })[0]
    expect(itemsRoute.params[0].name).toBe('id')
    expect(itemsRoute.params[0].type).toBe('number')

    // OpenAPI preserves /users:export and mandates required: true on all path params
    const openapi = JSON.parse(inspector.exportRoutes('openapi'))
    expect(openapi.paths['/users:export']?.post).toBeDefined()
    expect(openapi.paths['/docs/{section}']?.get?.parameters?.[0]).toMatchObject({
      name: 'section',
      in: 'path',
      required: true,
    })

    // Markdown escapes pipe characters inside table cells
    const md = inspector.exportRoutes('markdown')
    expect(md).toContain('/pipe\\|route')

    // ReDoS-safe pattern filter completes immediately
    const start = performance.now()
    inspector.getRoutes({ pattern: 'a*a*a*a*a*a*a*a*a*b' })
    expect(performance.now() - start).toBeLessThan(50)

    // RouteInspectionHelpers.exportRoutes creates missing parent directories
    const globalInsp = initializeRouteInspector()
    globalInsp.registerRoute('GET', '/health', () => new Response('ok'))
    const nestedFile = join(tempDir, 'nested', 'dir', 'routes.json')
    await RouteInspectionHelpers.exportRoutes('json', nestedFile)
    expect(await Bun.file(nestedFile).exists()).toBe(true)
  })

  it('TypeScriptUtilities generates valid compilable TS and validates nested objects, arrays, NaN, and unparsed streams', () => {
    const tsUtils = new TypeScriptUtilities()
    tsUtils.registerRouteTypes('GET', '/', { middlewareTypes: ['rate-limit', '123-auth'] })
    tsUtils.registerRouteTypes('GET', '/users/{user-id}', {})
    tsUtils.registerRouteTypes('GET', '/users/user-id', {})
    tsUtils.registerRouteTypes('POST', '/orders', {
      bodyType: '{ customer: { name: string; age: number }; scores: number[] }',
    })

    const mwTypes = tsUtils.generateMiddlewareTypes()
    expect(mwTypes).toContain("import type { EnhancedRequest } from '@stacksjs/bun-router'")
    expect(mwTypes).toContain('export type RateLimitMiddleware = MiddlewareFunction')
    expect(mwTypes).toContain('export type _123AuthMiddleware = MiddlewareFunction')

    const routeTypes = tsUtils.generateRouteTypes()
    expect(routeTypes).toContain('export type GETRootHandler')
    expect(routeTypes).toContain('"user-id": string')
    // Deduplicated colliding route names (/users/{user-id} vs /users/user-id)
    expect(routeTypes).toContain('export type GETUsersUserIdHandler')
    expect(routeTypes).toContain('export type GETUsersUserId_2Handler')

    // Nested schema parsing
    const schemas = tsUtils.generateValidationSchemas()
    const orderSchema = schemas['POST:/orders_body']
    expect(orderSchema.properties?.customer?.properties?.age?.type).toBe('number')
    expect(orderSchema.properties?.scores?.type).toBe('array')
    expect(orderSchema.properties?.scores?.items?.type).toBe('number')

    // Validation rejects unparsed ReadableStream
    const streamReq = new Request('http://localhost/orders', {
      method: 'POST',
      body: JSON.stringify({ customer: { name: 'Ada', age: 30 }, scores: [10] }),
    }) as any
    const streamResult = tsUtils.validateRequest(streamReq, 'POST:/orders')
    expect(streamResult.valid).toBe(false)
    expect(streamResult.errors[0]).toContain('ReadableStream')

    // Validation rejects NaN, Infinity, nested missing field, and invalid array item
    const badReq = new Request('http://localhost/orders', { method: 'POST' }) as any
    badReq.jsonBody = { customer: { name: '', age: Number.NaN }, scores: [1, 'bad', Number.POSITIVE_INFINITY] }
    const badResult = tsUtils.validateRequest(badReq, 'POST:/orders')
    expect(badResult.valid).toBe(false)
    expect(badResult.errors.length).toBeGreaterThanOrEqual(3)

    // Valid nested payload passes
    const goodReq = new Request('http://localhost/orders', { method: 'POST' }) as any
    goodReq.jsonBody = { customer: { name: 'Ada', age: 36 }, scores: [99, 100] }
    const goodResult = tsUtils.validateRequest(goodReq, 'POST:/orders')
    expect(goodResult.valid).toBe(true)
  })

  it('DevelopmentTools isolates instances from module globals, records route hits without req.route.id, and disposes cleanly', async () => {
    const sentinelDbg = initializeRouteDebugger({ enabled: false })
    const sentinelInsp = initializeRouteInspector()
    const sentinelProf = initializePerformanceProfiler({ enabled: false, includeGc: false })

    const toolsA = new DevelopmentTools({
      debug: { enabled: false },
      profiling: { enabled: true, sampleRate: 1.0, includeMemory: false, includeCpu: false },
      inspection: { enabled: true, trackStats: true },
    })
    const toolsB = new DevelopmentTools({
      debug: { enabled: false },
      profiling: { enabled: false },
      inspection: { enabled: true, trackStats: true },
    })

    // Module globals must remain untouched
    expect(getRouteDebugger()).toBe(sentinelDbg)
    expect(getRouteInspector()).toBe(sentinelInsp)
    expect(getPerformanceProfiler()).toBe(sentinelProf)

    toolsA.registerRoute('GET', '/articles/{slug}', () => new Response('ok'))
    expect(toolsA.routes().list().length).toBe(1)
    expect(toolsB.routes().list().length).toBe(0)

    // Inspection middleware records hits & 5xx errors even without req.route.id
    const mws = toolsA.createMiddleware()
    const inspectionMw = mws[mws.length - 1]
    const req1 = new Request('http://localhost/articles/hello-world') as any
    await inspectionMw(req1, async () => new Response('ok', { status: 200 }))
    await inspectionMw(req1, async () => new Response('boom', { status: 500 }))

    const [articleRoute] = toolsA.routes().list()
    expect(articleRoute.stats.hits).toBe(2)
    expect(articleRoute.stats.errors).toBe(1)

    toolsA.dispose()
    toolsB.dispose()
    sentinelProf.dispose()
    expect(toolsA.routes().list().length).toBe(0)
  })
})
