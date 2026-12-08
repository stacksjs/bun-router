import type { EnhancedRequest, Middleware, MiddlewareHandler, NextFunction } from '../types'
import type { MiddlewareTestContext } from './types'
import { mock } from 'bun:test'
import { createMockRequest } from './test-request'

export type TestableMiddleware = MiddlewareHandler | Middleware | (new () => Middleware)

function invokeTestableMiddleware(
  middleware: TestableMiddleware,
  req: EnhancedRequest,
  next: NextFunction,
): Promise<Response | null> | Response | null {
  if (typeof middleware === 'function') {
    if (middleware.prototype && typeof middleware.prototype.handle === 'function') {
      const instance = new (middleware as new () => Middleware)()
      return instance.handle(req, next)
    }
    return (middleware as MiddlewareHandler)(req, next)
  }
  if (middleware && typeof middleware.handle === 'function') {
    return middleware.handle(req, next)
  }
  throw new TypeError('Invalid middleware: expected a function or object with handle() method')
}

/**
 * Middleware testing utilities
 */
export class MiddlewareTester {
  private middleware: TestableMiddleware
  private context: MiddlewareTestContext

  constructor(middleware: TestableMiddleware) {
    this.middleware = middleware
    this.context = this.createContext()
  }

  private createContext(): MiddlewareTestContext {
    const request = createMockRequest()
    const next = mock(() => Promise.resolve(new Response('Next called', { status: 200 })))

    return {
      request,
      next,
    }
  }

  /**
   * Set up the test request
   */
  withRequest(request: EnhancedRequest): MiddlewareTester {
    this.context.request = request
    return this
  }

  /**
   * Set up a custom next function
   */
  withNext(nextFn: NextFunction): MiddlewareTester {
    this.context.next = mock(nextFn as () => Promise<Response | null>)
    return this
  }

  /**
   * Set up an error context
   */
  withError(error: Error): MiddlewareTester {
    this.context.error = error
    return this
  }

