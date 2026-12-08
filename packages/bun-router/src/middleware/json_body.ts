import type { EnhancedRequest, NextFunction } from '../types'
import { BodyTooLargeError, readBoundedText } from '../request/bounded-body'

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
    const method = req.method.toUpperCase()
    const contentType = req.headers.get('content-type')
    if (method !== 'GET' && method !== 'HEAD' && contentType && contentType.toLowerCase().includes('application/json')) {
      try {
        const rawText = await readBoundedText(req, this.maxBodySize)
        if (rawText.trim().length > 0) {
          const body = JSON.parse(rawText)

          // Attach the parsed body to the request object
          Object.defineProperty(req, 'jsonBody', {
            value: body,
            writable: true,
            enumerable: true,
            configurable: true,
          })
        }
      }
      catch (err) {
        if (err instanceof BodyTooLargeError) {
          return new Response(
            JSON.stringify({ error: 'Payload Too Large' }),
            {
              status: 413,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }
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
