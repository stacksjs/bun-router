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
      followRedirects: false,
      ...config,
    }
    this.defaultHeaders = { ...(config.defaultHeaders || {}) }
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
    const baseUrl = this.config.baseUrl || 'http://localhost:3000'
    const timeoutMs = options.timeout ?? this.config.timeout
    const followRedirects = options.followRedirects ?? this.config.followRedirects ?? false
    const maxRedirects = 10

    const executeSingle = async (reqMethod: string, reqPath: string, reqOpts: TestRequestOptions): Promise<Response> => {
      const headers = { ...this.defaultHeaders, ...reqOpts.headers }
      const requestOptions = { ...reqOpts, headers }
      const request = new TestRequestBuilder(reqMethod, reqPath, requestOptions, baseUrl).build()

      let timeoutId: ReturnType<typeof setTimeout> | undefined
      const responsePromise = this.handleRequest(request)
      try {
        if (timeoutMs && timeoutMs > 0) {
          // Attach a noop rejection handler so a late rejection after timeout never triggers unhandledRejection
          responsePromise.catch(() => {})
          return await Promise.race([
            responsePromise,
            new Promise<never>((_resolve, reject) => {
              timeoutId = setTimeout(() => reject(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
            }),
          ])
        }
        return await responsePromise
      }
      finally {
        if (timeoutId !== undefined)
          clearTimeout(timeoutId)
      }
    }

    try {
      let currentMethod = method.toUpperCase()
      let currentPath = path
      let currentOptions = options
      let response = await executeSingle(currentMethod, currentPath, currentOptions)
      let hops = 0

      while (
        followRedirects
        && hops < maxRedirects
        && (response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308)
      ) {
        const location = response.headers.get('location')
        if (!location)
          break

        const resolvedUrl = new URL(location, new URL(currentPath, baseUrl))
        currentPath = `${resolvedUrl.pathname}${resolvedUrl.search}`
        if (response.status === 301 || response.status === 302 || response.status === 303) {
          currentMethod = 'GET'
          const { body: _droppedBody, files: _droppedFiles, ...restOpts } = currentOptions
          currentOptions = restOpts
        }
        hops++
        response = await executeSingle(currentMethod, currentPath, currentOptions)
      }

      if (this.config.validateStatus && !this.config.validateStatus(response.status)) {
        throw new Error(`Request failed with status code ${response.status}`)
      }

      const wrapped = await createTestResponse(response)
      if (hops > 0) {
        wrapped.redirected = true
      }
      return wrapped
    }
    catch (error) {
      throw new Error(`Test request failed: ${error instanceof Error ? error.message : 'Unknown error'}`)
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

      // Only run Express-style `:param` fallback when the router did NOT match any route itself
      // (prevents double-executing middleware & handlers when a matched `{param}` route legitimately returns 404!)
      const url = new URL(request.url)
      if (typeof (this.router as any).matchRoute === 'function') {
        const nativeMatch = (this.router as any).matchRoute(url.pathname, request.method, url.hostname)
        if (nativeMatch) {
          return response
        }
      }

      const colonMatch = this.findMatchingRoute(request.method, url.pathname)
      if (!colonMatch || !colonMatch.route?.path?.includes(':')) {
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
    return new TestClient(this.router, {
      ...this.config,
      ...config,
      defaultHeaders: { ...this.defaultHeaders, ...(config.defaultHeaders || {}) },
    })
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
