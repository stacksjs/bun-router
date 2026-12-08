/**
 * The single 405 response shared by both request entry points.
 *
 * `Router.handleRequest` and the native `Bun.serve` fetch path used to build
 * this independently and had drifted to different JSON shapes — one sent
 * `{ error }`, the other `{ success, message }` — so what a client had to
 * parse depended on which entry point served the request. Both now call here.
 */
import { Buffer } from 'node:buffer'

export function methodNotAllowedResponse(
  pathname: string,
  method: string,
  allowedMethods: string[],
  headers: Record<string, string> = {},
): Response {
  const body = JSON.stringify({
    success: false,
    message: 'Method Not Allowed',
    path: pathname,
    method,
    allowed: allowedMethods,
  })
  const outHeaders = new Headers(headers)
  if (!outHeaders.has('content-type')) {
    outHeaders.set('Content-Type', 'application/json')
  }
  outHeaders.set('Allow', allowedMethods.join(', '))
  outHeaders.set('Content-Length', String(Buffer.byteLength(body)))
  const isHead = method.toUpperCase() === 'HEAD'
  return new Response(isHead ? null : body, {
    status: 405,
    headers: outHeaders,
  })
}
