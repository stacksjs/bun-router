import type { EnhancedRequest } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { Container } from '../src/container/container'
import {
  AuthServiceProvider,
  BaseDeferredServiceProvider,
  BaseServiceProvider,
  CacheServiceProvider,
  ConfigServiceProvider,
  DatabaseServiceProvider,
  DefaultServiceProviderManager,
  LoggingServiceProvider,
} from '../src/container/service-provider'
import {
  constraints,
  createBasicResolver,
  createModelResolver,
  createQueryBuilderIntegration,
  createScopedModelResolver,
  ModelNotFoundError,
} from '../src/model-binding/index'
import { Router } from '../src/router'
import { DatabaseSessionStore } from '../src/session/database-store'
import { MemorySessionStore } from '../src/session/memory-store'
import { RedisSessionStore } from '../src/session/redis-store'

function makeReq(url: string, init?: RequestInit): EnhancedRequest {
  const req = new Request(url, init) as EnhancedRequest
  req.params = {}
  return req
}

function makeFakeQueryBuilder(rows: Record<string, Array<Record<string, any>>>, style: 'selectFrom' | 'select' = 'selectFrom') {
  const makeChain = (table: string, filters: Array<[string, any]> = []) => ({
    where(col: string, _op: string, val: any) {
      return makeChain(table, [...filters, [col, val]])
    },
    async first() {
      const list = rows[table] ?? []
      return list.find(r => filters.every(([c, v]) => String(r[c]) === String(v))) ?? null
    },
  })
  if (style === 'selectFrom') {
    return { selectFrom: (table: string) => makeChain(table) }
  }
  return { select: () => ({ from: (table: string) => makeChain(table) }) }
}