  /**
   * Execute the middleware and return the result (clears stale error and stores response)
   */
  async execute(): Promise<Response | null> {
    this.context.error = undefined
    this.context.response = undefined
    try {
      const result = await invokeTestableMiddleware(this.middleware, this.context.request, this.context.next)
      this.context.response = result ?? undefined
      return result
    }
    catch (error) {
      this.context.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  /**
   * Assert that next was called
   */
  expectNextCalled(times: number = 1): MiddlewareTester {
    if (this.context.next.mock.calls.length !== times) {
      throw new Error(`Expected next to be called ${times} times, but was called ${this.context.next.mock.calls.length} times`)
    }
    return this
  }

  /**
   * Assert that next was not called
   */
  expectNextNotCalled(): MiddlewareTester {
    if (this.context.next.mock.calls.length > 0) {
      throw new Error(`Expected next not to be called, but was called ${this.context.next.mock.calls.length} times`)
    }
    return this
  }

  /**
   * Assert that middleware threw an error
   */
  expectError(errorMessage?: string): MiddlewareTester {
    if (!this.context.error) {
      throw new Error('Expected middleware to throw an error, but no error was thrown')
    }
    if (errorMessage && this.context.error.message !== errorMessage) {
      throw new Error(`Expected error message "${errorMessage}", but got "${this.context.error.message}"`)
    }
    return this
  }

  /**
   * Get the test context
   */
  getContext(): MiddlewareTestContext {
    return this.context
  }

  /**
   * Reset the middleware tester
   */
  reset(): MiddlewareTester {
    this.context = this.createContext()
    return this
  }
}

/**
 * Create a middleware tester
 */
export function testMiddleware(middleware: TestableMiddleware): MiddlewareTester {
  return new MiddlewareTester(middleware)
}

/**
 * Mock middleware factory
 */
export const mockMiddleware = {
  /**
   * Create a middleware that always calls next
   */
  passthrough: (): MiddlewareHandler => mock(async (req, next) => await next()),

  /**
   * Create a middleware that returns a response without calling next
   */
  response: (status: number = 200, body?: any): MiddlewareHandler =>
    mock(async () => new Response(body ? JSON.stringify(body) : null, { status })),

  /**
   * Create a middleware that throws an error
   */
  error: (message: string = 'Middleware error'): MiddlewareHandler =>
    mock(async () => { throw new Error(message) }),

  /**
   * Create a middleware that modifies the request
   */
  modifyRequest: (modifier: (req: EnhancedRequest) => void): MiddlewareHandler =>
    mock(async (req, next) => {
      modifier(req)
      return await next()
    }),

  /**
   * Create a middleware that adds context
   */
  addContext: (key: string, value: any): MiddlewareHandler =>
    mock(async (req, next) => {
      req.context = req.context || {}
      req.context[key] = value
      return await next()
    }),

  /**
   * Create an authentication middleware mock
   */
  auth: (user?: any): MiddlewareHandler =>
    mock(async (req, next) => {
      if (user) {
        req.user = user
        return await next()
      }
      else {
        return new Response('Unauthorized', { status: 401 })
      }
    }),

  /**
   * Create a rate limiting middleware mock
   */
  rateLimit: (shouldLimit: boolean = false): MiddlewareHandler =>
    mock(async (_req, next) => {
      if (shouldLimit) {
        return new Response('Too Many Requests', { status: 429 })
      }
      return await next()
    }),

  /**
   * Create a CORS middleware mock
   */
  cors: (origin: string = '*'): MiddlewareHandler =>
    mock(async (_req, next) => {
      const response = await next()
      if (response) {
        response.headers.set('Access-Control-Allow-Origin', origin)
      }
      return response
    }),
}

/**
 * Middleware chain tester
 */
export class MiddlewareChainTester {
  private middlewares: TestableMiddleware[]
  private request: EnhancedRequest
  private finalHandler: () => Promise<Response>
  private executedOrder: number[] = []

  constructor(middlewares: TestableMiddleware[]) {
    this.middlewares = middlewares
    this.request = createMockRequest()
    this.finalHandler = mock(async () => new Response('Final handler', { status: 200 }))
  }

  /**
   * Set the request for the chain
   */
  withRequest(request: EnhancedRequest): MiddlewareChainTester {
    this.request = request
    return this
  }

  /**
   * Set the final handler
   */
  withFinalHandler(handler: () => Promise<Response>): MiddlewareChainTester {
    this.finalHandler = mock(handler)
    return this
  }

  /**
   * Execute the middleware chain and record actual executed middleware indices (guards against double next())
   */
  async execute(): Promise<Response | null> {
    this.executedOrder = []

    const dispatch = async (index: number): Promise<Response | null> => {
      if (index < this.middlewares.length) {
        this.executedOrder.push(index)
        let called = false
        const next: NextFunction = async () => {
          if (called) {
            throw new Error(`next() called multiple times in middleware at index ${index}`)
          }
          called = true
          return await dispatch(index + 1)
        }
        return await invokeTestableMiddleware(this.middlewares[index], this.request, next)
      }
      return await this.finalHandler()
    }

    return await dispatch(0)
  }

  /**
   * Get actual execution order of middlewares recorded during execute()
   */
  getExecutionOrder(): number[] {
    return [...this.executedOrder]
  }
}

/**
 * Create a middleware chain tester
 */
export function testMiddlewareChain(middlewares: TestableMiddleware[]): MiddlewareChainTester {
  return new MiddlewareChainTester(middlewares)
}

/**
 * Wrap a middleware in a callable spy that tracks invocations and forwards execution
 */
export function spyOnMiddleware(middleware: TestableMiddleware): ReturnType<typeof mock<MiddlewareHandler>> {
  return mock((req: EnhancedRequest, next: NextFunction) => invokeTestableMiddleware(middleware, req, next))
}

/**
 * Create a middleware spy that tracks calls
 */
export function createMiddlewareSpy(): {
  middleware: MiddlewareHandler
  spy: ReturnType<typeof mock>
} {
  const spy = mock(async (_req: EnhancedRequest, next: NextFunction) => {
    return await next()
  })

  return {
    middleware: spy,
    spy,
  }
}

export interface BenchmarkMiddlewareResult {
  averageTime: number
  minTime: number
  maxTime: number
  totalTime: number
}

/**
 * Test middleware performance
 */
export async function benchmarkMiddleware(
  middleware: TestableMiddleware,
  iterations: number = 1000,
): Promise<BenchmarkMiddlewareResult> {
  let totalTime = 0
  let minTime = Infinity
  let maxTime = -Infinity
  const next = mock(async () => new Response('OK'))

  for (let i = 0; i < iterations; i++) {
    const request = createMockRequest()
    const start = performance.now()
    await invokeTestableMiddleware(middleware, request, next)
    const elapsed = performance.now() - start
    totalTime += elapsed
    if (elapsed < minTime)
      minTime = elapsed
    if (elapsed > maxTime)
      maxTime = elapsed
  }

  const averageTime = iterations > 0 ? totalTime / iterations : 0

  return {
    averageTime,
    minTime: iterations > 0 ? minTime : 0,
    maxTime: iterations > 0 ? maxTime : 0,
    totalTime,
  }
}
