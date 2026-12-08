import { describe, expect, it } from 'bun:test'
import {
  Container,
  ContextualContainer,
  createToken,
  DecoratorContainer,
  DefaultServiceProviderManager,
  EventServiceProvider,
  INJECT_METADATA_KEY,
  Injectable,
  MetadataReader,
  UseMiddleware,
  ValidationServiceProvider,
} from '../src/container'
import { CircularDependencyException } from '../src/errors/router-errors'

describe('P2-9a: DI Container, Contextual Binding, Service Providers & Decorators', () => {
  it('supports typed tokens, falsy values (0/false/""/null/undefined), resolveAsync, lazy Proxy, and lifecycle disposal hooks', async () => {
    const container = new Container()

    const PORT = createToken<number>('port')
    const ENABLED = createToken<boolean>('enabled')
    const EMPTY = createToken<string>('empty')
    const NULL_VAL = createToken<null>('null')
    const UNDEF_VAL = createToken<undefined>('undef')

    container.value(PORT, 0)
    container.value(ENABLED, false)
    container.value(EMPTY, '')
    container.value(NULL_VAL, null)
    container.value(UNDEF_VAL, undefined)

    expect(container.resolve(PORT)).toBe(0)
    expect(container.resolve(ENABLED)).toBe(false)
    expect(container.resolve(EMPTY)).toBe('')
    expect(container.resolve(NULL_VAL)).toBeNull()
    expect(container.resolve(UNDEF_VAL)).toBeUndefined()

    // Async factory resolution
    const ASYNC_CFG = createToken<{ ready: boolean }>('asyncCfg')
    container.bind(ASYNC_CFG).toFactory(async () => {
      await Bun.sleep(5)
      return { ready: true }
    }).inSingletonScope().build()
    expect(await container.resolveAsync(ASYNC_CFG)).toEqual({ ready: true })

    // Lazy Proxy defers instantiation until first property access
    let constructed = 0
    class HeavyService {
      label = 'heavy'
      constructor() {
        constructed++
      }
      greet(): string {
        return `hello:${this.label}`
      }
    }
    container.bind('heavy').to(HeavyService).inSingletonScope().lazy().build()
    const proxy = container.resolve<HeavyService>('heavy')
    expect(constructed).toBe(0)
    expect(proxy.greet()).toBe('hello:heavy')
    expect(constructed).toBe(1)

    // Lifecycle disposal hooks (onDestroy + Symbol.dispose + async disposeAsync)
    const destroyed: string[] = []
    container.bind('conn').toFactory(() => ({
      name: 'db',
      [Symbol.dispose]() {
        destroyed.push('symbol-dispose')
      },
    })).inSingletonScope().build()

    container.bind('customHook').toFactory(() => ({ id: 1 })).inSingletonScope().onDestroy(() => {
      destroyed.push('binding-onDestroy')
    }).build()

    container.resolve('conn')
    container.resolve('customHook')
    container.dispose()
    expect(destroyed).toContain('symbol-dispose')
    expect(destroyed).toContain('binding-onDestroy')
  })

  it('keys interceptors by exact Token identity (no Symbol collision) and prevents root scopedInstances leaks', () => {
    const container = new Container()
    const symA = Symbol('same')
    const symB = Symbol('same')

    container.value(symA, { v: 'a' })
    container.value(symB, { v: 'b' })
    container.addInterceptor(symA, (s: { v: string }) => ({ v: `${s.v}-intercepted` }))

    expect(container.resolve<{ v: string }>(symA)).toEqual({ v: 'a-intercepted' })
    expect(container.resolve<{ v: string }>(symB)).toEqual({ v: 'b' }) // NOT collided!

    // Resolving a request/scoped binding directly on root container must not leak into root.scopedInstances
    let created = 0
    container.bind('reqSvc').toFactory(() => ({ id: ++created })).inRequestScope().build()
    container.resolve('reqSvc')
    container.resolve('reqSvc')
    expect((container as any).scopedInstances.size).toBe(0)
    expect(created).toBe(2)

    // Inside an explicit scope, scoped instances ARE cached and cleaned up on disposeScope
    const scope = container.createScope('req-1')
    const s1 = scope.resolve<{ id: number }>('reqSvc')
    const s2 = scope.resolve<{ id: number }>('reqSvc')
    expect(s1).toBe(s2)
    scope.disposeScope()
    expect((scope as any).scopedInstances.size).toBe(0)
  })

  it('merges sparse @Inject metadata with design:paramtypes without losing non-decorated params', () => {
    const container = new Container()
    class Logger { name = 'logger' }
    container.singleton(Logger, Logger)
    container.value('dbUrl', 'postgres://local')

    class Service {
      constructor(public logger: Logger, public dbUrl: string) {}
    }

    // Simulate TypeScript emitDecoratorMetadata for param 0 and sparse @Inject for param 1
    const origGetMeta = Reflect.getMetadata
    Reflect.getMetadata = ((key: any, target: any) => {
      if (key === 'design:paramtypes' && target === Service) {
        return [Logger, String]
      }
      return undefined
    }) as any

    try {
      const sparse: any[] = []
      sparse[1] = { token: 'dbUrl' }
      ;(Service as any)[INJECT_METADATA_KEY] = sparse

      const svc = container.resolve(Service)
      expect(svc.logger).toBeInstanceOf(Logger)
      expect(svc.dbUrl).toBe('postgres://local')
    }
    finally {
      Reflect.getMetadata = origGetMeta
    }
  })

  it('hardens ContextualContainer cycle detection, whenTag, and createChild', () => {
    const ctx = new ContextualContainer()
    ctx.bindContextual('cycleA').whenEnvironment('development').toFactory(() => ctx.resolve('cycleA')).build()
    expect(() => ctx.resolve('cycleA')).toThrow(CircularDependencyException)

    // whenTag checks actual binding tags on parent token (not substring match on token name)
    class Mailer { constructor(public transport: string) {} }
    ;(Mailer as any)[INJECT_METADATA_KEY] = [{ token: 'transport' }]
    ctx.bind(Mailer).to(Mailer).withTags('notifications').build()
    ctx.bindContextual<string>('transport').whenTag('notifications').toValue('ses').build()
    ctx.value('transport', 'default')

    const mailer = ctx.resolve(Mailer)
    expect(mailer.transport).toBe('ses')

    // createChild returns a ContextualContainer inheriting parent contextual bindings
    ctx.forProduction<string>('mode').toValue('prod-fast').build()
    ctx.forDevelopment<string>('mode').toValue('dev-slow').build()
    const child = ctx.createChild()
    expect(child).toBeInstanceOf(ContextualContainer)
    expect(child.resolve<string>('mode', { environment: 'production' })).toBe('prod-fast')
  })

  it('keeps deferred ServiceProviders deferred during boot() and wires factory dependencies', async () => {
    const container = new Container()
    const manager = new DefaultServiceProviderManager(container)
    const deferred = new EventServiceProvider()
    const validation = new ValidationServiceProvider()

    manager.register(deferred)
    manager.register(validation)
    await manager.boot()

    // Deferred provider must NOT have registered yet
    expect(container.isBound('eventBus')).toBe(false)
    // Eager provider factory dependency wired properly
    const pipe = container.resolve<any>('validationPipe')
    expect(pipe).toBeDefined()

    // Now load deferred provider on demand
    await manager.loadDeferredProvider('eventBus')
    expect(container.isBound('eventBus')).toBe(true)
  })

  it('does not mask constructor errors in DecoratorContainer and preserves stacked @UseMiddleware', () => {
    const container = new DecoratorContainer()
    let calls = 0

    @Injectable({ scope: 'singleton' })
    class BrokenService {
      constructor() {
        calls++
        throw new Error('real constructor failure')
      }
    }

    expect(() => container.resolve(BrokenService)).toThrow('real constructor failure')
    expect(calls).toBe(1) // Must NOT catch and retry a second time!

    const mw1 = () => {}
    const mw2 = () => {}

    class DemoController {
      handle(): void {}
    }
    // Apply decorators manually (legacy signature) in bottom-up order as TS does
    UseMiddleware(mw2)(DemoController)
    UseMiddleware(mw1)(DemoController)
    expect(MetadataReader.getMiddlewareMetadata(DemoController)).toEqual([mw1, mw2])
  })
})
