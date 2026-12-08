/**
 * Compressing what goes back, which nothing was doing.
 *
 * Static files have been served gzipped for a long time; every response a
 * *route* produced went out whole. A server-rendered page is the shape that
 * costs: the landing page of the application this was found in is 253 KB of
 * HTML and compresses to about a tenth of that, on every request, for every
 * visitor - and the same is true of any JSON list long enough to matter.
 *
 * Three rules:
 *
 * - **Only when the client asked.** `Accept-Encoding` decides, and `Vary` says
 *   so, because a cache that hands a gzipped body to a client that did not ask
 *   is a cache that breaks that client.
 * - **Only when it is worth it.** Below a kilobyte the header costs more than
 *   the saving, and already-compressed bytes (an image, a woff2, a zip) get
 *   bigger rather than smaller. A client that excludes identity still needs
 *   an acceptable encoding for small text bodies, or an empty 406 when the
 *   available response cannot be encoded.
 * - **Never by buffering.** The body is piped through a `CompressionStream`
 *   rather than read into memory, so a response that streams keeps streaming:
 *   the diff manifest that sends a hundred files as they parse still arrives a
 *   file at a time, compressed. Buffering to compress would have turned this
 *   product's progressive render into a wait, which is a worse trade than the
 *   bytes are worth.
 *
 * A piped body has no length until it ends, so `Content-Length` comes off and
 * the response goes out chunked. That is the ordinary shape for a compressed
 * response and every client handles it; a browser showing a page as it arrives
 * is not waiting for a number.
 */

import { deflateSync } from 'node:zlib'

/** zlib's own range, so a level Bun would reject is a type error rather than a throw. */
export type CompressionLevel = -1 | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9

export interface CompressionOptions {
  /** Off turns the whole thing off, for a proxy that already compresses. */
  enabled?: boolean
  /**
   * Kept for callers that set it, and unused by the stream path.
   *
   * `CompressionStream` has no level knob - it is the platform's, at its own
   * default - and piping is what keeps a streamed response streaming. A level
   * would mean going back to buffering, which is the trade this deliberately
   * does not make.
   */
  level?: CompressionLevel
  /** Bodies below this many bytes stay unencoded when identity is acceptable. */
  threshold?: number
}

export const DEFAULT_COMPRESSION: Required<CompressionOptions> = {
  enabled: true,
  level: 6,
  threshold: 1024,
}

/**
 * Content types worth compressing.
 *
 * A prefix list rather than a regex over everything: `image/svg+xml` is text
 * and compresses well, `image/png` is already compressed and grows. When in
 * doubt the answer is no, because sending something slightly larger is a
 * wasted CPU cycle and a wasted byte, while failing to compress is only a
 * missed saving.
 */
const COMPRESSIBLE_EXACT_TYPES = new Set([
  'application/json',
  'application/javascript',
  'application/x-javascript',
  'application/xml',
  'application/graphql',
  'application/x-ndjson',
])

export function isCompressible(contentType: string | null): boolean {
  if (!contentType)
    return false

  // Bun emits these exact lowercase shapes for the most common route
  // responses. Keep the normalizing path below for user-supplied casing and
  // whitespace, but do not split and lowercase values that are already in
  // their canonical form.
  if (contentType === 'application/json' || contentType === 'application/json; charset=utf-8')
    return true

  if (contentType.startsWith('text/')) {
    if (!contentType.slice(0, 17).toLowerCase().startsWith('text/event-stream'))
      return true
    if (contentType.length === 17)
      return false
    const boundary = contentType.charCodeAt(17)
    return boundary > 32 && boundary !== 59
  }

  const semiIdx = contentType.indexOf(';')
  const type = (semiIdx === -1 ? contentType : contentType.slice(0, semiIdx)).trim().toLowerCase()

  /*
   * Never server-sent events.
   *
   * An event stream is a live channel: the point is that an event reaches the
   * reader the moment it happens. Compression holds bytes back until it has
   * something worth emitting, so a compressed event stream is a stream that
   * arrives in clumps - or, with a quiet channel, not until it closes.
   */
  if (type === 'text/event-stream')
    return false

  if (type.startsWith('text/'))
    return true

  if (type.endsWith('+json') || type.endsWith('+xml'))
    return true

  return COMPRESSIBLE_EXACT_TYPES.has(type)
}

