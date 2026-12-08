import { describe, expect, it } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chalk } from '../src/cli/colors'
import { generateMiddlewareMap, generateMiddlewareTypes } from '../src/cli/middleware'
import { buildOpenAPIDocument, normalizeOpenAPIPath } from '../src/cli/openapi'
import { getMethodColor } from '../src/cli/utils'
import {
  DevelopmentRouter,
  DevelopmentTools,
  HotReloadHelpers,
  HotReloadManager,
  HotReloadUtils,
  PerformanceProfiler,
  RouteDebugger,
  RouteInspector,
  TypeScriptUtilities,
} from '../src/development/index'
import { extractRouteParams, parseActionJSDoc } from '../src/docs'

describe('CLI, Docs Generator, and Development Tools hardening', () => {
  it('chalk.hex produces real ANSI 24-bit color escapes and getMethodColor returns valid hex colors', () => {
    const color = getMethodColor('GET')
    expect(color).toMatch(/^#[0-9A-F]{6}$/i)
    const rendered = chalk.hex(color)('GET')
    expect(rendered).toContain('\x1B[38;2;')
    expect(rendered).toContain('GET')
  })

  it('buildOpenAPIDocument normalizes :param/{id:regex}/{id?}, expands any/all safely, ensures unique operationIds, and populates securitySchemes', () => {
    expect(normalizeOpenAPIPath('/api/users/:id/posts/{postId:[0-9]+}/{slug?}')).toBe('/api/users/{id}/posts/{postId}/{slug}')

    const spec = buildOpenAPIDocument([
      { method: 'GET', path: '/api/users/:id', middleware: ['jwtAuth'] },
      { method: 'GET', path: '/api/users/{id:[0-9]+}', middleware: ['apiKeyAuth'] },
      { method: 'ANY', path: '/api/health' },
      { method: 'INVALID_METHOD', path: '/api/bad' },
    ])

    expect(spec.paths['/api/users/{id}']).toBeDefined()
    expect(spec.paths['/api/health'].get).toBeDefined()
    expect(spec.paths['/api/health'].post).toBeDefined()
    expect(spec.paths['/api/health'].any).toBeUndefined()
    expect(spec.paths['/api/bad']).toBeUndefined()

    // securitySchemes must be populated for referenced schemes!
    expect(spec.components.securitySchemes.BearerAuth).toBeDefined()
    expect(spec.components.securitySchemes.ApiKeyAuth).toBeDefined()
  })

  it('generateMiddlewareTypes does not emit AsyncFunction and generateMiddlewareMap emits relative imports', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bun-router-cli-'))
    try {
      const typesFile = path.join(tmpDir, 'nested', 'middleware-types.ts')
      await generateMiddlewareTypes(typesFile)
      const typesContent = await fs.readFile(typesFile, 'utf-8')
      expect(typesContent).not.toContain('AsyncFunction')
      expect(typesContent).toContain('@stacksjs/bun-router')

      // Create a sample middleware class and scan it
      const mwDir = path.join(tmpDir, 'src', 'mw')
      await fs.mkdir(mwDir, { recursive: true })
      await fs.writeFile(
        path.join(mwDir, 'auth.ts'),
        'export default class AuthMiddleware { handle() {} }\nexport class CustomMiddleware { handle() {} }\n',
      )

      const mapFile = path.join(tmpDir, 'types', 'middleware-map.ts')
      await generateMiddlewareMap(mwDir, mapFile)
      const mapContent = await fs.readFile(mapFile, 'utf-8')
      expect(mapContent).toContain('import AuthMiddleware from "../src/mw/auth"')
      expect(mapContent).toContain('import { CustomMiddleware } from "../src/mw/auth"')
    }
    finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('docs parser parses JSDoc linearly, flushes standalone @example request, and extracts both :param and {param}', () => {
    expect(extractRouteParams('/users/{id:number}/posts/:slug')).toEqual({
      id: 'number',
      slug: 'string',
    })

    const doc = parseActionJSDoc(`
      /**
       * @description Fetches a user
       *   with full details
       * @param {number} id User ID
       * @param {string} query.include Related resources
       * @response {200} User payload
       * @example request
       * \`\`\`json
       * {"id": 1}
       * \`\`\`
       * @deprecated
       */
    `)

    expect(doc.description).toBe('Fetches a user with full details')
    expect(doc.params?.id).toBe('number - User ID')
    expect(doc.query?.include).toBe('string - Related resources')
    expect(doc.responses?.['200']).toBe('User payload')
    expect(doc.examples).toEqual([{ request: '{"id": 1}' }])
    expect(doc.deprecated).toBe(true)
  })

  it('DevelopmentTools preserves defaults on partial nested config and DevelopmentRouter.profile().group() restores on throw', () => {
    const tools = new DevelopmentTools({ debug: { logLevel: 'warn' } })
    // debug.enabled must remain true even though debug sub-config was partially passed
    const mw = tools.createMiddleware()
    expect(mw.length).toBe(3)
    tools.clear()

    const devRouter = new DevelopmentRouter()
    expect(() => {
      devRouter.profile().group(() => {
        throw new Error('boom')
      })
    }).toThrow('boom')

    // Subsequent registration must not have profile: true stuck on
    const route = devRouter.debug().get('/after', () => new Response('ok'))
    expect(route.options.profile).toBeUndefined()
  })

  it('RouteDebugger clones request body without consuming live stream, redacts secrets, and avoids double-counting timings.total', async () => {
    const dbg = new RouteDebugger({ logLevel: 'error', includeHeaders: true, includeBody: true })
    const req = new Request('http://localhost/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer secret-jwt',
        'X-Public': 'ok',
      },
      body: JSON.stringify({ email: 'a@b.com', password: 'super-secret-password' }),
    }) as any

    const id = dbg.startDebugging(req)
    // Original request body MUST still be readable!
    const downstreamBody = await req.json() as any
    expect(downstreamBody.email).toBe('a@b.com')

    await Bun.sleep(10)
    dbg.recordTiming(id, 'handlerExecution', 12)
    dbg.recordTiming(id, 'total', 15)
    const info = dbg.finishDebugging(id, new Response('ok'))
    expect(info).not.toBeNull()
    expect(info!.headers?.authorization).toBe('[REDACTED]')
    expect(info!.headers?.['x-public']).toBe('ok')
    expect(info!.body?.password).toBe('[REDACTED]')
    expect(info!.timings.total).toBe(15) // Not 15 + 12 = 27!
  })

  it('HotReloadManager matches ignore paths by segment (not substring), createHotConfig reloads JSON, and createHotMiddleware fails closed', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bun-router-hot-'))
    try {
      const mgr = new HotReloadManager({ enabled: false, ignorePaths: ['build', 'dist'] })
      // route-builder.ts must NOT be ignored because 'build' is a substring, not a path segment!
      expect((mgr as any).shouldIgnoreFile('/project/src/route-builder.ts')).toBe(false)
      expect((mgr as any).shouldIgnoreFile('/project/build/output.js')).toBe(true)
      mgr.stop()

      const cfgPath = path.join(tmpDir, 'cfg.json')
      await fs.writeFile(cfgPath, JSON.stringify({ port: 4000 }))
      const hotCfg = HotReloadUtils.createHotConfig({ port: 3000 }, cfgPath)
      const reloaded = await hotCfg.reload()
      expect(reloaded.port).toBe(4000)

      // createHotMiddleware must fail closed (500), never silently bypass to next()
      let nextCalled = false
      const brokenMw = HotReloadHelpers.createHotMiddleware(path.join(tmpDir, 'does-not-exist.ts'))
      const res = await brokenMw(new Request('http://localhost/admin'), async () => {
        nextCalled = true
        return new Response('secret')
      })
      expect(res.status).toBe(500)
      expect(nextCalled).toBe(false)
    }
    finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('PerformanceProfiler respects sampleRate: 0, records endTiming point.duration, and disposes cleanly', () => {
    const zeroProfiler = new PerformanceProfiler({ sampleRate: 0, includeGc: false })
    expect(zeroProfiler.startProfiling(new Request('http://localhost/a') as any, '/a')).toBeNull()
    zeroProfiler.dispose()

    const fullProfiler = new PerformanceProfiler({ sampleRate: 1, includeGc: false, outputFormat: 'flamegraph' })
    const pid = fullProfiler.startProfiling(new Request('http://localhost/b') as any, '/b')!
    expect(pid).toBeTruthy()
    const tid = fullProfiler.startTiming(pid, 'middlewareExecution', 'auth')
    fullProfiler.endTiming(pid, 'middlewareExecution', tid)
    const finished = fullProfiler.finishProfiling(pid)!
    const endPoint = finished.phases.middlewareExecution.find(p => p.name === 'auth_end')
    expect(typeof endPoint?.duration).toBe('number')
    expect(fullProfiler.getMetrics().requestsPerSecond).toBeGreaterThan(0)
    fullProfiler.dispose()
  })

  it('RouteInspector generates unique monotonic IDs, guards CSV formulas, and TypeScriptUtilities parses object schemas & validates requests', () => {
    const inspector = new RouteInspector()
    const id1 = inspector.registerRoute('GET', '/users', () => {})
    const id2 = inspector.registerRoute('GET', '/users', () => {})
    expect(id1).not.toBe(id2)
    expect(inspector.analyzeRoutes().duplicatePatterns.length).toBe(1)

    // CSV formula guard
    inspector.registerRoute('GET', '=cmd|/C calc', () => {})
    const csv = inspector.exportRoutes('csv')
    expect(csv).toContain("'=cmd|/C calc")

    // TypeScriptUtilities object literal schema + real runtime validation
    const tsUtils = new TypeScriptUtilities()
    tsUtils.registerRouteTypes('POST', '/users/{id:number}', {
      paramsType: '{ id: number }',
      queryType: '{ page?: number; q: string }',
      bodyType: '{ name: string; age: number }',
    })

    const schemas = tsUtils.generateValidationSchemas()
    expect(schemas['POST:/users/{id:number}_body']).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'number' },
      },
      required: ['name', 'age'],
    })

    const badReq = new Request('http://localhost/users/abc?page=notnum', { method: 'POST' }) as any
    badReq.params = { id: 'abc' }
    badReq.jsonBody = { name: 123 }
    const result = tsUtils.validateRequest(badReq, 'POST:/users/{id:number}')
    expect(result.valid).toBe(false)
    expect(result.errors.length).toBeGreaterThanOrEqual(3)
  })
})
