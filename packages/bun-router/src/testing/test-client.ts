import type { Router } from '../router/router'
import type { EnhancedRequest } from '../types'
import type { TestResponseWrapper } from './test-response'
import type { TestClientConfig, TestRequestOptions } from './types'
import { TestRequestBuilder } from './test-request'
import { createTestResponse } from './test-response'

/**
 * Test client for making HTTP requests to router instances
 */
export class TestClient {
  private router: Router
  private config: TestClientConfig
  private defaultHeaders: Record<string, string>

  constructor(router: Router, config: TestClientConfig = {}) {
    this.router = router
    this.config = {
      baseUrl: 'http://localhost:3000',
      timeout: 5000,
      followRedirects: true,
      validateStatus: (status: number) => status >= 200 && status < 300,
      ...config,
    }
    this.defaultHeaders = config.defaultHeaders || {}
  }

  /**
   * Make a GET request
   */
  async get(path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    return this.request('GET', path, options)
  }

  /**
   * Make a POST request
   */
  async post(path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    return this.request('POST', path, options)
  }

  /**
   * Make a PUT request
   */
  async put(path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    return this.request('PUT', path, options)
  }

  /**
   * Make a PATCH request
   */
  async patch(path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    return this.request('PATCH', path, options)
  }

  /**
   * Make a DELETE request
   */
  async delete(path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    return this.request('DELETE', path, options)
  }

  /**
   * Make an OPTIONS request
   */
  async options(path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    return this.request('OPTIONS', path, options)
  }

  /**
   * Make a HEAD request
   */
  async head(path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    return this.request('HEAD', path, options)
  }

