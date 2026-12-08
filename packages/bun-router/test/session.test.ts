import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Session from '../src/middleware/session'
import { FileSessionStore, generateSessionId, MemorySessionStore, RedisSessionStore } from '../src/session'

function mockReq(cookies: Record<string, string> = {}): any {
  const cookieMap = new Map(Object.entries(cookies))
  return {
    url: 'http://localhost:3000/test',
    method: 'GET',
    headers: new Headers(),
    cookies: cookieMap,
  }
}

describe('Session middleware & stores', () => {
  const storesToDispose: Array<{ dispose?: () => void }> = []
  const tempDirs: string[] = []

  afterEach(() => {
    for (const s of storesToDispose.splice(0)) {
      s.dispose?.()
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('prevents session fixation by regenerating unknown session IDs', async () => {
    const store = new MemorySessionStore(3600)
    storesToDispose.push(store)
    const mw = new Session({ store })

    const attackerSid = 'attacker-supplied-fixed-id'
    const req = mockReq({ session: attackerSid })

    await mw.handle(req, async () => {
      req.session.set('userId', 42)
      return new Response('OK')
    })

    expect(req.session.id).not.toBe(attackerSid)
    expect(await store.get(attackerSid)).toBeNull()
    expect(await store.get(req.session.id)).toMatchObject({ data: { userId: 42 } })
    expect(req._cookiesToSet?.[0]?.options?.maxAge).toBe(86400)
    expect(req._cookiesToSet?.[0]?.options?.sameSite).toBe('strict')
  })

  test('does not resurrect destroyed sessions and marks cookie for deletion', async () => {
    const store = new MemorySessionStore(3600)
    storesToDispose.push(store)
    const mw = new Session({ store })

    const sid = generateSessionId()
    await store.set(sid, { id: sid, data: { userId: 7 } })

    const req = mockReq({ session: sid })
    await mw.handle(req, async () => {
      await req.session.destroy()
      return new Response('Logged out')
    })

    expect(await store.get(sid)).toBeNull()
    expect(req._cookiesToSet).toBeUndefined()
    expect(req._cookiesToDelete).toEqual([{
      name: 'session',
      options: { path: '/', httpOnly: true, sameSite: 'strict', secure: true },
    }])
  })

  test('does not persist untouched uninitialized sessions on read-only requests', async () => {
    const store = new MemorySessionStore(3600)
    storesToDispose.push(store)
    const mw = new Session({ store })

    const req = mockReq()
    await mw.handle(req, async () => new Response('Public page'))

    expect(await store.length()).toBe(0)
    expect(req._cookiesToSet).toBeUndefined()
  })

  test('MemorySessionStore enforces maxSessions cap', async () => {
    const store = new MemorySessionStore(3600, 3)
    storesToDispose.push(store)

    await store.set('s1', { id: 's1' })
    await store.set('s2', { id: 's2' })
    await store.set('s3', { id: 's3' })
    await store.set('s4', { id: 's4' })

    expect(await store.length()).toBe(3)
    expect(await store.get('s1')).toBeNull()
    expect(await store.get('s4')).toEqual({ id: 's4' })
  })

  test('FileSessionStore rejects invalid/traversal SIDs and isolates corrupt files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-sess-'))
    tempDirs.push(dir)
    const store = new FileSessionStore(3600, dir)
    storesToDispose.push(store)

    expect(await store.get('../../../etc/passwd')).toBeNull()
    expect(await store.get('')).toBeNull()
    expect(store.set('../evil', { id: 'x' })).rejects.toThrow('Invalid session ID')

    const sid = generateSessionId()
    await store.set(sid, { id: sid, data: { role: 'admin' } })
    expect(await store.get(sid)).toEqual({ id: sid, data: { role: 'admin' } })

    // Corrupt another file and verify all() still returns valid sessions
    writeFileSync(join(dir, 'corrupt_session_12345678.json'), '{not-json')
    const all = await store.all()
    expect(all[sid]).toEqual({ id: sid, data: { role: 'admin' } })
  })

  test('RedisSessionStore prefers SCAN over KEYS when available', async () => {
    const map = new Map<string, string>()
    let scanCalls = 0
    let keysCalls = 0
    const client = {
      get: async (k: string) => map.get(k) ?? null,
      set: async (k: string, v: string) => {
        map.set(k, v)
        return 'OK'
      },
      del: async (k: string | string[]) => {
        const list = Array.isArray(k) ? k : [k]
        let count = 0
        for (const item of list) {
          if (map.delete(item))
            count++
        }
        return count
      },
      expire: async () => 1,
      keys: async () => {
        keysCalls++
        return [...map.keys()]
      },
      scan: async (): Promise<[string, string[]]> => {
        scanCalls++
        return ['0', [...map.keys()]]
      },
    }

    const store = new RedisSessionStore(client, 3600, 'sess:')
    await store.set('abc12345', { id: 'abc12345', data: { ok: true } })
    expect(await store.length()).toBe(1)
    expect(scanCalls).toBe(1)
    expect(keysCalls).toBe(0)
  })
})
