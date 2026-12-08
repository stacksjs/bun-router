import type { EnhancedRequest, NextFunction } from '../types'

export interface JsonBodyOptions {
  /** Maximum allowed JSON payload size in bytes. Default: 1 MiB. */
  maxBodySize?: number
}

const DEFAULT_MAX_JSON_BODY_SIZE = 1024 * 1024 // 1 MiB

export default class JsonBody {
  private maxBodySize: number

  constructor(options: JsonBodyOptions = {}) {
    this.maxBodySize = options.maxBodySize ?? DEFAULT_MAX_JSON_BODY_SIZE
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    // Only process requests with application/json content type
    const contentType = req.headers.get('content-type')
    if (contentType && contentType.toLowerCase().includes('application/json')) {
      const contentLengthHeader = req.headers.get('content-length')
      if (contentLengthHeader) {
        const len = Number.parseInt(contentLengthHeader, 10)
        if (Number.isFinite(len) && len > this.maxBodySize) {
          return new Response(
            JSON.stringify({ error: 'Payload Too Large' }),
            {
              status: 413,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }
      }

      try {
        const clonedReq = req.clone()
        const rawText = await clonedReq.text()
        if (Buffer.byteLength(rawText, 'utf8') > this.maxBodySize) {
          return new Response(
            JSON.stringify({ error: 'Payload Too Large' }),
            {
              status: 413,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }

        const body = JSON.parse(rawText)

        // Attach the parsed body to the request object
        Object.defineProperty(req, 'jsonBody', {
          value: body,
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }
      catch {
        // If JSON parsing fails, return a 400 Bad Request
        return new Response(
          JSON.stringify({ error: 'Invalid JSON payload' }),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      }
    }

    // Continue to next middleware
    const response = await next()
    return response || new Response('Not Found', { status: 404 })
  }
}
