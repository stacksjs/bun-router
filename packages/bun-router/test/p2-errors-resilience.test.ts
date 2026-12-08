import { describe, expect, it } from 'bun:test'
import {
  AdvancedErrorHandler,
  BadGatewayException,
  BadRequestException,
  CircuitBreaker,
  CircuitBreakerRegistry,
  ConflictException,
  createGracefulDegradationMiddleware,
  ErrorFactory,
  GatewayTimeoutException,
  GoneException,
  GracefulDegradationManager,
  InternalServerException,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
  ValidationException,
} from '../src/errors'

describe('P2-9b: Errors, RFC 9457 Problem Details, Circuit Breaker & Graceful Degradation', () => {
  it('supports Error.cause, 422 ValidationException, full HTTP exception suite, and RFC 9457 toProblemDetails()', async () => {
    const rootCause = new Error('ECONNREFUSED')
    const internal = new InternalServerException('DB down', rootCause)
    expect(internal.cause).toBe(rootCause)

    const validation = new ValidationException('Invalid input', { email: ['Required'] }, { requestId: 'req-42', url: '/users' })
    expect(validation.statusCode).toBe(422)

    const problemRes = validation.toProblemDetails({ typeBase: 'https://errors.example.com' })
    expect(problemRes.status).toBe(422)
    expect(problemRes.headers.get('content-type')).toContain('application/problem+json')
    expect(await problemRes.json()).toMatchObject({
      type: 'https://errors.example.com/validation-error',
      title: 'Validation',
      status: 422,
      detail: 'Invalid input',
      instance: '/users',
      code: 'VALIDATION_ERROR',
      requestId: 'req-42',
      errors: { email: ['Required'] },
    })

    // Full HTTP exception suite
    expect(new BadRequestException().statusCode).toBe(400)
    expect(new ConflictException().statusCode).toBe(409)
    expect(new GoneException().statusCode).toBe(410)
    expect(new PayloadTooLargeException('Too big', 1024).statusCode).toBe(413)
    expect(new UnsupportedMediaTypeException().statusCode).toBe(415)
    expect(new UnprocessableEntityException().statusCode).toBe(422)
    expect(new BadGatewayException().statusCode).toBe(502)
    expect(new GatewayTimeoutException().statusCode).toBe(504)
    expect(ErrorFactory.conflict('Already exists').statusCode).toBe(409)
  })

  it('merges request ErrorContext onto already-thrown RouterException and cleans up circuit breakers', async () => {
    const handler = new AdvancedErrorHandler({
      logErrors: false,
      circuitBreakers: [{
        name: 'billing',
        failureThreshold: 3,
        recoveryTimeout: 1000,
        timeout: 1000,
        monitoringPeriod: 1000,
        minimumRequests: 3,
        errorThresholdPercentage: 50,
        halfOpenMaxCalls: 2,
        resetTimeout: 1000,
      }],
    })

    const mw = handler.middleware()
    const req = new Request('http://localhost/orders/99') as any
    req.requestId = 'req-999'
    req.traceId = 'trace-abc'

    const res = await mw(req, async () => {
      throw new NotFoundException('Order not found')
    })

    expect(res.status).toBe(404)
    expect(res.headers.get('x-request-id')).toBe('req-999')
    expect(res.headers.get('x-trace-id')).toBe('trace-abc')
    const body = await res.json() as any
    expect(body.error.requestId).toBe('req-999')
    expect(body.error.traceId).toBe('trace-abc')

    await handler.cleanup()
  })

  it('prevents HALF_OPEN deadlock on non-tripping errors and cleans timers on registry.remove()', async () => {
    const breaker = new CircuitBreaker({
      name: 'payments',
      failureThreshold: 1,
      recoveryTimeout: 20,
      timeout: 1000,
      monitoringPeriod: 1000,
      minimumRequests: 1,
      errorThresholdPercentage: 50,
      halfOpenMaxCalls: 1,
      resetTimeout: 1000,
      shouldTripOnError: err => err.message !== 'client-400',
    })

    try {
      // Trip the breaker open
      await expect(breaker.execute({ execute: async () => { throw new Error('server-500') } })).rejects.toThrow('server-500')
      expect(breaker.getState()).toBe('OPEN')

      // Wait for HALF_OPEN recovery window
      await Bun.sleep(30)

      // Non-trippable error during HALF_OPEN must NOT deadlock the breaker!
      await expect(breaker.execute({ execute: async () => { throw new Error('client-400') } })).rejects.toThrow('client-400')
      expect(breaker.getState()).toBe('HALF_OPEN')

      // Next probe succeeds and closes the circuit
      const result = await breaker.execute({ execute: async () => 'recovered' })
      expect(result).toBe('recovered')
      expect(breaker.getState()).toBe('CLOSED')
    }
    finally {
      breaker.destroy()
    }

    const registry = new CircuitBreakerRegistry()
    const b = registry.register({
      name: 'temp',
      failureThreshold: 3,
      recoveryTimeout: 1000,
      timeout: 1000,
      monitoringPeriod: 1000,
      minimumRequests: 5,
      errorThresholdPercentage: 50,
      halfOpenMaxCalls: 2,
      resetTimeout: 1000,
    })
    expect(registry.remove('temp')).toBe(true)
    expect((b as any).cleanupTimer).toBeUndefined()
  })

  it('fixes GracefulDegradation cache key mismatch in middleware and serves staleWhileRevalidate entries', async () => {
    const config = {
      enabled: true,
      fallbackStrategies: {
        catalog: {
          type: 'cache' as const,
          priority: 1,
          timeout: 1000,
          retries: 0,
          backoff: { type: 'fixed' as const, delay: 0 },
          cacheConfig: {
            key: '{service}:{url}:{method}',
            ttl: 0.02, // 20ms
            staleWhileRevalidate: true,
          },
        },
      },
      healthChecks: {},
      monitoring: {
        enabled: false,
        alertThresholds: { errorRate: 50, responseTime: 5000, availability: 90 },
      },
    }

    // Middleware caches with request context -> subsequent failure hits cached entry!
    const mw = createGracefulDegradationMiddleware(config)
    const makeReq = () => {
      const req = new Request('http://localhost/catalog/items') as any
      req.context = { serviceName: 'catalog' }
      return req
    }

    const okRes = await mw(makeReq(), async () => new Response(JSON.stringify({ items: [1, 2, 3] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    expect(okRes.status).toBe(200)

    // Wait past 20ms TTL so entry is stale -> staleWhileRevalidate MUST serve STALE!
    await Bun.sleep(35)
    const staleRes = await mw(makeReq(), async () => {
      throw new InternalServerException('catalog down')
    })
    expect(staleRes.status).toBe(200)
    expect(staleRes.headers.get('X-Cache')).toBe('STALE')
    expect(staleRes.headers.get('X-Degraded')).toBe('true')
    expect(await staleRes.json()).toEqual({ items: [1, 2, 3] })

    // Verify staleWhileRevalidate: false rejects expired entry instead of serving stale
    const strictMgr = new GracefulDegradationManager({
      ...config,
      fallbackStrategies: {
        catalog: {
          ...config.fallbackStrategies.catalog,
          cacheConfig: {
            key: '{service}:{url}:{method}',
            ttl: 0.01,
            staleWhileRevalidate: false,
          },
        },
      },
    })
    const req = makeReq()
    strictMgr.cacheResponse('catalog', '{service}:{url}:{method}', { a: 1 }, 0.01, req)
    await Bun.sleep(25)
    await expect(
      strictMgr.handleFailure('catalog', new InternalServerException('down'), req, async () => {
        throw new InternalServerException('down')
      }),
    ).rejects.toThrow('down')
    strictMgr.stop()
  })
})
