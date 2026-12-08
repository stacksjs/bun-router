import type { EnhancedRequest, UploadedFile } from '../types'
import type { TestFile, TestRequestOptions } from './types'
import { createInMemoryCookieAccessor } from '../request/cookie-accessor'

type BodyMode = 'none' | 'json' | 'form' | 'multipart' | 'raw'

function sanitizeUploadFilename(filename: string): string {
  const normalized = filename.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const cleaned = base.replace(/\.\./g, '').replace(/[^a-zA-Z0-9._-]/g, '_')
  return cleaned || 'upload.bin'
}

/**
 * Creates a mock EnhancedRequest for testing
 */
export class TestRequestBuilder {
  private request: Partial<EnhancedRequest>
  private url: URL
  private bodyMode: BodyMode = 'none'
  private rawBody?: RequestInit['body']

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
      formBody: undefined,
      files: options.files ? this.convertTestFiles(options.files) : undefined,
      session: options.session,
      user: options.user,
      context: options.context || {},
      requestId: `test-${crypto.randomUUID()}`,
      // A function, because that is what a real request carries: `ip` is a
      // macro on the server. A string here made every test request a shape
      // production never produces.
      ip: () => '127.0.0.1',
      userAgent: () => 'BunRouter-TestClient/1.0',
      cookies: createInMemoryCookieAccessor(options.cookies || {}),
      startTime: Date.now(),
      traceId: crypto.randomUUID(),
      spanId: crypto.randomUUID().slice(0, 16),
    }

    if (options.files && options.files.length > 0) {
      this.bodyMode = 'multipart'
    }

    // Handle body based on content type (preserves falsy values like "", 0, false)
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

      const safeName = sanitizeUploadFilename(file.filename)
      return {
        fieldName: file.fieldName,
        originalName: file.filename,
        filename: `test-${Date.now()}-${safeName}`,
        path: `/tmp/test-uploads/${safeName}`,
        size: arrayBuffer.byteLength,
        mimetype: file.mimetype || 'application/octet-stream',
        buffer: arrayBuffer,
      }
    })
  }

  private handleBody(body: any): void {
    if (body === undefined || body === null)
      return

    const contentType = (this.request.headers?.get('content-type') || '').toLowerCase()

    if (contentType.includes('application/x-www-form-urlencoded')) {
      this.bodyMode = 'form'
      this.request.jsonBody = undefined
      if (typeof body === 'string') {
        this.rawBody = body
        this.request.formBody = Object.fromEntries(new URLSearchParams(body).entries())
      }
      else if (body instanceof URLSearchParams) {
        this.rawBody = body.toString()
        this.request.formBody = Object.fromEntries(body.entries())
      }
      else {
        this.request.formBody = body
      }
      return
    }

    if (contentType.includes('multipart/form-data') || body instanceof FormData) {
      this.bodyMode = 'multipart'
      this.request.jsonBody = undefined
      if (body instanceof FormData) {
        this.rawBody = body
      }
      else if (typeof body === 'object') {
        this.request.formBody = body
      }
      return
    }

    if (contentType.includes('application/json')) {
      this.bodyMode = 'json'
      this.request.formBody = undefined
      if (typeof body === 'string') {
        // Do not double-stringify an already serialized JSON string
        this.rawBody = body
        try {
          this.request.jsonBody = JSON.parse(body)
        }
        catch {
          this.request.jsonBody = undefined
        }
      }
      else {
        this.request.jsonBody = body
      }
      return
    }

    if (
      typeof body === 'object'
      && !(body instanceof ArrayBuffer)
      && !ArrayBuffer.isView(body)
      && !(body instanceof Blob)
      && !(body instanceof URLSearchParams)
      && !(body instanceof ReadableStream)
    ) {
      if (this.bodyMode === 'multipart') {
        this.request.formBody = body
        return
      }
      this.bodyMode = 'json'
      this.request.jsonBody = body
      this.request.formBody = undefined
      if (!this.request.headers?.has('content-type')) {
        this.request.headers?.set('content-type', 'application/json')
      }
      return
    }

    // Raw body (string, number, boolean, Uint8Array, ArrayBuffer, Blob, URLSearchParams, ReadableStream)
    this.bodyMode = 'raw'
    this.request.jsonBody = undefined
    this.request.formBody = undefined
    this.rawBody = (typeof body === 'number' || typeof body === 'boolean') ? String(body) : body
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
    this.bodyMode = 'json'
    this.request.jsonBody = data
    this.request.formBody = undefined
    this.rawBody = undefined
    this.request.headers?.set('content-type', 'application/json')
    return this
  }

  /**
   * Set form body
   */
  form(data: Record<string, any>): TestRequestBuilder {
    this.bodyMode = 'form'
    this.request.formBody = data
    this.request.jsonBody = undefined
    this.rawBody = undefined
    this.request.headers?.set('content-type', 'application/x-www-form-urlencoded')
    return this
  }

  /**
   * Add uploaded files (builds a real FormData payload in build() with proper multipart boundary)
   */
  files(files: TestFile[]): TestRequestBuilder {
    this.bodyMode = 'multipart'
    this.request.files = this.convertTestFiles(files)
    this.request.jsonBody = undefined
    this.rawBody = undefined
    // Remove boundary-less content-type so Fetch/Request generates the proper boundary header
    this.request.headers?.delete('content-type')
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

    // Always synchronize Cookie header with the cookie accessor so .cookies() overrides stay in sync
    const cookieEntries = Object.entries(this.request.cookies?.getAll() || {})
    if (cookieEntries.length > 0) {
      const existingHeader = headers.get('cookie')
      const merged = new Map<string, string>()
      if (existingHeader) {
        for (const pair of existingHeader.split(';')) {
          const eqIdx = pair.indexOf('=')
          if (eqIdx > 0) {
            merged.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim())
          }
        }
      }
      for (const [k, v] of cookieEntries) {
        merged.set(k, v)
      }
      headers.set('cookie', Array.from(merged.entries()).map(([k, v]) => `${k}=${v}`).join('; '))
    }

    const init: RequestInit = {
      method,
      headers,
    }

    // Fetch API forbids request body on GET and HEAD
    if (method !== 'GET' && method !== 'HEAD') {
      if (this.bodyMode === 'json') {
        init.body = this.rawBody !== undefined ? this.rawBody : JSON.stringify(this.request.jsonBody)
      }
      else if (this.bodyMode === 'form') {
        if (this.rawBody !== undefined) {
          init.body = this.rawBody
        }
        else if (this.request.formBody) {
          const params = new URLSearchParams()
          Object.entries(this.request.formBody).forEach(([key, value]) => {
            if (Array.isArray(value)) {
              value.forEach(v => params.append(key, String(v)))
            }
            else if (value !== undefined) {
              params.append(key, String(value))
            }
          })
          init.body = params.toString()
        }
      }
      else if (this.bodyMode === 'multipart') {
        if (this.rawBody instanceof FormData) {
          headers.delete('content-type')
          init.body = this.rawBody
        }
        else {
          const formData = new FormData()
          if (this.request.formBody) {
            Object.entries(this.request.formBody).forEach(([key, value]) => {
              if (value !== undefined) {
                formData.append(key, String(value))
              }
            })
          }
          if (this.request.files) {
            for (const f of this.request.files) {
              const blob = new File([f.buffer], f.originalName, { type: f.mimetype })
              formData.append(f.fieldName, blob)
            }
          }
          // Let Fetch set the multipart boundary header automatically
          headers.delete('content-type')
          init.body = formData
        }
      }
      else if (this.bodyMode === 'raw' && this.rawBody !== undefined) {
        init.body = this.rawBody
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
