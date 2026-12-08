import { describe, expect, it } from 'bun:test'
import { extractModelParameters, parseRouteParameter } from '../src/model-binding'
import { ModelBindingUtils, withModelBinding } from '../src/model-binding/model-middleware'
import { ModelRegistry, modelRegistry, ModelUtils } from '../src/model-binding/model-registry'
import { Router } from '../src/router'
import {
  createValidationMiddleware,
  globalValidator,
  rule,
  Validator,
} from '../src/validation/validator'

describe('P2-7: Validation & Unified Model Binding', () => {
  describe('Validator hardening and standard rules', () => {
    it('prevents nested mass-assignment bypass by keeping only leaf validated paths', async () => {
      const mw = createValidationMiddleware({
        'user.name': 'required|string',
        'items.*.title': 'required|string',
      })

      const req = new Request('http://localhost/profile', { method: 'POST' }) as any
      req.jsonBody = {
        user: { name: 'Alice', isAdmin: true, role: 'superadmin' },
        items: [
          { title: 'First', price: 0 },
          { title: 'Second', secret: 'leak' },
        ],
        injected: 'nope',
      }
      req.query = {}
      req.params = {}

      await mw(req, async () => new Response('ok'))
      expect(req.validated).toEqual({
        user: { name: 'Alice' },
        items: [{ title: 'First' }, { title: 'Second' }],
      })
      expect(req.validated.user.isAdmin).toBeUndefined()
      expect(req.validated.items[0].price).toBeUndefined()
      expect(req.validated.injected).toBeUndefined()
    })

    it('validates wildcard array paths (`items.*.name`, `tags.*`) and `distinct`', async () => {
      const validator = new Validator({
        customMessages: {
          'items.*.qty.min': 'Quantity for :field must be at least :value.',
        },
      })

      const errors = await validator.validate(
        {
          items: [
            { name: 'Book', qty: 2 },
            { name: '', qty: 0 },
          ],
          tags: ['bun', 'router', 'bun'],
        },
        {
          'items.*.name': 'required|string',
          'items.*.qty': 'required|integer|min:1',
          'tags.*': 'required|string|distinct',
        },
      )

      expect(errors['items.1.name']).toBeDefined()
      expect(errors['items.1.qty']).toEqual(['Quantity for items.1.qty must be at least 1.'])
      expect(errors['tags.0']).toBeDefined()
      expect(errors['tags.2']).toBeDefined()
      expect(errors['tags.1']).toBeUndefined()
    })

    it('parses `regex:a|b|nullable` without swallowing modifier tokens', async () => {
      const validator = new Validator()
      const okNull = await validator.validate({ code: null }, { code: 'regex:^(foo|bar)$|nullable' })
      expect(Object.keys(okNull)).toHaveLength(0)

      const okVal = await validator.validate({ code: 'bar' }, { code: 'regex:^(foo|bar)$|nullable' })
      expect(Object.keys(okVal)).toHaveLength(0)

      const badVal = await validator.validate({ code: 'baz' }, { code: 'regex:^(foo|bar)$|nullable' })
      expect(badVal.code).toBeDefined()
    })

    it('inherits custom rules registered on globalValidator in createValidationMiddleware', async () => {
      globalValidator.registerRule({
        name: 'p2_even_number',
        validate: value => typeof value === 'number' && value % 2 === 0,
        message: 'The :field field must be even.',
      })

      const mw = createValidationMiddleware({ count: 'required|p2_even_number' })
      const req = new Request('http://localhost/test', { method: 'POST' }) as any
      req.jsonBody = { count: 3 }
      req.query = {}
      req.params = {}

      await expect(mw(req, async () => new Response('ok'))).rejects.toThrow(/Validation failed/)

      req.jsonBody = { count: 4 }
      const res = await mw(req, async () => new Response('ok'))
      expect(res?.status).toBe(200)
    })

    it('formats type-appropriate min/max/size messages and validates numeric, required_if, required_with, ip/ipv4/ipv6, starts_with, ends_with, gt/gte/lt/lte', async () => {
      const validator = new Validator()

      const typeMsgs = await validator.validate(
        { age: 12, tags: ['only-one'], name: 'ab', exact: [1, 2] },
        { age: 'min:18', tags: 'min:2', name: 'min:5', exact: 'size:3' },
      )
      expect(typeMsgs.age?.[0]).toContain('must be at least 18.')
      expect(typeMsgs.age?.[0]).not.toContain('characters')
      expect(typeMsgs.tags?.[0]).toContain('at least 2 items')
      expect(typeMsgs.name?.[0]).toContain('at least 5 characters')
      expect(typeMsgs.exact?.[0]).toContain('contain 3 items')

      const builtRules = {
        amount: rule().required().numeric().gt(0).lte(1000).build(),
        reason: rule().requiredIf('type', 'refund', 'void').string().build(),
        coupon: rule().requiredWith('discount').startsWith('SAVE_', 'VIP_').endsWith('_2026').build(),
        host4: rule().ipv4().build(),
        host6: rule().ipv6().build(),
        anyIp: rule().ip().build(),
        maxPrice: rule().number().gte('minPrice').build(),
      }

      const validData = await validator.validateOrFail(
        {
          type: 'refund',
          reason: 'damaged',
          discount: 10,
          coupon: 'SAVE_BIG_2026',
          amount: '49.95',
          host4: '192.168.1.1',
          host6: '2001:db8::1',
          anyIp: '::1',
          minPrice: 10,
          maxPrice: 25,
          extra: 'stripped',
        },
        builtRules,
      )
      expect(validData.amount).toBe('49.95')
      expect(validData.extra).toBeUndefined()

      const invalid = await validator.validate(
        {
          type: 'refund',
          reason: '',
          discount: 10,
          coupon: 'BAD_CODE',
          amount: 'not-a-num',
          host4: '999.1.1.1',
          host6: 'not-ipv6',
          anyIp: 'example.com',
          minPrice: 50,
          maxPrice: 20,
        },
        builtRules,
      )
      expect(invalid.amount).toBeDefined()
      expect(invalid.reason).toBeDefined()
      expect(invalid.coupon).toBeDefined()
      expect(invalid.host4).toBeDefined()
      expect(invalid.host6).toBeDefined()
      expect(invalid.anyIp).toBeDefined()
      expect(invalid.maxPrice).toBeDefined()
    })
  })

  describe('Unified model binding hardening', () => {
    it('isolates ModelRegistry per Router instance and enforces 401/403 status and scopedBindings ownership', async () => {
      const routerA = new Router()
      const routerB = new Router()

      routerA.modelRegistry.register('secretDoc', {
        resolver: async (params: Record<string, string>) => ({ id: params.secretDoc, userId: 'owner-1', title: 'Top Secret', secretKey: 'hidden' }),
        validator: ModelUtils.ownershipValidator('userId'),
        transformer: ModelUtils.omitFieldsTransformer(['userId', 'secretKey'] as any),
        cache: { enabled: true, ttl: 60_000 },
      })

      expect(routerA.modelRegistry.has('secretDoc')).toBe(true)
      expect(routerB.modelRegistry.has('secretDoc')).toBe(false)

      routerA.use(async (req, next) => {
        const uid = req.headers.get('x-user-id')
        if (uid)
          (req as any).user = { id: uid }
        return next()
      })
      routerA.use(routerA.implicitBinding())
      routerA.get('/docs/{secretDoc}', req => new Response(JSON.stringify((req as any).secretDoc)))

      // Unauthenticated -> 401 (NOT silently passed through or rewritten to 404)
      const res401 = await routerA.handleRequest(new Request('http://localhost/docs/1'))
      expect(res401.status).toBe(401)

      // Authorized owner -> 200 and transformed (secretKey/userId omitted)
      const res200 = await routerA.handleRequest(new Request('http://localhost/docs/1', {
        headers: { 'x-user-id': 'owner-1' },
      }))
      expect(res200.status).toBe(200)
      expect(await res200.json()).toEqual({ id: '1', title: 'Top Secret' })

      // Different user on CACHE HIT -> validator still runs against RAW pre-transform model (which still has userId!) -> 403!
      const res403 = await routerA.handleRequest(new Request('http://localhost/docs/1', {
        headers: { 'x-user-id': 'intruder-2' },
      }))
      expect(res403.status).toBe(403)

      // scopedBindings enforces child.parentId === parent.id
      const scopedRouter = new Router()
      scopedRouter.model('user', async id => ({ id, name: `User ${id}` }))
      scopedRouter.model('post', async id => (id === '10' ? { id: '10', userId: '1' } : { id: '20', userId: '2' }))
      scopedRouter.use(scopedRouter.implicitBinding())
      scopedRouter.use(scopedRouter.scopedBindings({ post: 'user' }))
      scopedRouter.get('/users/{user}/posts/{post}', () => new Response('ok'))

      expect((await scopedRouter.handleRequest(new Request('http://localhost/users/1/posts/10'))).status).toBe(200)
      expect((await scopedRouter.handleRequest(new Request('http://localhost/users/1/posts/20'))).status).toBe(404)
    })

    it('caches raw models before transformer in ModelRegistry', async () => {
      const reg = new ModelRegistry()
      let dbCalls = 0
      reg.register('account', {
        resolver: async (params) => {
          dbCalls++
          return { id: params.id, userId: 'u1', passwordHash: 'hash', email: 'a@b.com' }
        },
        validator: ModelUtils.ownershipValidator('userId'),
        transformer: ModelUtils.omitFieldsTransformer(['userId', 'passwordHash'] as any),
        cache: { enabled: true, ttl: 60_000 },
      })

      const first = await reg.resolve('account', { id: '1' }, { user: { id: 'u1' } } as any)
      expect(first.model).toEqual({ id: '1', email: 'a@b.com' })
      expect(dbCalls).toBe(1)

      // Cache hit still succeeds for owner u1 (because raw model retains userId for validator)
      const second = await reg.resolve('account', { id: '1' }, { user: { id: 'u1' } } as any)
      expect(second.model).toEqual({ id: '1', email: 'a@b.com' })
      expect(dbCalls).toBe(1)

      // Cache hit denies intruder u2 with 403
      const third = await reg.resolve('account', { id: '1' }, { user: { id: 'u2' } } as any)
      expect(third.model).toBeNull()
      expect(third.status).toBe(403)
      expect(dbCalls).toBe(1)
    })

    it('preserves 302 redirects in withModelBinding and caches in ModelBindingUtils.withCache', async () => {
      let calls = 0
      modelRegistry.register('p2RedirectModel', {
        resolver: async (params) => {
          calls++
          return params.id === '1' ? { id: '1', name: 'Item 1' } : null
        },
        errorHandling: {
          notFound: () => new Response(null, { status: 302, headers: { location: '/not-found-redirect' } }),
        },
      })

      class Controller {
        @withModelBinding([{ model: 'p2RedirectModel', parameter: 'id' }])
        async show(req: any): Promise<Response> {
          return new Response(JSON.stringify(req.models.p2RedirectModel), { status: 200 })
        }
      }

      const ctrl = new Controller()
      // Missing model returns 302 redirect (NOT swallowed or invoking show()!)
      const redirectRes = await ctrl.show({ params: { id: 'missing' } } as any)
      expect(redirectRes.status).toBe(302)
      expect(redirectRes.headers.get('location')).toBe('/not-found-redirect')

      // ModelBindingUtils.withCache caches resolved model across requests
      calls = 0
      const cachedMw = ModelBindingUtils.withCache('p2RedirectModel', 'id', { ttl: 60_000 })
      const req1 = { params: { id: '1' } } as any
      const req2 = { params: { id: '1' } } as any
      await cachedMw(req1, async () => new Response('ok'))
      await cachedMw(req2, async () => new Response('ok'))
      expect(calls).toBe(1)
      expect(req2.models.p2RedirectModel).toEqual({ id: '1', name: 'Item 1' })
    })

    it('parses optional and regex-constrained parameters in parseRouteParameter & extractModelParameters', () => {
      expect(parseRouteParameter('{user}')).toEqual({ name: 'user', key: undefined })
      expect(parseRouteParameter('{user?}')).toEqual({ name: 'user', key: undefined, optional: true })
      expect(parseRouteParameter('{post:slug}')).toEqual({ name: 'post', key: 'slug' })
      expect(parseRouteParameter('{id:[0-9]+}')).toEqual({ name: 'id', key: undefined, constraint: '[0-9]+' })
      expect(extractModelParameters('/users/{user}/times/{at:\\d{2}:\\d{2}}/{tab?}')).toEqual([
        { name: 'user', key: undefined },
        { name: 'at', key: undefined, constraint: '\\d{2}:\\d{2}' },
        { name: 'tab', key: undefined, optional: true },
      ])
    })
  })
})
