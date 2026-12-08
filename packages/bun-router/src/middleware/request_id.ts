import type { EnhancedRequest, NextFunction } from '../types'

const SAFE_REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/

export default class RequestId {
  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    // Only trust incoming X-Request-ID if it passes strict format/length validation
    const incoming = req.headers.get('X-Request-ID')
    const requestId = incoming && SAFE_REQUEST_ID_REGEX.test(incoming)
      ? incoming
      : crypto.randomUUID()

    // Store the request ID on the request object (configurable so re-entry doesn't throw)
    Object.defineProperty(req, 'requestId', {
      value: requestId,
      writable: false,
      enumerable: true,
      configurable: true,
    })

    // Continue to next middleware
    const response = await next()

    if (!response) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'X-Request-ID': requestId },
      })
    }

    // Short-circuit for 1xx (e.g. 101 Switching Protocols) or when already set
    if (response.status < 200 || response.headers.has('X-Request-ID')) {
      return response
    }

    // Fast-path: mutate headers in place to avoid materializing response body streams;
    // clone only if the Response has immutable headers (e.g. from fetch() / Response.redirect()).
    try {
      response.headers.set('X-Request-ID', requestId)
      return response
    }
    catch {
      const newHeaders = new Headers(response.headers)
      newHeaders.set('X-Request-ID', requestId)
      const body = response.status === 204 || response.status === 304 ? null : response.body
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      })
    }
  }
}
