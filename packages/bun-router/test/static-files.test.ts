import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { StaticFileHelpers, StaticFileServer } from '../src/file-serving/static-files'

describe('StaticFileServer security & correctness', () => {
  const dirs: string[] = []

  function makeRoot(): { root: string, outside: string } {
    const base = mkdtempSync(join(tmpdir(), 'bun-router-static-'))
    dirs.push(base)
    const root = join(base, 'public')
    const outside = join(base, 'secret')
    mkdirSync(root, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(root, '.env'), 'SECRET=topsecret')
    mkdirSync(join(root, '.git'), { recursive: true })
    writeFileSync(join(root, '.git', 'config'), '[core]')
    writeFileSync(join(root, 'index.html'), '<h1>Hello</h1>')
    writeFileSync(join(root, 'big.txt'), 'a'.repeat(4096))
    writeFileSync(join(outside, 'passwd.txt'), 'root:x:0:0')
    symlinkSync(join(outside, 'passwd.txt'), join(root, 'leak.txt'))
    return { root, outside }
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  test('blocks dotfiles even when dotfiles=ignore and fallthrough=false (SPA mode)', async () => {
    const { root } = makeRoot()
    const spa = StaticFileHelpers.createSPAServer({ root })

    const envRes = await spa.serve(new Request('http://localhost/.env'))
    expect(envRes?.status).toBe(404)

    const gitRes = await spa.serve(new Request('http://localhost/.git/config'))
    expect(gitRes?.status).toBe(404)

    const htmlRes = await spa.serve(new Request('http://localhost/index.html'))
    expect(htmlRes?.status).toBe(200)
    // Verify setHeaders actually applied Cache-Control: no-cache
    expect(htmlRes?.headers.get('Cache-Control')).toBe('no-cache')
    expect(htmlRes?.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  test('blocks symlinks escaping outside root directory', async () => {
    const { root } = makeRoot()
    const server = new StaticFileServer({ root, fallthrough: false })

    const res = await server.serve(new Request('http://localhost/leak.txt'))
    expect(res?.status).toBe(404)
  })

  test('supports relative root paths and emits Vary: Accept-Encoding on uncompressed responses', async () => {
    const { root } = makeRoot()
    const relRoot = relative(process.cwd(), root)
    const server = new StaticFileServer({ root: relRoot, compression: true, compressionThreshold: 512 })

    const uncompressed = await server.serve(new Request('http://localhost/big.txt'))
    expect(uncompressed?.status).toBe(200)
    expect(uncompressed?.headers.get('Content-Encoding')).toBeNull()
    expect(uncompressed?.headers.get('Vary')).toBe('Accept-Encoding')

    const compressed = await server.serve(new Request('http://localhost/big.txt', {
      headers: { 'Accept-Encoding': 'gzip' },
    }))
    expect(compressed?.status).toBe(200)
    expect(compressed?.headers.get('Content-Encoding')).toBe('gzip')
    expect(compressed?.headers.get('Vary')).toBe('Accept-Encoding')
  })

  test('handles HEAD requests without body and bounds cache memory', async () => {
    const { root } = makeRoot()
    const server = new StaticFileServer({ root, maxCacheTotalSize: 2048, compression: false })

    const headRes = await server.serve(new Request('http://localhost/index.html', { method: 'HEAD' }))
    expect(headRes?.status).toBe(200)
    expect(await headRes?.text()).toBe('')
    expect(Number(headRes?.headers.get('Content-Length'))).toBeGreaterThan(0)

    await server.serve(new Request('http://localhost/big.txt'))
    // Evicted index.html so cache stays bounded
    expect(server.getCacheSize()).toBeLessThanOrEqual(4096)
  })
})
