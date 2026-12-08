import type { TestResponse } from './types'
import { expect } from 'bun:test'

/**
 * Test response wrapper with assertion helpers
 */
export class TestResponseWrapper implements TestResponse {
  public status: number
  public statusText: string
  public headers: Record<string, string>
  public body: any
  public text: string
  public json: any
  public cookies: Record<string, string>
  public cookieAttributes: Record<string, Record<string, string | boolean>>
  public redirected: boolean
  public url: string
  public ok: boolean
  public type: string

  private originalResponse: Response

  constructor(response: Response, body?: any) {
    this.originalResponse = response
    this.status = response.status
    this.statusText = response.statusText
    this.headers = this.parseHeaders(response.headers)
    const parsedCookies = this.parseCookiesWithAttributes(response.headers)
    this.cookies = parsedCookies.values
    this.cookieAttributes = parsedCookies.attributes
    this.redirected = response.redirected
    this.url = response.url
    this.ok = response.ok
    this.type = response.type
    this.body = body
    this.text = typeof body === 'string' ? body : (body === undefined || body === null ? '' : JSON.stringify(body))

    try {
      this.json = typeof body === 'string' ? JSON.parse(body) : body
    }
    catch {
      this.json = null
    }
  }

  private parseHeaders(headers: Headers): Record<string, string> {
    const result: Record<string, string> = {}
    headers.forEach((value, key) => {
      result[key.toLowerCase()] = value
    })
    return result
  }

  private parseCookiesWithAttributes(headers: Headers): {
    values: Record<string, string>
    attributes: Record<string, Record<string, string | boolean>>
  } {
    const setCookies: string[] = typeof (headers as any).getSetCookie === 'function'
      ? (headers as any).getSetCookie()
      : (() => {
          const raw = headers.get('set-cookie')
          if (!raw)
            return []
          // Split Set-Cookie headers without breaking on Expires=Mon, 01 Jan... commas
          return raw.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/)
        })()

    const values: Record<string, string> = Object.create(null)
    const attributes: Record<string, Record<string, string | boolean>> = Object.create(null)

