import type { EnhancedRequest, NextFunction } from '../types'
import process from 'node:process'
import { getCurrentConfig } from '../config'

// Default CORS headers.
//
// IMPORTANT: when credentials are NOT enabled it is safe to allow any origin
// with `*`. The default config below deliberately keeps credentials disabled.
// The `*` + `Allow-Credentials: true` combination is forbidden by the CORS
// spec and is dangerous (it lets any site read credentialed responses), so the
// logic in `getCorsHeaders` guarantees that combination can never be emitted.
const DEFAULT_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, Accept, Origin',
  'Access-Control-Max-Age': '86400',
}

export default class Cors {
  /**
   * Resolve the `Access-Control-Allow-Origin` value for a request.
   *
   * Supports a string origin (`'*'` or an explicit origin) or an array of
   * allowed origins. For an allowlist, the request `Origin` is reflected back
   * only when it is present in the list. When credentials are enabled a literal
   * `*` is never returned (it would be both spec-violating and dangerous).
   */
  private resolveAllowOrigin(
    configuredOrigin: string | string[] | undefined,
    credentials: boolean,
    requestOrigin: string | null,
  ): { value: string | null, vary: boolean } {
    // Explicit allowlist: only reflect the request origin when it matches.
    if (Array.isArray(configuredOrigin)) {
      if (requestOrigin && configuredOrigin.includes(requestOrigin)) {
        return { value: requestOrigin, vary: true }
      }
      // Origin not allowed: do not emit an Allow-Origin header at all.
      return { value: null, vary: true }
    }

    const origin = configuredOrigin || '*'

    if (origin === '*') {
      // The `*` wildcard cannot be combined with credentials, and reflecting
      // the request's Origin in its place - what this used to do - grants
      // credentialed access to every site on the internet, which is exactly
      // what the rule exists to prevent. A wildcard with credentials allows
      // no origin: list the ones that may send credentials.
      if (credentials)
        return { value: null, vary: true }
      return { value: '*', vary: false }
    }

    // A single explicit origin was configured.
    return { value: origin, vary: false }
  }

  /** The preflight answer the `server.cors` policy gives `req`. */
  preflight(req: Request): Response {
    return new Response(null, { status: 204, headers: this.getCorsHeaders(req, true) })
  }

  private getCorsHeaders(req: Request, isPreflight: boolean): Record<string, string> {
    const corsConfig = getCurrentConfig().server?.cors
    const requestOrigin = req.headers.get('origin')

    // Respect explicit disabled flag — never fall back to wildcard "*"
    if (corsConfig && corsConfig.enabled === false) {
      return {}
    }

    if (corsConfig && corsConfig.enabled) {
      const credentials = Boolean(corsConfig.credentials)
      const { value: allowOrigin, vary } = this.resolveAllowOrigin(corsConfig.origin, credentials, requestOrigin)

      const headers: Record<string, string> = {}

      if (allowOrigin !== null) {
        headers['Access-Control-Allow-Origin'] = allowOrigin
      }

      // Only advertise credentials when an origin is actually allowed. Never
      // pair credentials with a `*` wildcard.
      if (credentials && allowOrigin !== null && allowOrigin !== '*') {
        headers['Access-Control-Allow-Credentials'] = 'true'
      }

      if (isPreflight) {
        headers['Access-Control-Allow-Methods'] = Array.isArray(corsConfig.methods)
          ? corsConfig.methods.join(', ')
          : DEFAULT_CORS_HEADERS['Access-Control-Allow-Methods']
        headers['Access-Control-Allow-Headers'] = Array.isArray(corsConfig.allowedHeaders)
          ? corsConfig.allowedHeaders.join(', ')
          : DEFAULT_CORS_HEADERS['Access-Control-Allow-Headers']
        headers['Access-Control-Max-Age'] = String(corsConfig.maxAge ?? 86400)
      }
      else if (Array.isArray(corsConfig.exposedHeaders) && corsConfig.exposedHeaders.length > 0) {
        headers['Access-Control-Expose-Headers'] = corsConfig.exposedHeaders.join(', ')
      }

      if (vary) {
        headers.Vary = 'Origin'
      }

      return headers
    }

    // No CORS config: fall back to the permissive (but credential-free) defaults.
    if (isPreflight) {
      return { ...DEFAULT_CORS_HEADERS }
    }
    return {
      'Access-Control-Allow-Origin': '*',
    }
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    const corsConfig = getCurrentConfig().server?.cors
    if (corsConfig && corsConfig.enabled === false) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    // Fetch spec: an OPTIONS request is a CORS preflight ONLY when it carries
    // both `Origin` and `Access-Control-Request-Method`. Plain `OPTIONS`
    // probes must pass through to downstream route handlers.
    const isPreflight = req.method === 'OPTIONS'
      && req.headers.has('origin')
      && req.headers.has('access-control-request-method')

    const corsHeaders = this.getCorsHeaders(req, isPreflight)

    // Handle preflight OPTIONS request
    if (isPreflight) {
      return new Response(null, { status: 204, headers: corsHeaders })
    }

    // Helper to add CORS headers to any response without clobbering Vary
    const addCorsHeaders = (response: Response): Response => {
      const newHeaders = new Headers(response.headers)
      for (const [key, value] of Object.entries(corsHeaders)) {
        if (key.toLowerCase() === 'vary') {
          const existing = newHeaders.get('Vary')
          if (!existing) {
            newHeaders.set('Vary', value)
          }
          else if (!existing.split(',').some(v => v.trim().toLowerCase() === value.toLowerCase())) {
            newHeaders.set('Vary', `${existing}, ${value}`)
          }
        }
        else {
          newHeaders.set(key, value)
        }
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      })
    }

    try {
      // For non-preflight requests, add CORS headers to the response
      const response = await next()
      if (!response) {
        return new Response(JSON.stringify({ error: 'Not Found' }), {
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      // Add CORS headers to the response
      return addCorsHeaders(response)
    }
    catch (error) {
      // Error occurred - return error response WITH CORS headers (redact message in production)
      console.error('[CORS] Error in middleware chain:', error)
      const isProd = process.env.NODE_ENV === 'production'
      return new Response(JSON.stringify({
        error: 'Internal Server Error',
        ...(isProd ? {} : { message: error instanceof Error ? error.message : String(error) }),
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
  }
}

const defaultCors = new Cors()

/**
 * The default answer to a preflight for a path with no `OPTIONS` route: the
 * `server.cors` policy's headers. The router used to answer every such
 * preflight itself, reflecting any Origin with `Allow-Credentials: true` and
 * a fixed list of methods and headers, whatever the policy said - so a
 * browser would send credentialed PUTs, DELETEs and JSON POSTs from any site.
 */
export function corsPreflightResponse(req: Request): Response {
  return defaultCors.preflight(req)
}
