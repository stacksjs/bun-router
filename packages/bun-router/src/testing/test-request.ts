import type { EnhancedRequest, UploadedFile } from '../types'
import type { TestFile, TestRequestOptions } from './types'
import { createInMemoryCookieAccessor } from '../request/cookie-accessor'

/**
 * Creates a mock EnhancedRequest for testing
 */
export class TestRequestBuilder {
  private request: Partial<EnhancedRequest>
  private url: URL

  constructor(method: string, path: string, options: TestRequestOptions = {}, baseUrl = 'http://localhost:3000') {
    this.url = new URL(path, baseUrl)

    // Apply query parameters
    if (options.query) {
      Object.entries(options.query).forEach(([key, value]) => {
        if (Array.isArray(value)) {
          value.forEach(v => this.url.searchParams.append(key, v))
        }
        else {
          this.url.searchParams.set(key, value)
        }
      })
    }

    this.request = {
      method,
      url: this.url.toString(),
      headers: new Headers(options.headers || {}),
      params: {},
      query: this.parseQuery(this.url.searchParams),
      jsonBody: undefined,
      formBody: options.body && typeof options.body === 'object' ? options.body : undefined,
      files: options.files ? this.convertTestFiles(options.files) : undefined,
      session: options.session,
      user: options.user,
      context: options.context || {},
      requestId: `test-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      // A function, because that is what a real request carries: `ip` is a
      // macro on the server. A string here made every test request a shape
      // production never produces.
      ip: () => '127.0.0.1',
      userAgent: () => 'BunRouter-TestClient/1.0',
      cookies: createInMemoryCookieAccessor(options.cookies || {}),
      startTime: Date.now(),
      traceId: `trace-${Date.now()}`,
      spanId: `span-${Date.now()}`,
    }

    // Handle body based on content type
    this.handleBody(options.body)
  }

  private parseQuery(searchParams: URLSearchParams): Record<string, string | string[]> {
    const query: Record<string, string | string[]> = Object.create(null)

    for (const [key, value] of searchParams.entries()) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype')
        continue
      if (Object.hasOwn(query, key)) {
        if (Array.isArray(query[key])) {
          (query[key] as string[]).push(value)
        }
        else {
          query[key] = [query[key] as string, value]
        }
      }
      else {
        query[key] = value
      }
    }

    return query
  }

  private convertTestFiles(testFiles: TestFile[]): UploadedFile[] {
    return testFiles.map((file) => {
      let arrayBuffer: ArrayBuffer
      if (file.content instanceof ArrayBuffer) {
        arrayBuffer = file.content
      }
      else if (ArrayBuffer.isView(file.content)) {
        arrayBuffer = file.content.buffer.slice(
          file.content.byteOffset,
          file.content.byteOffset + file.content.byteLength,
        ) as ArrayBuffer
      }
      else {
        const encoded = new TextEncoder().encode(String(file.content))
        arrayBuffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer
      }

      return {
        fieldName: file.fieldName,
        originalName: file.filename,
        filename: `test-${Date.now()}-${file.filename}`,
        path: `/tmp/test-uploads/${file.filename}`,
        size: arrayBuffer.byteLength,
        mimetype: file.mimetype || 'application/octet-stream',
        buffer: arrayBuffer,
      }
    })
  }

  private handleBody(body: any): void {
    if (!body)
      return

    const contentType = this.request.headers?.get('content-type') || ''

    if (contentType.includes('application/json') || typeof body === 'object') {
      this.request.jsonBody = body
      if (!this.request.headers?.has('content-type')) {
        this.request.headers?.set('content-type', 'application/json')
      }
    }
    else if (contentType.includes('application/x-www-form-urlencoded')) {
      this.request.formBody = body
    }
  }

  /**
   * Set route parameters
   */
  params(params: Record<string, string>): TestRequestBuilder {
    this.request.params = { ...this.request.params, ...params }
    return this
  }

  /**
   * Set request headers
   */
  headers(headers: Record<string, string>): TestRequestBuilder {
    Object.entries(headers).forEach(([key, value]) => {
      this.request.headers?.set(key, value)
    })
    return this
  }

  /**
   * Set authorization header
   */
  auth(token: string, type: 'Bearer' | 'Basic' = 'Bearer'): TestRequestBuilder {
    this.request.headers?.set('Authorization', `${type} ${token}`)
    return this
  }

  /**
   * Set user context
   */
  user(user: any): TestRequestBuilder {
    this.request.user = user
    return this
  }

  /**
   * Set session data
   */
  session(session: any): TestRequestBuilder {
    this.request.session = session
    return this
  }

  /**
   * Set cookies
   */
  cookies(cookies: Record<string, string>): TestRequestBuilder {
    const existingCookies = this.request.cookies?.getAll() || {}
    this.request.cookies = createInMemoryCookieAccessor({ ...existingCookies, ...cookies })
    return this
  }

  /**
   * Set context data
   */
  context(context: Record<string, any>): TestRequestBuilder {
    this.request.context = { ...this.request.context, ...context }
    return this
  }

  /**
   * Set JSON body
   */
  json(data: any): TestRequestBuilder {
    this.request.jsonBody = data
    this.request.headers?.set('content-type', 'application/json')
    return this
  }

  /**
   * Set form body
   */
  form(data: Record<string, any>): TestRequestBuilder {
    this.request.formBody = data
    this.request.headers?.set('content-type', 'application/x-www-form-urlencoded')
    return this
  }

  /**
   * Add uploaded files
   */
  files(files: TestFile[]): TestRequestBuilder {
    this.request.files = this.convertTestFiles(files)
    this.request.headers?.set('content-type', 'multipart/form-data')
    return this
  }

  /**
   * Set IP address
   */
  ip(ip: string): TestRequestBuilder {
    this.request.ip = () => ip
    return this
  }

  /**
   * Set user agent
   */
  userAgent(userAgent: string): TestRequestBuilder {
    this.request.userAgent = () => userAgent
    this.request.headers?.set('User-Agent', userAgent)
    return this
  }

  /**
   * Set CSRF token
   */
  csrf(token: string): TestRequestBuilder {
    this.request.csrfToken = token
    this.request.headers?.set('X-CSRF-Token', token)
    return this
  }

  /**
   * Build the final request object
   */
  build(): EnhancedRequest {
    const method = (this.request.method || 'GET').toUpperCase()
    const headers = new Headers(this.request.headers)

    // Serialize cookies into Cookie header if not already set
    const cookieEntries = Object.entries(this.request.cookies?.getAll() || {})
    if (cookieEntries.length > 0 && !headers.has('cookie')) {
      headers.set('cookie', cookieEntries.map(([k, v]) => `${k}=${v}`).join('; '))
    }

    const init: RequestInit = {
      method,
      headers,
    }

    // Fetch API forbids request body on GET and HEAD
    if (method !== 'GET' && method !== 'HEAD') {
      if (this.request.jsonBody !== undefined) {
        init.body = JSON.stringify(this.request.jsonBody)
      }
      else if (this.request.formBody) {
        const ct = headers.get('content-type') || ''
        if (ct.includes('application/x-www-form-urlencoded')) {
          const params = new URLSearchParams()
          Object.entries(this.request.formBody).forEach(([key, value]) => {
            params.append(key, String(value))
          })
          init.body = params.toString()
        }
        else {
          const formData = new FormData()
          Object.entries(this.request.formBody).forEach(([key, value]) => {
            formData.append(key, String(value))
          })
          // Let Fetch set the multipart boundary header automatically
          headers.delete('content-type')
          init.body = formData
        }
      }
    }

    const baseRequest = new Request(this.url.toString(), init)

    // Create enhanced request by attaching properties directly onto the Request instance
    const enhancedRequest = Object.assign(baseRequest, {
      params: this.request.params || {},
      query: this.request.query || {},
      jsonBody: this.request.jsonBody,
      formBody: this.request.formBody,
      files: this.request.files,
      session: this.request.session,
      user: this.request.user,
      context: this.request.context || {},
      requestId: this.request.requestId,
      ip: this.request.ip,
      userAgent: this.request.userAgent,
      cookies: this.request.cookies || createInMemoryCookieAccessor({}),
      csrfToken: this.request.csrfToken,
      startTime: this.request.startTime,
      traceId: this.request.traceId,
      spanId: this.request.spanId,
    })

    return enhancedRequest as EnhancedRequest
  }
}

/**
 * Helper functions for creating test requests
 */
export const testRequest = {
  get: (path: string, options?: TestRequestOptions): TestRequestBuilder =>
    new TestRequestBuilder('GET', path, options),

  post: (path: string, options?: TestRequestOptions): TestRequestBuilder =>
    new TestRequestBuilder('POST', path, options),

  put: (path: string, options?: TestRequestOptions): TestRequestBuilder =>
    new TestRequestBuilder('PUT', path, options),

  patch: (path: string, options?: TestRequestOptions): TestRequestBuilder =>
    new TestRequestBuilder('PATCH', path, options),

  delete: (path: string, options?: TestRequestOptions): TestRequestBuilder =>
    new TestRequestBuilder('DELETE', path, options),

  options: (path: string, options?: TestRequestOptions): TestRequestBuilder =>
    new TestRequestBuilder('OPTIONS', path, options),

  head: (path: string, options?: TestRequestOptions): TestRequestBuilder =>
    new TestRequestBuilder('HEAD', path, options),
}

/**
 * Create a mock request with minimal setup
 */
export function createMockRequest(
  method: string = 'GET',
  path: string = '/',
  options: TestRequestOptions = {},
): EnhancedRequest {
  return new TestRequestBuilder(method, path, options).build()
}