    for (const cookie of setCookies) {
      const parts = cookie.split(';')
      const nameValue = parts[0].trim()
      const eqIdx = nameValue.indexOf('=')
      if (eqIdx > 0) {
        const name = nameValue.slice(0, eqIdx).trim()
        const value = nameValue.slice(eqIdx + 1).trim()
        if (name && name !== '__proto__' && name !== 'constructor' && name !== 'prototype') {
          values[name] = value
          const attrs: Record<string, string | boolean> = Object.create(null)
          for (let i = 1; i < parts.length; i++) {
            const part = parts[i].trim()
            if (!part)
              continue
            const attrEq = part.indexOf('=')
            if (attrEq === -1) {
              attrs[part.toLowerCase()] = true
            }
            else {
              attrs[part.slice(0, attrEq).trim().toLowerCase()] = part.slice(attrEq + 1).trim()
            }
          }
          attributes[name] = attrs
        }
      }
    }
    return { values, attributes }
  }

  /**
   * Assert response status
   */
  expectStatus(status: number): TestResponseWrapper {
    if (this.status !== status) {
      throw new Error(`Expected status ${status}, got ${this.status}`)
    }
    return this
  }

  /**
   * Assert response is successful (2xx)
   */
  expectSuccess(): TestResponseWrapper {
    if (!this.ok) {
      throw new Error(`Expected successful response, got ${this.status}`)
    }
    return this
  }

  /**
   * Assert response has specific header
   */
  expectHeader(name: string, value?: string): TestResponseWrapper {
    const headerValue = this.headers[name.toLowerCase()]
    if (headerValue === undefined) {
      throw new Error(`Expected header '${name}' to be present`)
    }
    if (value !== undefined && headerValue !== value) {
      throw new Error(`Expected header '${name}' to be '${value}', got '${headerValue}'`)
    }
    return this
  }

  /**
   * Assert response header matches a RegExp pattern
   */
  expectHeaderMatches(name: string, pattern: RegExp): TestResponseWrapper {
    const headerValue = this.headers[name.toLowerCase()]
    if (headerValue === undefined) {
      throw new Error(`Expected header '${name}' to be present`)
    }
    if (!pattern.test(headerValue)) {
      throw new Error(`Expected header '${name}' (${headerValue}) to match ${pattern}`)
    }
    return this
  }

  /**
   * Assert response body matches
   */
  expectBody(expectedBody: any): TestResponseWrapper {
    if (typeof expectedBody === 'string') {
      if (this.text !== expectedBody) {
        throw new Error(`Expected body '${expectedBody}', got '${this.text}'`)
      }
    }
    else {
      if (!Bun.deepEquals(this.json, expectedBody)) {
        throw new Error(`Expected body ${JSON.stringify(expectedBody)}, got ${JSON.stringify(this.json)}`)
      }
    }
    return this
  }

  /**
   * Assert response JSON matches (key-order independent via Bun.deepEquals)
   */
  expectJson(expectedJson: any): TestResponseWrapper {
    if (!Bun.deepEquals(this.json, expectedJson)) {
      throw new Error(`Expected JSON ${JSON.stringify(expectedJson)}, got ${JSON.stringify(this.json)}`)
    }
    return this
  }

  /**
   * Assert response JSON contains specific properties (recursive partial object match)
   */
  expectJsonContains(properties: Record<string, any>): TestResponseWrapper {
    if (typeof this.json !== 'object' || this.json === null) {
      throw new Error('Response is not a JSON object')
    }

    const assertPartialMatch = (actual: any, expected: any, path: string): void => {
      if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
        if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
          throw new Error(`Expected JSON property '${path}' to be an object, got ${JSON.stringify(actual)}`)
        }
        for (const [k, v] of Object.entries(expected)) {
          if (!Object.hasOwn(actual, k)) {
            throw new Error(`Expected JSON property '${path}.${k}' to be present`)
          }
          assertPartialMatch(actual[k], v, `${path}.${k}`)
        }
      }
      else if (Array.isArray(expected)) {
        if (!Bun.deepEquals(actual, expected)) {
          throw new Error(`Expected JSON property '${path}' to be ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
        }
      }
      else if (!Object.is(actual, expected)) {
        throw new Error(`Expected JSON property '${path}' to be '${expected}', got '${actual}'`)
      }
    }

    for (const [key, expectedValue] of Object.entries(properties)) {
      if (!Object.hasOwn(this.json, key)) {
        throw new Error(`Expected JSON property '${key}' to be present`)
      }
      assertPartialMatch(this.json[key], expectedValue, key)
    }

    return this
  }

  /**
   * Assert response has specific cookie
   */
  expectCookie(name: string, value?: string): TestResponseWrapper {
    const cookieValue = this.cookies[name]
    if (cookieValue === undefined) {
      throw new Error(`Expected cookie '${name}' to be present`)
    }
    if (value !== undefined && cookieValue !== value) {
      throw new Error(`Expected cookie '${name}' to be '${value}', got '${cookieValue}'`)
    }
    return this
  }

  /**
   * Assert response cookie has specific Set-Cookie attributes (e.g. `{ httponly: true, secure: true, samesite: 'Lax', path: '/' }`)
   */
  expectCookieAttributes(name: string, expected: Record<string, string | boolean>): TestResponseWrapper {
    const attrs = this.cookieAttributes[name]
    if (!attrs) {
      throw new Error(`Expected cookie '${name}' to be present`)
    }
    for (const [attrKey, expectedVal] of Object.entries(expected)) {
      const lowerKey = attrKey.toLowerCase()
      const actualVal = attrs[lowerKey]
      if (typeof expectedVal === 'boolean') {
        if (Boolean(actualVal) !== expectedVal) {
          throw new Error(`Expected cookie '${name}' attribute '${attrKey}' to be ${expectedVal}, got ${actualVal}`)
        }
      }
      else if (String(actualVal ?? '').toLowerCase() !== expectedVal.toLowerCase()) {
        throw new Error(`Expected cookie '${name}' attribute '${attrKey}' to be '${expectedVal}', got '${actualVal}'`)
      }
    }
    return this
  }

  /**
   * Assert response is a redirect
   */
  expectRedirect(url?: string): TestResponseWrapper {
    if (this.status < 300 || this.status >= 400) {
      throw new Error(`Expected redirect status (3xx), got ${this.status}`)
    }
    if (url) {
      const location = this.headers.location
      if (location !== url) {
        throw new Error(`Expected redirect to '${url}', got '${location}'`)
      }
    }
    return this
  }

  /**
   * Assert response contains validation errors
   */
  expectValidationError(field?: string, message?: string): TestResponseWrapper {
    if (this.status !== 422) {
      throw new Error(`Expected validation error status (422), got ${this.status}`)
    }

    if (field) {
      const errors = this.json?.errors || this.json?.message
      if (!errors || !errors[field]) {
        throw new Error(`Expected validation error for field '${field}'`)
      }

      if (message) {
        const fieldErrors = Array.isArray(errors[field]) ? errors[field] : [errors[field]]
        if (!fieldErrors.includes(message)) {
          throw new Error(`Expected validation error message '${message}' for field '${field}'`)
        }
      }
    }
    return this
  }

  /**
   * Assert response content type
   */
  expectContentType(contentType: string): TestResponseWrapper {
    const actualContentType = this.headers['content-type']
    if (!actualContentType || !actualContentType.includes(contentType)) {
      throw new Error(`Expected content type '${contentType}', got '${actualContentType}'`)
    }
    return this
  }

  /**
   * Assert response body contains text
   */
  expectBodyContains(text: string): TestResponseWrapper {
    if (!this.text.includes(text)) {
      throw new Error(`Expected body to contain '${text}'`)
    }
    return this
  }

  /**
   * Assert response body matches regex
   */
  expectBodyMatches(pattern: RegExp): TestResponseWrapper {
    if (!pattern.test(this.text)) {
      throw new Error(`Expected body to match pattern ${pattern}`)
    }
    return this
  }

  /**
   * Assert response JSON has specific structure
   */
  expectJsonStructure(structure: any): TestResponseWrapper {
    this.validateStructure(this.json, structure, 'root')
    return this
  }

  private validateStructure(data: any, structure: any, path: string): void {
    // Evaluate Jest-style asymmetric matchers ({ asymmetricMatch })
    if (structure && typeof structure === 'object' && typeof structure.asymmetricMatch === 'function') {
      if (!structure.asymmetricMatch(data)) {
        throw new Error(`Expected ${path} (${JSON.stringify(data)}) to match asymmetric matcher ${structure.toString?.() ?? ''}`)
      }
      return
    }

    // Evaluate Bun native asymmetric matchers (ExpectAny, ExpectStringContaining, etc.)
    if (structure && typeof structure === 'object') {
      const tag = Object.prototype.toString.call(structure)
      if (tag.startsWith('[object Expect') || structure.$$typeof) {
        try {
          expect(data).toEqual(structure)
        }
        catch {
          throw new Error(`Expected ${path} (${JSON.stringify(data)}) to match ${tag}`)
        }
        return
      }
    }

    if (Array.isArray(structure)) {
      if (!Array.isArray(data)) {
        throw new TypeError(`Expected ${path} to be an array`)
      }
      if (structure.length === 1) {
        for (let i = 0; i < data.length; i++) {
          this.validateStructure(data[i], structure[0], `${path}[${i}]`)
        }
      }
      else if (structure.length > 1) {
        if (data.length < structure.length) {
          throw new Error(`Expected ${path} to have at least ${structure.length} elements, got ${data.length}`)
        }
        for (let i = 0; i < structure.length; i++) {
          this.validateStructure(data[i], structure[i], `${path}[${i}]`)
        }
      }
    }
    else if (typeof structure === 'object' && structure !== null) {
      if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        throw new Error(`Expected ${path} to be an object`)
      }
      Object.keys(structure).forEach((key) => {
        if (!Object.hasOwn(data, key)) {
          throw new Error(`Expected ${path} to have property '${key}'`)
        }
        this.validateStructure(data[key], structure[key], `${path}.${key}`)
      })
    }
    else if (!Object.is(data, structure)) {
      throw new Error(`Expected ${path} to equal ${JSON.stringify(structure)}, got ${JSON.stringify(data)}`)
    }
  }

  /**
   * Get the original Response object
   */
  getOriginalResponse(): Response {
    return this.originalResponse
  }

  /**
   * Convert to JSON for easy inspection
   */
  toJSON(): any {
    return {
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
      body: this.body,
      json: this.json,
      cookies: this.cookies,
      redirected: this.redirected,
      url: this.url,
      ok: this.ok,
      type: this.type,
    }
  }
}

/**
 * Create a test response from a Response object (clones before reading so original Response stays readable)
 */
export async function createTestResponse(response: Response): Promise<TestResponseWrapper> {
  const readable = typeof response.clone === 'function' ? response.clone() : response
  const body = await readable.text()
  return new TestResponseWrapper(response, body)
}

/**
 * Create a mock response for testing
 */
export function createMockResponse(
  status: number = 200,
  body?: any,
  headers?: Record<string, string>,
): TestResponseWrapper {
  const responseHeaders = new Headers(headers)

  if (body && typeof body === 'object' && !responseHeaders.has('content-type')) {
    responseHeaders.set('content-type', 'application/json')
  }

  const response = new Response(
    body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null,
    {
      status,
      headers: responseHeaders,
    },
  )

  return new TestResponseWrapper(response, body)
}
