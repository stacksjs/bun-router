import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { chalk, supportsColor } from '../src/cli/colors'
import { createCLI } from '../src/cli/index'
import { generateMiddlewareMap } from '../src/cli/middleware'
import { buildOpenAPIDocument, normalizeOpenAPIPath } from '../src/cli/openapi'
import { buildRouterTypesSource } from '../src/cli/router'
import { matchGlob, setupDebouncedWatcher } from '../src/cli/utils'
import { extractRouteParams, generateMarkdown, parseActionJSDoc } from '../src/docs'
import { Router } from '../src/router'

describe('P3-12: CLI & API Docs hardening', () => {
  let tmpDir: string

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'bun-router-p3-12-'))
  })

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('cli/colors respects NO_COLOR and FORCE_COLOR', () => {
    const prevNo = process.env.NO_COLOR
    const prevForce = process.env.FORCE_COLOR
    try {
      process.env.NO_COLOR = '1'
      delete process.env.FORCE_COLOR
      expect(supportsColor()).toBe(false)
      expect(chalk.red('hello')).toBe('hello')

      delete process.env.NO_COLOR
      process.env.FORCE_COLOR = '1'
      expect(supportsColor()).toBe(true)
      expect(chalk.red('hello')).toContain('\x1B[31m')
    }
    finally {
      if (prevNo === undefined)
        delete process.env.NO_COLOR
      else process.env.NO_COLOR = prevNo
      if (prevForce === undefined)
        delete process.env.FORCE_COLOR
      else process.env.FORCE_COLOR = prevForce
    }
  })

  it('cli/router buildRouterTypesSource diffs against base Router so built-in methods are never incompatibly redeclared', () => {
    const r = new Router() as Router & { customPluginMethod: () => void, customTag: string }
    r.customPluginMethod = () => {}
    r.customTag = 'v1'

    const generated = buildRouterTypesSource(r)
    expect(generated).toContain('export interface ExtendedRouter extends Router')
    expect(generated).toContain('customPluginMethod: (...args: unknown[]) => unknown')
    expect(generated).toContain('customTag: string')
    // Must NOT re-declare base Router methods like get/post/handleRequest!
    expect(generated).not.toContain('get(path: string')
    expect(generated).not.toContain('handleRequest:')
  })

  it('cli/middleware generateMiddlewareMap skips node_modules/.d.ts/outputPath and deduplicates colliding class names', async () => {
    const scanDir = join(tmpDir, 'mw-project')
    await mkdir(join(scanDir, 'a'), { recursive: true })
    await mkdir(join(scanDir, 'b'), { recursive: true })
    await mkdir(join(scanDir, 'node_modules', 'pkg'), { recursive: true })

    await writeFile(join(scanDir, 'a', 'auth.ts'), 'export class AuthMiddleware { handle() {} }\n')
    await writeFile(join(scanDir, 'b', 'auth.ts'), 'export class AuthMiddleware { handle() {} }\n')
    await writeFile(join(scanDir, 'types.d.ts'), 'export class IgnoredMiddleware {}\n')
    await writeFile(join(scanDir, 'node_modules', 'pkg', 'dep.ts'), 'export class DepMiddleware {}\n')

    const outPath = join(scanDir, 'middleware-map.ts')
    await generateMiddlewareMap(scanDir, outPath)
    const content = await readFile(outPath, 'utf-8')

    expect(content).toContain('AuthMiddleware')
    expect(content).toContain('AuthMiddleware as AuthMiddleware_2')
    expect(content).not.toContain('IgnoredMiddleware')
    expect(content).not.toContain('DepMiddleware')
  })

  it('cli/openapi handles balanced braces {id:[0-9]{1,5}}, preserves /users:export, detects class middleware security, omits 401 on public routes, and filters empty servers', () => {
    expect(normalizeOpenAPIPath('/api/users/{id:[0-9]{1,5}}/posts/:postId')).toBe('/api/users/{id}/posts/{postId}')
    expect(normalizeOpenAPIPath('/api/users:export')).toBe('/api/users:export')

    class JwtAuthMiddleware {}
    const doc = buildOpenAPIDocument([
      { method: 'GET', path: '/api/public', type: 'api', middleware: [] },
      { method: 'GET', path: '/api/users/{id:[0-9]{1,5}}', type: 'api', middleware: [new JwtAuthMiddleware()] },
    ], {
      apiVersion: '2.5.0',
      servers: 'https://api.test, , ',
    })

    expect(doc.info.version).toBe('2.5.0')
    expect(doc.servers.length).toBe(1)
    expect(doc.servers[0].url).toBe('https://api.test')

    // Public route does NOT emit 401
    expect(doc.paths['/api/public'].get.responses['401']).toBeUndefined()
    // Protected route detects class instance middleware & emits 401 + BearerAuth
    expect(doc.paths['/api/users/{id}'].get.responses['401']).toBeDefined()
    expect(doc.paths['/api/users/{id}'].get.security).toEqual([{ BearerAuth: [] }])
    expect(doc.components.securitySchemes.BearerAuth).toBeDefined()
  })

  it('cli/utils matchGlob works in linear time without ReDoS and setupDebouncedWatcher works; CLI registers docs & avoids flag collisions', async () => {
    expect(matchGlob('/api/*/users', '/api/v1/users')).toBe(true)
    expect(matchGlob('/api/*/users', '/api/v1/posts')).toBe(false)
    // Adversarial backtracking input completes instantly
    const t0 = performance.now()
    expect(matchGlob('*a*a*a*a*a*a*b', `${'a'.repeat(500)}c`)).toBe(false)
    expect(performance.now() - t0).toBeLessThan(20)

    let count = 0
    const watcher = setupDebouncedWatcher(async () => { count++ }, 15)
    watcher.trigger()
    watcher.trigger()
    await Bun.sleep(35)
    expect(count).toBe(1)

    const cli = createCLI()
    const commandNames = (cli as any).commands.map((c: any) => c.name)
    expect(commandNames).toContain('docs')
    expect(commandNames).toContain('openapi')
  })

  it('docs.ts skips license headers to parse handler JSDoc, keeps untagged descriptions, emits valid JSON fences & dynamic fence length, and slugifies ToC', () => {
    const source = `
/**
 * Copyright 2026 Acme Corp. Licensed under MIT.
 */
import type { Request } from 'bun'

/**
 * Fetch a user profile by ID.
 * @param {string} id User identifier
 * @response {200} User JSON object
 * @example response
 * \`\`\`json
 * {"id": 1}
 * \`\`\`
 */
export default async function showUser() {}
`
    const parsed = parseActionJSDoc(source)
    expect(parsed.description).toBe('Fetch a user profile by ID.')
    expect(parsed.params?.id).toBe('string - User identifier')
    expect(parsed.responses?.['200']).toBe('User JSON object')
    expect(parsed.examples?.[0]?.response).toBe('{"id": 1}')

    expect(extractRouteParams('/users/{id:[0-9]{1,5}}/posts/:slug')).toEqual({
      id: '[0-9]{1,5}',
      slug: 'string',
    })

    const md = generateMarkdown([
      {
        path: '/api/items',
        method: 'POST',
        tags: ['User Profile'],
        examples: [{ request: '{"note": "has ``` backticks"}', response: '{"ok": true}' }],
      },
    ], { groupBy: 'tag', includeExamples: true })

    // Label is OUTSIDE JSON fence so JSON block is valid JSON; 4-backtick fence used for content with ```
    expect(md).not.toContain('```json\n# Request')
    expect(md).toContain('Request:\n\n````json\n{"note": "has ``` backticks"}\n````')
    expect(md).toContain('(#user-profile)')
  })
})