describe('P3-10: Model Binding, QueryBuilderIntegration, Session Stores & ServiceProviderManager', () => {
  it('ModelResolver & QueryBuilderIntegration validate identifiers, enforce constraints in find(), do not mutate shared resolvers, run transform, support both QB styles, and throw ModelNotFoundError', async () => {
    expect(() => createModelResolver('users; DROP TABLE users')).toThrow(/Invalid SQL/)
    expect(() => constraints.belongsTo('user', 'user_id; --')).toThrow(/Invalid SQL/)

    const qbA = makeFakeQueryBuilder({
      posts: [{ id: 1, title: 'A-post', user_id: 10 }],
    }, 'selectFrom')
    const qbB = makeFakeQueryBuilder({
      posts: [{ id: 1, title: 'B-post', user_id: 20 }],
    }, 'select')

    const sharedResolver = createScopedModelResolver(
      'posts',
      constraints.combine(
        async (q, ctx) => constraints.belongsTo('user', 'user_id')(q, ctx),
      ),
      {
        allowedSearchKeys: ['id', 'slug'],
        transform: row => ({ ...row, title: String(row.title).toUpperCase() }),
      },
    )

    const intA = createQueryBuilderIntegration(qbA)
    const intB = createQueryBuilderIntegration(qbB)
    intA.registerResolver('post', sharedResolver)
    intB.registerResolver('post', sharedResolver)

    // Original resolver was NOT mutated with queryBuilder
    expect(sharedResolver.queryBuilder).toBeUndefined()

    // Each integration queries its own DB independently & runs transform
    const postA = await intA.resolveModel('post', 1, undefined, { user: { id: 10 } as any })
    const postB = await intB.resolveModel('post', 1, undefined, { user: { id: 20 } as any })
    expect((postA as any)?.title).toBe('A-POST')
    expect((postB as any)?.title).toBe('B-POST')

    // Missing parent context fails closed
    await expect(intA.resolveModel('post', 1, undefined, {})).rejects.toThrow(/requires parent model/)

    // Disallowed search key throws
    await expect(intA.resolveModel('post', 1, 'password_hash', { user: { id: 10 } as any })).rejects.toThrow(/not allowed/)

    // Missing model throws ModelNotFoundError (404), NOT plain Error (500)
    await expect(intA.resolveModelOrFail('post', 999, undefined, { user: { id: 10 } as any })).rejects.toBeInstanceOf(ModelNotFoundError)

    const basic = createBasicResolver('posts')
    intB.registerResolver('basicPost', basic)
    await expect(intB.getResolver('basicPost')!.findOrFail(999)).rejects.toBeInstanceOf(ModelNotFoundError)
  })

  it('Router.missing() fires on 404 Response and ModelNotFoundError, rethrows 500s; scopedBindings() checks prototype getters and fails closed on missing FK', async () => {
    const r = new Router()
    const missingMw = r.missing(() => new Response('custom-404', { status: 404 }))

    // Triggers on HTTP 404 Response returned by implicitBinding/downstream
    const res404 = await missingMw(makeReq('http://localhost/x'), async () => new Response('not found', { status: 404 }))
    expect(await res404?.text()).toBe('custom-404')

    // Triggers on ModelNotFoundError
    const resErr404 = await missingMw(makeReq('http://localhost/x'), async () => {
      throw new ModelNotFoundError('User', '42')
    })
    expect(await resErr404?.text()).toBe('custom-404')

    // Rethrows non-404 errors (never swallows 500s!)
    await expect(
      missingMw(makeReq('http://localhost/x'), async () => {
        throw new Error('db crashed')
      }),
    ).rejects.toThrow('db crashed')

    // scopedBindings checks prototype getters (ORM models) and fails closed on missing FK
    class OrmPost {
      constructor(private rawUserId: number) {}
      get userId(): number { return this.rawUserId }
    }
    const scopedMw = r.scopedBindings({ post: 'user' })

    const okReq = makeReq('http://localhost/users/5/posts/1')
    okReq.params = { user: '5', post: '1' }
    okReq.models = { user: { id: 5 }, post: new OrmPost(5) }
    expect((await scopedMw(okReq, async () => new Response('ok')))?.status).toBe(200)

    const mismatchReq = makeReq('http://localhost/users/5/posts/1')
    mismatchReq.params = { user: '5', post: '1' }
    mismatchReq.models = { user: { id: 5 }, post: new OrmPost(99) }
    expect((await scopedMw(mismatchReq, async () => new Response('ok')))?.status).toBe(404)

    // Missing FK on child fails closed (404) instead of silently passing!
    const missingFkReq = makeReq('http://localhost/users/5/posts/1')
    missingFkReq.params = { user: '5', post: '1' }
    missingFkReq.models = { user: { id: 5 }, post: { id: 1, title: 'orphan' } }
    expect((await scopedMw(missingFkReq, async () => new Response('ok')))?.status).toBe(404)
  })

  it('Session stores: MemorySessionStore LRU + length(), DatabaseSessionStore __expiresAt precedence, RedisSessionStore cached dialect + batched all/clear', async () => {
    // 1. MemorySessionStore LRU & length()
    const mem = new MemorySessionStore(60, 2)
    try {
      await mem.set('s1', { u: 1 })
      await mem.set('s2', { u: 2 })
      // Touch s1 via get() -> s2 becomes LRU
      expect((await mem.get('s1'))?.u).toBe(1)
      await mem.set('s3', { u: 3 })
      expect(await mem.get('s1')).not.toBeNull()
      expect(await mem.get('s2')).toBeNull()

      // Expired session excluded from length()
      await mem.set('short', { u: 4 }, 0.01)
      await Bun.sleep(25)
      expect(await mem.length()).toBe(1)
    }
    finally {
      mem.dispose()
    }

    // 2. DatabaseSessionStore honors custom __expiresAt > defaultTtl (rememberMe)
    const rows = new Map<string, { payload: string, last_activity: number }>()
    const dbStore = new DatabaseSessionStore({
      async findSession(sid) { return rows.get(sid) ?? null },
      async upsertSession(sid, payload, lastActivity) { rows.set(sid, { payload, last_activity: lastActivity }) },
      async deleteSession(sid) { rows.delete(sid) },
      async getAllSessions() { return Array.from(rows.entries()).map(([id, r]) => ({ id, ...r })) },
      async deleteExpiredSessions() {},
      async countSessions() { return rows.size },
      async clearAllSessions() { rows.clear() },
    }, 10) // short 10s defaultTtl
    try {
      // Remember-me session with 1 hour TTL, last_activity 1 minute ago (> 10s defaultTtl!)
      rows.set('remember', {
        payload: JSON.stringify({ userId: 'u-7', __expiresAt: Date.now() + 3600_000 }),
        last_activity: Date.now() - 60_000,
      })
      const loaded = await dbStore.get('remember')
      expect(loaded?.userId).toBe('u-7')
      const allDb = await dbStore.all()
      expect(allDb.remember?.userId).toBe('u-7')
    }
    finally {
      dbStore.dispose()
    }

    // 3. RedisSessionStore caches dialect & batches mget / del
    const kv = new Map<string, string>()
    let setCalls = 0
    let mgetCalls = 0
    let delCalls = 0
    const redis = new RedisSessionStore({
      async get(k) { return kv.get(k) ?? null },
      async mget(keys: string[]) {
        mgetCalls++
        return keys.map(k => kv.get(k) ?? null)
      },
      async set(k, v, opt) {
        setCalls++
        if (opt === 'EX')
          throw new Error('node-redis style only')
        kv.set(k, v)
      },
      async del(keys) {
        delCalls++
        const list = Array.isArray(keys) ? keys : [keys]
        for (const k of list) kv.delete(k)
        return list.length
      },
      async expire() { return 1 },
      async keys() { return Array.from(kv.keys()) },
    })

    await redis.set('r1', { a: 1 }) // tries 'ex-args' (fail), then 'ex-obj' (succeeds & cached!) -> 2 calls
    await redis.set('r2', { a: 2 }) // uses cached 'ex-obj' directly -> 1 call
    expect(setCalls).toBe(3)

    const allRedis = await redis.all()
    expect(mgetCalls).toBe(1)
    expect(allRedis.r1?.a).toBe(1)
    expect(allRedis.r2?.a).toBe(2)

    await redis.clear()
    expect(delCalls).toBe(1)
    expect(kv.size).toBe(0)
  })

  it('ServiceProviderManager shuts down in reverse boot order, skips unloaded deferred providers, evaluates isDeferred(), and wires built-in provider dependencies', async () => {
    const container = new Container()
    const mgr = new DefaultServiceProviderManager(container)
    const events: string[] = []

    class A extends BaseServiceProvider {
      readonly name = 'a'
      register() {}
      boot() { events.push('boot:a') }
      shutdown() { events.push('shutdown:a') }
    }
    class B extends BaseServiceProvider {
      readonly name = 'b'
      readonly dependencies = ['a'] as const
      register() {}
      boot() { events.push('boot:b') }
      shutdown() { events.push('shutdown:b') }
    }
    class UnloadedDeferred extends BaseDeferredServiceProvider {
      readonly name = 'deferred'
      provides() { return ['neverUsed'] }
      register() { events.push('register:deferred') }
      shutdown() { events.push('shutdown:deferred') }
    }
    class EagerDespiteInterface extends BaseDeferredServiceProvider {
      readonly name = 'eager-flag'
      provides() { return ['eagerToken'] }
      override isDeferred() { return false }
      register() { events.push('register:eager-flag') }
      boot() { events.push('boot:eager-flag') }
      shutdown() { events.push('shutdown:eager-flag') }
    }

    // Register B before A to verify reverse BOOT order (not reverse registration order!)
    mgr.register(new B())
    mgr.register(new A())
    mgr.register(new UnloadedDeferred())
    mgr.register(new EagerDespiteInterface())

    await mgr.boot()
    expect(events).toEqual(['register:eager-flag', 'boot:a', 'boot:b', 'boot:eager-flag'])

    await mgr.shutdown()
    // Unloaded deferred provider was NEVER shut down; shutdown ran in exact reverse boot order!
    expect(events.slice(4)).toEqual(['shutdown:eager-flag', 'shutdown:b', 'shutdown:a'])

    // Built-in providers wire real constructor dependencies (not undefined!)
    const appContainer = new Container()
    const appMgr = new DefaultServiceProviderManager(appContainer)
    appMgr
      .register(new ConfigServiceProvider())
      .register(new LoggingServiceProvider())
      .register(new DatabaseServiceProvider())
      .register(new CacheServiceProvider())
      .register(new AuthServiceProvider())
    await appMgr.boot()

    const authGuard = appContainer.resolve<any>('authGuard')
    expect(authGuard.auth).toBeDefined()
    expect(authGuard.auth.jwt.config).toBeDefined()
    expect(authGuard.auth.userRepo.db).toBeDefined()
    const cacheMgr = appContainer.resolve<any>('cache')
    expect(cacheMgr.store).toBeDefined()
  })
})