/**
 * The encoding to use, from what the client offered.
 *
 * Highest quality first, with gzip before deflate on ties. Only these two
 * codings are supported by this CompressionStream path. An explicit identity
 * preference can win; an implicit identity offer remains the fallback.
 * Malformed named weights are unavailable, including through a wildcard.
 */
export function negotiateEncoding(header: string | null): 'gzip' | 'deflate' | null {
  return negotiateResponseEncoding(header).encoding
}

interface EncodingNegotiation {
  encoding: 'gzip' | 'deflate' | null
  identityAllowed: boolean
}

const NEGOTIATION_CACHE = new Map<string, EncodingNegotiation>()
const NO_ENCODING_RESULT: EncodingNegotiation = { encoding: null, identityAllowed: true }

function negotiateResponseEncoding(header: string | null): EncodingNegotiation {
  if (!header)
    return NO_ENCODING_RESULT

  const cached = NEGOTIATION_CACHE.get(header)
  if (cached !== undefined)
    return cached

  let gzip: number | undefined
  let deflate: number | undefined
  let identity: number | undefined
  let wildcard: number | undefined

  for (const part of header.split(',')) {
    const separator = part.indexOf(';')
    let name = (separator < 0 ? part : part.slice(0, separator)).trim().toLowerCase()
    if (name === 'x-gzip')
      name = 'gzip'
    if (name !== 'gzip' && name !== 'deflate' && name !== 'identity' && name !== '*')
      continue

    let quality = 1
    if (separator >= 0) {
      // RFC 9110 weight syntax: 0..1 with at most three fractional digits.
      const weight = /^;[\t ]*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)[\t ]*$/i.exec(part.slice(separator))
      quality = weight ? Number(weight[1]) : 0
    }
    if (name === 'gzip')
      gzip = gzip === undefined ? quality : Math.max(gzip, quality)
    else if (name === 'deflate')
      deflate = deflate === undefined ? quality : Math.max(deflate, quality)
    else if (name === 'identity')
      identity = identity === undefined ? quality : Math.max(identity, quality)
    else
      wildcard = wildcard === undefined ? quality : Math.max(wildcard, quality)
  }

  gzip ??= wildcard ?? 0
  deflate ??= wildcard ?? 0
  const identityAllowed = identity !== undefined ? identity > 0 : wildcard !== 0
  let result: EncodingNegotiation
  if (identity !== undefined && identity > Math.max(gzip, deflate))
    result = { encoding: null, identityAllowed }
  else if (gzip > 0 && gzip >= deflate)
    result = { encoding: 'gzip', identityAllowed }
  else if (deflate > 0)
    result = { encoding: 'deflate', identityAllowed }
  else
    result = { encoding: null, identityAllowed }

  if (NEGOTIATION_CACHE.size >= 64) {
    const oldest = NEGOTIATION_CACHE.keys().next().value
    if (oldest !== undefined)
      NEGOTIATION_CACHE.delete(oldest)
  }
  NEGOTIATION_CACHE.set(header, result)
  return result
}

/**
 * Whether this response should be compressed at all.
 *
 * `Content-Length` is a *hint here rather than a requirement*: Bun does not put
 * one on a `Response` built from a string, so treating its absence as "this is
 * a stream, leave it alone" left every server-rendered page uncompressed - the
 * exact case this exists for. When there is a length, it decides against
 * bodies too small to be worth it; when there is not, the body is piped and
 * the threshold cannot apply.
 */
function parseContentLength(header: string | null): number {
  if (!header)
    return Number.NaN
  const trimmed = header.trim()
  if (!/^\d+$/.test(trimmed))
    return Number.NaN
  return Number(trimmed)
}

function hasNoTransform(headers: Headers): boolean {
  const cc = headers.get('cache-control')
  return Boolean(cc && /(?:^|,)\s*no-transform(?:\s*,|$)/i.test(cc))
}

export function shouldCompress(response: Response, encoding: string | null, threshold: number): boolean {
  if (!encoding)
    return false

  // 1xx, 204, 205, 304 carry no body; 206 is a range somebody is reassembling.
  if (response.status < 200 || response.status === 204 || response.status === 205 || response.status === 304 || response.status === 206)
    return false

  if (response.headers.has('content-encoding') || hasNoTransform(response.headers))
    return false

  if (!isCompressible(response.headers.get('content-type')))
    return false

  const length = parseContentLength(response.headers.get('content-length'))
  // Reading Response.body can materialize a stream. A known short body does
  // not need one just to decide that it will be sent without compression.
  if (Number.isFinite(length) && !(length >= threshold))
    return false

  return Boolean(response.body)
}

