import { describe, expect, it } from 'bun:test'
import { createModelBindingMiddleware, ModelBindingFactory, ModelBindingUtils } from '../src/model-binding/model-middleware'
import { ModelFactory, ModelRegistry, modelRegistry, ModelUtils } from '../src/model-binding/model-registry'
import { constraints, createModelResolver } from '../src/model-resolver-factory'
import { createValidationMiddleware, DatabaseRules, Validator } from '../src/validation/validator'

describe('Validator and Model Binding hardening', () => {
  it('validates regex with | and ,, restricts url to http/https, tightens integer/date/json, allows UUIDv7, and runs inline rules', async () => {
    const validator = new Validator()

    // Inline ValidationRule[] executes directly
    const inlineErrors = await validator.validate(
      { code: 'BAD' },
      {
        code: [{
          name: 'starts_with_ok',
          validate: val => typeof val === 'string' && val.startsWith('OK_'),
          message: 'Must start with OK_',
        }],
      },
    )
    expect(inlineErrors.code).toEqual(['Must start with OK_'])

    // regex: preserves | and ,
    const regexOk = await validator.validate({ tag: 'foo,bar' }, { tag: 'regex:^(foo|baz),[a-z]{3}$' })
    expect(Object.keys(regexOk)).toHaveLength(0)

    // url rejects javascript: and file:
    const badUrls = await validator.validate(
      { a: 'javascript:alert(1)', b: 'file:///etc/passwd', c: 'https://example.com' },
      { a: 'url', b: 'url', c: 'url' },
    )
    expect(badUrls.a).toBeDefined()
    expect(badUrls.b).toBeDefined()
    expect(badUrls.c).toBeUndefined()

    // integer rejects boolean, empty string, and floats
    const badInts = await validator.validate(
      { a: '', b: true, c: '3.14', d: '42' },
      { a: 'required|integer', b: 'integer', c: 'integer', d: 'integer' },
    )
    expect(badInts.a).toBeDefined()
    expect(badInts.b).toBeDefined()
    expect(badInts.c).toBeDefined()
    expect(badInts.d).toBeUndefined()

    // UUIDv7 accepted
    const v7 = await validator.validate({ id: '018f2b8a-1c2d-7abc-8def-0123456789ab' }, { id: 'uuid' })
    expect(Object.keys(v7)).toHaveLength(0)

    // Optional empty fields skip non-required rules
    const optionalOk = await validator.validate({ nickname: '' }, { nickname: 'email' })
    expect(Object.keys(optionalOk)).toHaveLength(0)

    // stopOnFirstFailure stops across fields
    const stopValidator = new Validator({ stopOnFirstFailure: true })
    const stopped = await stopValidator.validate({}, { a: 'required', b: 'required' })
    expect(Object.keys(stopped)).toEqual(['a'])

    // DatabaseRules fail closed instead of silently returning true
    await expect(DatabaseRules.unique.validate('a', [], 'email', {})).rejects.toThrow(/requires an external database implementation/)
    await expect(DatabaseRules.exists.validate('a', [], 'email', {})).rejects.toThrow(/requires an external database implementation/)
  })

  it('createValidationMiddleware strips undeclared keys and lets downstream errors propagate unwrapped', async () => {
    const mw = createValidationMiddleware({ name: 'required|string' })

    const req = new Request('http://localhost/users', { method: 'POST' }) as any
    req.jsonBody = { name: 'Alice', role: 'admin' }
    req.query = {}
    req.params = {}

    const downstreamErr = new Error('DB connection lost')
    await expect(
      mw(req, async () => {
        expect(req.validated).toEqual({ name: 'Alice' })
        expect(req.validated.role).toBeUndefined()
        throw downstreamErr
      }),
    ).rejects.toBe(downstreamErr)
  })

  it('ModelRegistry always runs validator on cache hits, rejects SQL injection identifiers, and fails closed on missing owner', async () => {
    const registry = new ModelRegistry()
    let resolves = 0
    registry.register('doc', {
      resolver: async (params) => {
        resolves++
        return { id: params.id, userId: 'owner-1' }
      },
      validator: ModelUtils.ownershipValidator('userId'),
      cache: { enabled: true, ttl: 60_000 },
    })

    // User 1 succeeds and populates cache
    const okRes = await registry.resolve('doc', { id: '1' }, { user: { id: 'owner-1' } } as any)
    expect(okRes.model).toEqual({ id: '1', userId: 'owner-1' })
    expect(resolves).toBe(1)

    // User 2 hits cache — MUST STILL BE DENIED by validator!
    const deniedRes = await registry.resolve('doc', { id: '1' }, { user: { id: 'attacker-2' } } as any)
    expect(deniedRes.model).toBeNull()
    expect(deniedRes.status).toBe(403)
    expect(resolves).toBe(1)

    // Missing model owner field fails closed
    const missingOwner = await ModelUtils.ownershipValidator('userId')(
      { id: '1' } as any,
      {},
      { user: { id: 'owner-1' } } as any,
    )
    expect(missingOwner.valid).toBe(false)
    expect(missingOwner.status).toBe(403)

    // ownedResource defaults cache to disabled
    const ownedCfg = ModelFactory.ownedResource('documents')
    expect(ownedCfg.cache?.enabled).toBe(false)

    // SQL injection identifiers rejected
    expect(() => ModelUtils.dbResolver('users; DROP TABLE users;--')).toThrow(/Invalid SQL table identifier/)
    expect(() => ModelUtils.dbResolver('users', 'id OR 1=1')).toThrow(/Invalid SQL column identifier/)
  })

  it('model binding middleware never overwrites authenticated req.user and fails closed on missing ownership', async () => {
    modelRegistry.register('user', {
      resolver: async params => ({ id: params.id, name: 'Target User' }),
    })
    modelRegistry.register('note', {
      resolver: async params => ({ id: params.noteId }), // no userId field!
    })

    const caller = { id: 'caller-99', roles: ['member'] }
    const req = new Request('http://localhost/users/target-1') as any
    req.user = caller
    req.params = { id: 'target-1' }

    const userMw = createModelBindingMiddleware([{ model: 'user', parameter: 'id', as: 'user' }])
    await userMw(req, async () => new Response('ok'))

    // Authenticated caller on req.user MUST remain intact!
    expect(req.user).toBe(caller)
    expect(req.models.user).toEqual({ id: 'target-1', name: 'Target User' })

    // ModelBindingFactory.user uses non-reserved alias targetUser
    const req2 = new Request('http://localhost/users/target-2') as any
    req2.user = caller
    req2.params = { id: 'target-2' }
    await ModelBindingFactory.user()(req2, async () => new Response('ok'))
    expect(req2.user).toBe(caller)
    expect(req2.targetUser).toEqual({ id: 'target-2', name: 'Target User' })

    // requireOwnership fails closed when model lacks userId
    const noteReq = new Request('http://localhost/notes/1') as any
    noteReq.user = caller
    noteReq.models = { note: { id: '1' } }
    const ownRes = await ModelBindingUtils.requireOwnership('note')(noteReq, async () => new Response('ok'))
    expect(ownRes.status).toBe(403)
  })

  it('scoped binding constraints fail closed on missing context and DB errors propagate instead of masking as 404', async () => {
    const dummyQuery = { where: () => dummyQuery }
    expect(() => constraints.belongsTo('org', 'org_id')(dummyQuery, {})).toThrow(/requires parent model/)
    expect(() => constraints.belongsToUser()(dummyQuery, {})).toThrow(/requires authenticated user/)

    const resolver = createModelResolver('items')
    resolver.queryBuilder = {
      select: () => ({
        from: () => ({
          where: () => ({
            first: async () => {
              throw new Error('ECONNREFUSED')
            },
          }),
        }),
      }),
    }
    await expect(resolver.find('1')).rejects.toThrow('ECONNREFUSED')
  })
})
