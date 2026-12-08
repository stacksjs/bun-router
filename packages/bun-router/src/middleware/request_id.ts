import type { EnhancedRequest, NextFunction } from '../types'
import { getNodeCrypto } from '../crypto'

const SAFE_REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/

export default class RequestId {
  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    // Only trust incoming X-Request-ID if it passes strict format/length validation
    const incoming = req.headers.get('X-Request-ID')
    const requestId = incoming && SAFE_REQUEST_ID_REGEX.test(incoming)
      ? incoming
      : getNodeCrypto().randomUUID()

    // Store the request ID on the request object (configurable so re-entry doesn't throw)
    Object.defineProperty(req, 'requestId', {
      value: requestId,
      writable: false,
      enumerable: true,
      configurable: true,
    })

    // Continue to next middleware
    const response = await next()

    // Add request ID to response headers
    if (!response) {
      return new Response('Not Found', { status: 404 })
    }
    const newHeaders = new Headers(response.headers)
    if (!newHeaders.has('X-Request-ID')) {
      newHeaders.set('X-Request-ID', requestId)
    }

    // Return modified response
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    })
  }
}