/**
 * The response, compressed when that is the right thing to do.
 *
 * Returns the response it was given when it is not, so a caller can apply this
 * unconditionally at the end of the pipeline. When identity is refused and
 * no available coding is acceptable, replaces an unencoded body with an empty
 * 406. Caller-encoded responses and explicit disable options remain untouched.
 */
export function applyResponseCompression(
  response: Response,
  request: Request,
  options?: CompressionOptions,
): Response | Promise<Response> {
  const enabled = options?.enabled ?? DEFAULT_COMPRESSION.enabled

  if (!enabled)
    return response

  const headers = response.headers
  if (headers.has('content-encoding') || hasNoTransform(headers))
    return response

  /*
   * 1xx, 204, and 205 have no body representation and leave before any of this.
   */
  if (response.status < 200 || response.status === 204 || response.status === 205)
    return response

  const threshold = options?.threshold ?? DEFAULT_COMPRESSION.threshold
  const level = options?.level ?? DEFAULT_COMPRESSION.level
  const acceptEncoding = request.headers.get('accept-encoding')
  const compressible = isCompressible(headers.get('content-type')) && response.status !== 206

  // Uncompressible representations (images, video, SSE, 206 ranges, etc.) never
  // vary by Accept-Encoding and never need body inspection.
  if (!compressible) {
    if (acceptEncoding && /identity|\*/i.test(acceptEncoding)) {
      const { identityAllowed } = negotiateResponseEncoding(acceptEncoding)
      if (!identityAllowed && response.status !== 304 && response.body) {
        return notAcceptableResponse(response)
      }
    }
    return response
  }

  // HEAD carries no response body on the wire — skip compressing/peeking its
  // stream while still negotiating Vary / 406 accurately.
  if (request.method === 'HEAD') {
    if (acceptEncoding && /identity|\*/i.test(acceptEncoding)) {
      const { encoding, identityAllowed } = negotiateResponseEncoding(acceptEncoding)
      if (!identityAllowed && !encoding && response.status !== 304) {
        return notAcceptableResponse(response)
      }
    }
    return withVaryAcceptEncoding(response)
  }

  const length = acceptEncoding ? parseContentLength(headers.get('content-length')) : Number.NaN
  const belowThreshold = Number.isFinite(length) && !(length >= threshold)
  // Only a weighted identity or wildcard offer can refuse identity. Other
  // offers keep the short-body path without parsing or opening its stream.
  // This deliberately broad match can parse extra tokens, but never skips a
  // possible identity refusal; the parser below validates their boundaries.
  if (!acceptEncoding || (belowThreshold && (!acceptEncoding.includes(';') || !/identity|\*/i.test(acceptEncoding)))) {
    return withVaryAcceptEncoding(response)
  }

  const { encoding, identityAllowed } = negotiateResponseEncoding(acceptEncoding)

  if (!identityAllowed && response.status !== 304 && response.body) {
    if (!encoding)
      return notAcceptableResponse(response)
    // Size is only a heuristic. When identity is excluded, even a small body
    // must use an acceptable coding. Piping directly also avoids a needless
    // threshold peek for an unknown-length stream that must be encoded.
    return createCompressedResponse(response, response.body, encoding)
  }

  if (!encoding || belowThreshold || response.status === 304 || !response.body) {
    /*
     * `Vary` even when nothing was compressed.
     *
     * The decision depends on a request header, so a cache that stores this
     * copy has to know it cannot serve it to a client that asked differently.
     * Adding it only on the compressed branch is the classic way to poison a
     * shared cache.
     */
    return withVaryAcceptEncoding(response)
  }

  /*
   * Enough of the body to apply the threshold, and no more.
   *
   * Without a `Content-Length` the only way to know whether a body is worth
   * compressing is to look at some of it. Reading a kilobyte is not buffering
   * the response: a stream that carries on is handed back with its prefix
   * re-attached and keeps streaming, and one that ended inside the first
   * kilobyte was never a stream at all - it was a small answer that gzip would
   * have made bigger. `/api/health` is 356 bytes, and it was being compressed.
   */
  if (!Number.isFinite(length))
    return compressUnknownLengthResponse(response, encoding as 'gzip' | 'deflate', threshold, level)

  return createCompressedResponse(
    response,
    response.body as ReadableStream<Uint8Array>,
    encoding as 'gzip' | 'deflate',
  )
}