  /**
   * Make a request with custom method
   */
  async request(method: string, path: string, options: TestRequestOptions = {}): Promise<TestResponseWrapper> {
    // Merge default headers
    const headers = { ...this.defaultHeaders, ...options.headers }
    const requestOptions = { ...options, headers }

    // Build the test request with configured baseUrl
    const request = new TestRequestBuilder(method, path, requestOptions, this.config.baseUrl || 'http://localhost:3000').build()

    let timeoutId: ReturnType<typeof setTimeout> | undefined
    try {
      const timeoutMs = this.config.timeout
      const responsePromise = this.handleRequest(request)
      const response = timeoutMs && timeoutMs > 0
        ? await Promise.race([
            responsePromise,
            new Promise<never>((_resolve, reject) => {
              timeoutId = setTimeout(() => reject(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
            }),
          ])
        : await responsePromise

      return await createTestResponse(response)
    }
    catch (error) {
      throw new Error(`Test request failed: ${error instanceof Error ? error.message : 'Unknown error'}`)
    }
    finally {
      if (timeoutId !== undefined)
        clearTimeout(timeoutId)
    }
  }

  /**
   * Handle request through the real router when available (supporting {param}, :param, groups, string middleware, etc.)
   */
  private async handleRequest(request: EnhancedRequest): Promise<Response> {
    if (typeof (this.router as any).handleRequest === 'function') {
      const response = await (this.router as any).handleRequest(request)
      if (response.status !== 404) {
        return response
      }
      // Fall back to :param matching if router registered Express-style :param routes
      const url = new URL(request.url)
      const colonMatch = this.findMatchingRoute(request.method, url.pathname)
      if (!colonMatch) {
        return response
      }
      request.params = { ...request.params, ...colonMatch.params }
      return await this.executeMiddlewareChain(request, colonMatch.route)
    }

    // Fallback for lightweight mock routers without handleRequest()
    const url = new URL(request.url)
    const matchResult = this.findMatchingRoute(request.method, url.pathname)

    if (!matchResult) {
      return new Response('Not Found', { status: 404 })
    }

    const { route, params } = matchResult
    request.params = { ...request.params, ...params }

    try {
      const response = await this.executeMiddlewareChain(request, route)
      return response || new Response('No response', { status: 500 })
    }
    catch (error) {
      return new Response(
        JSON.stringify({ error: error instanceof Error ? error.message : 'Internal Server Error' }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }
  }

  /**
   * Find matching route for the request
   */
  private findMatchingRoute(method: string, pathname: string): { route: any, params: Record<string, string> } | null {
    for (const route of this.router.routes) {
      if (route.method.toLowerCase() !== method.toLowerCase()) {
        continue
      }

      const params = this.matchPath(route.path, pathname)
      if (params !== null) {
        return { route, params }
      }
    }
    return null
  }

  /**
   * Path matching supporting both :param and {param} syntax
   */
  private matchPath(pattern: string, pathname: string): Record<string, string> | null {
    const patternParts = pattern.split('/')
    const pathParts = pathname.split('/')

    if (patternParts.length !== pathParts.length) {
      return null
    }

    const params: Record<string, string> = {}

    for (let i = 0; i < patternParts.length; i++) {
      const patternPart = patternParts[i]
      const pathPart = pathParts[i]

      if (patternPart.startsWith(':')) {
        params[patternPart.slice(1)] = pathPart
      }
      else if (patternPart.startsWith('{') && patternPart.endsWith('}')) {
        const raw = patternPart.slice(1, -1).split(':')[0].replace(/\?$/, '')
        params[raw] = pathPart
      }
      else if (patternPart !== pathPart) {
        return null
      }
    }

    return params
  }

  /**
   * Execute middleware chain and route handler
   */
  private async executeMiddlewareChain(request: EnhancedRequest, route: any): Promise<Response> {
    const middlewares = [...this.router.globalMiddleware, ...(route.middleware || [])]
    let index = 0

    const next = async (): Promise<Response | null> => {
      if (index < middlewares.length) {
        const middleware = middlewares[index++]
        if (typeof middleware === 'function') {
          return await middleware(request, next)
        }
        if (middleware && typeof middleware.handle === 'function') {
          return await middleware.handle(request, next)
        }
        return await next()
      }
      else {
        return await this.executeHandler(route.handler, request)
      }
    }

    const result = await next()
    return result || new Response('No response', { status: 500 })
  }

  /**
   * Execute route handler (function, { handle } object, or class constructor)
   */
  private async executeHandler(handler: any, request: EnhancedRequest): Promise<Response> {
    if (typeof handler === 'function') {
      if (handler.prototype && typeof handler.prototype.handle === 'function') {
        const instance = new handler()
        return await instance.handle(request)
      }
      return await handler(request)
    }
    else if (typeof handler === 'string') {
      throw new TypeError(`String handlers not supported in fallback test mode: ${handler}`)
    }
    else if (typeof handler === 'object' && handler !== null && typeof handler.handle === 'function') {
      return await handler.handle(request)
    }

    throw new Error('Invalid handler type')
  }

  /**
   * Set default headers for all requests
   */
  setDefaultHeaders(headers: Record<string, string>): TestClient {
    this.defaultHeaders = { ...this.defaultHeaders, ...headers }
    return this
  }

  /**
   * Set authorization header for all requests
   */
  auth(token: string, type: 'Bearer' | 'Basic' = 'Bearer'): TestClient {
    this.defaultHeaders.Authorization = `${type} ${token}`
    return this
  }

  /**
   * Set user agent for all requests
   */
  userAgent(userAgent: string): TestClient {
    this.defaultHeaders['User-Agent'] = userAgent
    return this
  }

  /**
   * Create a new test client with additional configuration
   */
  withConfig(config: Partial<TestClientConfig>): TestClient {
    return new TestClient(this.router, { ...this.config, ...config })
  }

  /**
   * Create a new test client with additional headers
   */
  withHeaders(headers: Record<string, string>): TestClient {
    return new TestClient(this.router, {
      ...this.config,
      defaultHeaders: { ...this.defaultHeaders, ...headers },
    })
  }

  /**
   * Get the router instance
   */
  getRouter(): Router {
    return this.router
  }

  /**
   * Get client configuration
   */
  getConfig(): TestClientConfig {
    return { ...this.config }
  }
}

/**
 * Create a test client for a router
 */
export function createTestClient(router: Router, config?: TestClientConfig): TestClient {
  return new TestClient(router, config)
}

/**
 * Test client factory with fluent API
 */
export const testClient = {
  /**
   * Create a test client for a router
   */
  for: (router: Router, config?: TestClientConfig): TestClient => createTestClient(router, config),

  /**
   * Create a test client with specific configuration
   */
  withConfig: (config: TestClientConfig): (router: Router) => TestClient => (router: Router): TestClient => createTestClient(router, config),

  /**
   * Create a test client with authentication
   */
  withAuth: (token: string, type: 'Bearer' | 'Basic' = 'Bearer'): (router: Router) => TestClient => (router: Router): TestClient =>
    createTestClient(router).auth(token, type),

  /**
   * Create a test client with custom headers
   */
  withHeaders: (headers: Record<string, string>): (router: Router) => TestClient => (router: Router): TestClient =>
    createTestClient(router).withHeaders(headers),
}
