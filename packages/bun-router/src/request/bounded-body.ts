/**
 * Bounded request/response body streaming helpers.
 *
 * Defends against chunked-transfer memory exhaustion DoS where `Content-Length`
 * is omitted or under-reported by reading incrementally and cancelling the
 * stream as soon as `maxBytes` is exceeded.
 */

export class BodyTooLargeError extends Error {
  public readonly statusCode = 413
  public readonly maxBytes: number

  constructor(maxBytes: number, message = 'Payload Too Large') {
    super(message)
    this.name = 'BodyTooLargeError'
    this.maxBytes = maxBytes
  }
}

const utf8Decoder = new TextDecoder('utf-8')
const utf8Encoder = new TextEncoder()

function assertValidMaxBytes(maxBytes: number): void {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a finite non-negative number, got ${maxBytes}`)
  }
}

export interface BoundedBodySource {
  headers: { get: (_name: string) => string | null }
  body: ReadableStream<Uint8Array> | null
  clone: () => BoundedBodySource
  arrayBuffer: () => Promise<ArrayBuffer>
  text?: () => Promise<string>
  json?: () => Promise<unknown>
}

/**
 * Read raw bytes from a Request or Response (cloned so the original stream remains readable)
 * while strictly enforcing `maxBytes` even on chunked payloads without Content-Length.
 */
export async function readBoundedBytes(req: BoundedBodySource, maxBytes: number, clone = true): Promise<Uint8Array> {
  assertValidMaxBytes(maxBytes)

  const clHeader = req.headers.get('content-length')
  if (clHeader !== null) {
    const trimmed = clHeader.trim()
    if (/^\d+$/.test(trimmed)) {
      const declared = Number(trimmed)
      if (declared > maxBytes) {
        throw new BodyTooLargeError(maxBytes)
      }
    }
  }

  const target = clone && typeof req.clone === 'function' ? req.clone() : req
  const body = target.body
  if (!body || typeof body.getReader !== 'function') {
    if (target instanceof Request) {
      return new Uint8Array(0)
    }
    // Support synthetic test mock requests that provide .text()/.json() without a ReadableStream .body
    if (typeof target.text === 'function') {
      const text = await target.text()
      if (!text)
        return new Uint8Array(0)
      const bytes = utf8Encoder.encode(text)
      if (bytes.byteLength > maxBytes) {
        throw new BodyTooLargeError(maxBytes)
      }
      return bytes
    }
    if (typeof target.json === 'function') {
      const json = await target.json()
      const bytes = utf8Encoder.encode(JSON.stringify(json))
      if (bytes.byteLength > maxBytes) {
        throw new BodyTooLargeError(maxBytes)
      }
      return bytes
    }
    return new Uint8Array(0)
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.byteLength === 0)
        continue

      total += value.byteLength
      if (total > maxBytes) {
        // Do not await cancel() on a cloned tee branch: Web Streams waits for
        // the sibling branch before resolving cancel(), which would hang.
        void reader.cancel().catch(() => {})
        throw new BodyTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  }
  finally {
    try {
      reader.releaseLock()
    }
    catch {
      // already released
    }
  }

  if (chunks.length === 0)
    return new Uint8Array(0)
  if (chunks.length === 1)
    return chunks[0]

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/**
 * Read UTF-8 text from a Request or Response with strict byte-limit enforcement.
 */
export async function readBoundedText(req: BoundedBodySource, maxBytes: number, clone = true): Promise<string> {
  const bytes = await readBoundedBytes(req, maxBytes, clone)
  if (bytes.byteLength === 0)
    return ''
  return utf8Decoder.decode(bytes)
}

/**
 * Wrap a ReadableStream with a byte-counting TransformStream that aborts with
 * `BodyTooLargeError` as soon as the stream exceeds `maxBytes`.
 */
export function createBoundedBodyStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  assertValidMaxBytes(maxBytes)
  let total = 0
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > maxBytes) {
        controller.error(new BodyTooLargeError(maxBytes))
        return
      }
      controller.enqueue(chunk)
    },
  })
  return body.pipeThrough(limiter)
}