function notAcceptableResponse(response: Response): Response {
  // Releasing an abandoned stream must not turn the empty 406 back into the
  // refused representation if its producer fails during cancellation.
  void response.body?.cancel().catch(() => {})
  const headers = new Headers(response.headers)
  for (const name of [
    'content-type', 'content-length', 'content-encoding', 'content-range',
    'content-disposition', 'etag', 'last-modified', 'content-md5', 'digest',
    'content-digest', 'repr-digest', 'expires',
  ]) {
    headers.delete(name)
  }
  headers.set('Cache-Control', 'no-store')
  appendVary(headers, 'Accept-Encoding')
  return new Response(null, { status: 406, headers })
}

/**
 * Preserve the original Promise-only public contract for direct callers.
 * The server uses `applyResponseCompression` so the usual uncompressed and
 * known-length paths do not create a second promise per request.
 */
export async function compressResponse(
  response: Response,
  request: Request,
  options: CompressionOptions = {},
): Promise<Response> {
  return applyResponseCompression(response, request, options)
}

function withVaryAcceptEncoding(response: Response): Response {
  try {
    appendVary(response.headers, 'Accept-Encoding')
    return response
  }
  catch {
    // Immutable headers (e.g. Response.redirect) — clone headers safely
    const cloned = new Headers(response.headers)
    appendVary(cloned, 'Accept-Encoding')
    const body = response.status === 204 || response.status === 205 || response.status === 304 ? null : response.body
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: cloned,
    })
  }
}

async function compressUnknownLengthResponse(
  response: Response,
  encoding: 'gzip' | 'deflate',
  threshold: number,
  level: CompressionLevel,
): Promise<Response> {
  if (threshold <= 0) {
    return createCompressedResponse(response, response.body as ReadableStream<Uint8Array>, encoding)
  }

  const peeked = await peekBody(response.body as ReadableStream<Uint8Array>, threshold)

  if (peeked.ended && peeked.size < threshold) {
    const headers = new Headers(response.headers)
    appendVary(headers, 'Accept-Encoding')
    // The peek counted the bytes, so the next caller does not have to open
    // this body again to learn what this one already knows.
    headers.set('Content-Length', String(peeked.size))

    return new Response(peeked.body, { status: response.status, statusText: response.statusText, headers })
  }

  // When the entire body already ended during the peek, compress synchronously
  // with exact Content-Length — avoids spinning up a ReadableStream +
  // CompressionStream pair. Note: HTTP `deflate` (RFC 9110 §8.4.2) is
  // zlib-wrapped (RFC 1950), so we use `node:zlib` `deflateSync` rather than
  // `Bun.deflateSync` (which emits raw RFC 1951 deflate).
  if (peeked.ended && peeked.body instanceof Uint8Array) {
    const headers = new Headers(response.headers)
    headers.set('Content-Encoding', encoding)
    appendVary(headers, 'Accept-Encoding')
    const etag = headers.get('etag')
    if (etag && !etag.startsWith('W/')) {
      headers.set('ETag', `W/${etag}`)
    }
    headers.delete('Accept-Ranges')
    headers.delete('Content-Digest')
    headers.delete('Content-MD5')
    const compressed = encoding === 'gzip'
      ? Bun.gzipSync(peeked.body as Uint8Array<ArrayBuffer>, { level })
      : deflateSync(peeked.body, { level })
    headers.set('Content-Length', String(compressed.byteLength))
    return new Response(compressed, { status: response.status, statusText: response.statusText, headers })
  }

  return createCompressedResponse(response, peekedStream(peeked), encoding)
}

