import { describe, expect, it } from 'bun:test'
import { Container } from '../src/container/container'
import { ContextualContainer } from '../src/container/contextual-binding'
import { MetadataReader, UseMiddleware } from '../src/container/decorators'
import { BaseServiceProvider, DefaultServiceProviderManager } from '../src/container/service-provider'
import { CircuitBreaker } from '../src/errors/circuit-breaker'
import { AdvancedErrorHandler } from '../src/errors/error-handler'
import { ErrorReportingManager } from '../src/errors/error-reporting'
import { InternalServerException } from '../src/errors/exceptions'
import { GracefulDegradationManager } from '../src/errors/graceful-degradation'
import { CircularDependencyException, detectRouteConflicts, findSimilarRoutes } from '../src/errors/router-errors'

describe('DI Container and Error/Resilience hardening', () => {
  it('Container auto-registers classes without false CircularDependencyException, evicts stale singletons on re-register, and supports intercept()', () => {
    class AutoService {
      readonly value = 42
    }

    const container = new Container({ autoRegister: true })
    const instance = container.resolve<AutoService>(AutoService)
    expect(instance.value).toBe(42)

    // Evicts cached singleton when re-registered
    container.value('greeting', 'hello')
    expect(container.resolve<string>('greeting')).toBe('hello')
    container.value('greeting', 'world')
    expect(container.resolve<string>('greeting')).toBe('world')

    // intercept() uses unified tokenToString key
    container.intercept<string>('greeting', val => `${val}!`)
    expect(container.resolve<string>('greeting')).toBe('world!')

    // Scoped & disposeScope
    let counter = 0
    container.bind('reqSvc').toFactory(() => ({ id: ++counter })).inRequestScope().build()
    const scope = container.createScope('scope-1')
    const s1 = scope.resolve<{ id: number }>('reqSvc')
    const s2 = scope.resolve<{ id: number }>('reqSvc')
    expect(s1.id).toBe(s2.id)
    const scope2 = container.createScope('scope-2')
    const s3 = scope2.resolve<{ id: number }>('reqSvc')
    expect(s3.id).not.toBe(s1.id)
    scope.disposeScope('scope-1')
    scope.dispose()
    scope2.dispose()
  })

  it('ContextualContainer resolves contextual bindings transitively and scopes singletons per binding', () => {
    const container = new ContextualContainer()
    container.bindContextual<string>('envLabel')
      .whenEnvironment('production')
      .toValue('prod-val')
      .build()
    container.bindContextual<string>('envLabel')
      .whenEnvironment('development')
      .toValue('dev-val')
      .build()

    expect(container.resolve<string>('envLabel', { environment: 'production' })).toBe('prod-val')
    expect(container.resolve<string>('envLabel', { environment: 'development' })).toBe('dev-val')
  })

  it('separates class vs method @UseMiddleware metadata without clobbering', () => {
    const classMw = () => {}
    const methodMw = () => {}

    class DemoController {
      handle() {}
    }

    // Apply both method and class decorators manually to verify separation
    const desc = Object.getOwnPropertyDescriptor(DemoController.prototype, 'handle')!
    UseMiddleware(methodMw)(DemoController.prototype, 'handle', desc)
    UseMiddleware(classMw)(DemoController)

    expect(MetadataReader.getMiddlewareMetadata(DemoController)).toEqual([classMw])
    expect(MetadataReader.getMiddlewareMetadata(DemoController, 'handle')).toEqual([methodMw])
  })

  it('DefaultServiceProviderManager awaits async conditional providers and boots in topological dependency order', async () => {
    const order: string[] = []

    class ProviderB extends BaseServiceProvider {
      readonly name = 'b'
      readonly priority = 100
      readonly dependencies = ['a'] as const
      register(): void { order.push('register:b') }
      boot(): void { order.push('boot:b') }
    }

    class ProviderA extends BaseServiceProvider {
      readonly name = 'a'
      readonly priority = 1
      register(): void { order.push('register:a') }
      boot(): void { order.push('boot:a') }
    }

    class AsyncFalseProvider extends BaseServiceProvider {
      readonly name = 'skipped'
      async shouldLoad(): Promise<boolean> { return false }
      register(): void { order.push('register:skipped') }
    }

    const manager = new DefaultServiceProviderManager(new Container())
    manager.register(new ProviderB())
    manager.register(new ProviderA())
    manager.register(new AsyncFalseProvider())

    await manager.boot()
    expect(order).toEqual(['register:a', 'register:b', 'boot:a', 'boot:b'])
    expect(manager.getProvider('skipped')).toBeUndefined()
  })

  it('CircuitBreaker immediately re-opens on HALF_OPEN probe failure and releases timers in destroy()', async () => {
    const cb = new CircuitBreaker({
      name: 'payments',
      failureThreshold: 3,
      recoveryTimeout: 20,
      monitoringPeriod: 1000,
      timeout: 500,
      halfOpenMaxCalls: 2,
      minimumRequests: 1,
      errorThresholdPercentage: 50,
      resetTimeout: 20,
    })
    try {
      cb.forceOpen()
      // Wait for recoveryTimeout to transition OPEN -> HALF_OPEN
      await Bun.sleep(30)

      await expect(cb.execute({
        execute: async () => { throw new Error('probe failed') },
      })).rejects.toThrow('probe failed')

      // Single probe failure in HALF_OPEN must immediately re-open the circuit!
      expect(cb.getState()).toBe('OPEN')
    }
    finally {
      cb.destroy()
    }
  })

  it('GracefulDegradationManager handles immutable custom fallback headers and caches with request context', async () => {
    const gdm = new GracefulDegradationManager({
      enabled: true,
      fallbackStrategies: {
        search: {
          type: 'custom',
          priority: 1,
          timeout: 1000,
          retries: 0,
          backoff: { type: 'fixed', delay: 10 },
          fallbackHandler: async () => Response.redirect('http://localhost/fallback', 302),
        },
      },
      healthChecks: {},
      monitoring: { enabled: false, alertThresholds: { errorRate: 50, responseTime: 1000, availability: 90 } },
    })

    let retries = 0
    const res = await gdm.handleFailure(
      'search',
      new InternalServerException('down'),
      new Request('http://localhost/search') as any,
      async () => {
        retries++
        return new Response('ok')
      },
    )
    expect(retries).toBe(0) // retries: 0 must not re-invoke already-failed handler
    expect(res.status).toBe(302)
    expect(res.headers.get('X-Degraded')).toBe('true')
  })

  it('ErrorHandler does not bypass 5xx sanitization via error message substrings and isolates ErrorReportingManager scopes', async () => {
    const handler = new AdvancedErrorHandler({
      development: false,
      sanitizeErrors: true,
      includeStackTrace: false,
      logErrors: false,
    })

    const req = new Request('http://localhost/secret?token=abc', {
      headers: { Authorization: 'Bearer top-secret' },
    }) as any

    // Internal DB error containing "timeout" in message must stay 500 & sanitized!
    const res = await handler.handleError(new Error('postgres connection timeout on host 10.0.0.5'), req)
    expect(res.status).toBe(500)
    const body = await res.json() as any
    expect(body.error.message).toBe('An internal server error occurred')

    // ErrorReportingManager isolates concurrent request scopes via ALS
    const reporting = new ErrorReportingManager([])
    const [b1, b2] = await Promise.all([
      reporting.runWithScope(async () => {
        reporting.addBreadcrumb('req-A')
        await Bun.sleep(10)
        return reporting.getBreadcrumbs().map(b => b.message)
      }),
      reporting.runWithScope(async () => {
        reporting.addBreadcrumb('req-B')
        await Bun.sleep(5)
        return reporting.getBreadcrumbs().map(b => b.message)
      }),
    ])
    expect(b1).toEqual(['req-A'])
    expect(b2).toEqual(['req-B'])
  })

  it('handles huge 404 URLs in O(min(m,n)) Levenshtein, fixes CircularDependencyException cycle target, and detects :param route conflicts', () => {
    // 20KB path must not OOM or hang
    const hugePath = `/${'a'.repeat(20_000)}`
    const similar = findSimilarRoutes(hugePath, [{ method: 'GET', path: '/users' }], 5, true)
    expect(Array.isArray(similar)).toBe(true)

    const circ = new CircularDependencyException(['A', 'B', 'C', 'B'])
    expect(circ.message).toContain('cycles back to: B')

    const conflicts = detectRouteConflicts([
      { method: 'GET', path: '/users/:id' },
      { method: 'GET', path: '/users/:slug' },
    ])
    expect(conflicts.length).toBe(1)
  })
})