function createCompressedResponse(
  response: Response,
  body: ReadableStream<Uint8Array>,
  encoding: 'gzip' | 'deflate',
): Response {

  const headers = new Headers(response.headers)
  headers.set('Content-Encoding', encoding)
  appendVary(headers, 'Accept-Encoding')

  // RFC 9110 §8.8.3.3: encoding a representation invalidates a strong ETag
  const etag = headers.get('etag')
  if (etag && !etag.startsWith('W/')) {
    headers.set('ETag', `W/${etag}`)
  }

  // Compressed responses are not byte-range addressable and their encoded byte
  // digests differ from the original representation
  headers.delete('Accept-Ranges')
  headers.delete('Content-Digest')
  headers.delete('Content-MD5')

  // The compressed length is not known until the body ends, and a wrong
  // `Content-Length` is a truncated page rather than a slow one.
  headers.delete('Content-Length')

  /*
   * Cast at the seam, and only here.
   *
   * `CompressionStream` is typed against the DOM's byte-stream pair and a
   * `Response` body against Bun's; they are the same object at runtime and the
   * two declarations disagree about the array-buffer parameter. Everything
   * around this line stays typed.
   */
  const compressed = (body as unknown as ReadableStream)
    .pipeThrough(new CompressionStream(encoding === 'gzip' ? 'gzip' : 'deflate') as unknown as ReadableWritablePair) as unknown as ReadableStream<Uint8Array>

  return new Response(compressed, { status: response.status, statusText: response.statusText, headers })
}

/**
 * Read up to `limit` bytes, and hand back a stream that still has them.
 *
 * The prefix is re-emitted before the rest of the source, so nothing is lost
 * and nothing is held beyond the limit. `ended` says the body finished inside
 * the prefix, which is what makes a small answer distinguishable from the
 * beginning of a large one.
 */
export interface PeekedBody {
  /**
   * What to send.
   *
   * Bytes when the body ended inside the prefix, a stream when it did not.
   * The distinction is the whole point: a body that ended was never a stream,
   * it was a small answer that arrived whole, and rebuilding it as a stream
   * asks Bun for a controller, a start microtask and a drain per response.
   * Measured on a route returning seventeen bytes of JSON, that machinery was
   * roughly three times the cost of answering the request.
   */
  body: ReadableStream<Uint8Array> | Uint8Array
  size: number
  ended: boolean
}

/** One buffer from the peeked chunks, without copying a lone chunk. */
function joinPrefix(prefix: Uint8Array[], size: number): Uint8Array {
  if (prefix.length === 1)
    return prefix[0]!
  const joined = new Uint8Array(size)
  let offset = 0
  for (const chunk of prefix) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}

/** A stream again, for the branch that has to pipe what it peeked. */
export function peekedStream(peeked: PeekedBody): ReadableStream<Uint8Array> {
  return peeked.body instanceof Uint8Array
    ? new Response(peeked.body).body as ReadableStream<Uint8Array>
    : peeked.body
}

export async function peekBody(
  source: ReadableStream<Uint8Array>,
  limit: number,
): Promise<PeekedBody> {
  const reader = source.getReader()
  const prefix: Uint8Array[] = []
  let size = 0
  let ended = false

  try {
    while (size < limit) {
      const { value, done } = await reader.read()

      if (done) {
        ended = true
        break
      }

      if (value) {
        prefix.push(value)
        size += value.byteLength
      }
    }
  }
  catch (error) {
    reader.releaseLock()
    throw error
  }

  if (ended) {
    reader.releaseLock()
    return { body: joinPrefix(prefix, size), size, ended }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of prefix)
        controller.enqueue(chunk)
    },
    async pull(controller) {
      const { value, done } = await reader.read()

      if (done) {
        controller.close()
        return
      }

      if (value)
        controller.enqueue(value)
    },
    cancel(reason) {
      // A reader who navigated away, which for this product means `git diff`
      // still running with nobody to read it.
      return reader.cancel(reason)
    },
  })

  return { body: stream, size, ended }
}

/** Add to `Vary` without dropping what is already there (zero-allocation scan). */
export function appendVary(headers: Headers, value: string): void {
  const existing = headers.get('vary')

  if (!existing) {
    headers.set('Vary', value)
    return
  }

  const target = value.toLowerCase()
  const len = existing.length
  let pos = 0
  while (pos < len) {
    let comma = existing.indexOf(',', pos)
    if (comma === -1)
      comma = len
    let start = pos
    let end = comma
    while (start < end && existing.charCodeAt(start) <= 32) start++
    while (end > start && existing.charCodeAt(end - 1) <= 32) end--
    const tokenLen = end - start
    if (tokenLen === 1 && existing.charCodeAt(start) === 42) { // '*'
      return
    }
    if (tokenLen === target.length && existing.slice(start, end).toLowerCase() === target) {
      return
    }
    pos = comma + 1
  }

  headers.set('Vary', `${existing}, ${value}`)
}
