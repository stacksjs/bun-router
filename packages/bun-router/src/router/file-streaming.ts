import type {
  DirectStreamConfig,
  EnhancedRequest,
} from '../types'
import type { Router } from './router'
import { realpath, stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { FileStreamHandler, StreamHandler } from '../streaming/stream-handler'

const sharedTextEncoder = new TextEncoder()

function buildContentDisposition(filename: string): string {
  const safeName = filename
    .replace(/[\\/]/g, '_')
    .replace(/[\r\n\0\x22]/g, '')
    .trim() || 'download'
  const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_')
  if (safeName === asciiFallback && safeName === filename && /^[\w.-]+$/.test(safeName)) {
    return `attachment; filename="${asciiFallback}"`
  }
  const encoded = encodeURIComponent(safeName)
    .replace(/[\x27()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}

function errorReadableStreamAfterFailure(controller: ReadableStreamDefaultController, error: unknown): void {
  try {
    controller.error(error)
  }
  catch {
    // The stream may already be closed or errored by the runtime.
  }
}

async function safeCloseIterator(iterator: { return?: () => unknown } | null): Promise<void> {
  if (!iterator?.return)
    return
  try {
    await iterator.return()
  }
  catch {
    // ignore iterator cleanup errors
  }
}

async function resolveConfinedPath(
  filePath: string,
  root: string,
): Promise<{ path?: string, error?: Response }> {
  let rootReal: string
  try {
    rootReal = await realpath(resolve(root))
  }
  catch {
    return { error: new Response('Not Found', { status: 404 }) }
  }
  const candidate = resolve(rootReal, filePath)
  if (!candidate.startsWith(rootReal + sep)) {
    return { error: new Response('Forbidden', { status: 403 }) }
  }
  try {
    const candidateReal = await realpath(candidate)
    if (!candidateReal.startsWith(rootReal + sep)) {
      return { error: new Response('Forbidden', { status: 403 }) }
    }
    const info = await stat(candidateReal)
    if (!info.isFile()) {
      return { error: new Response('Forbidden', { status: 403 }) }
    }
    return { path: candidateReal }
  }
  catch {
    return { error: new Response('Not Found', { status: 404 }) }
  }
}

const fileStreamingDescriptors: PropertyDescriptorMap & ThisType<Router> = {
    /**
     * Stream a file as a response
     */
    streamFile: {
      async value(
        filePath: string,
        request: EnhancedRequest,
        options?: {
          contentType?: string
          enableRanges?: boolean
          chunkSize?: number
          root?: string
        },
      ): Promise<Response> {
        let targetPath = filePath
        if (options?.root) {
          const resolved = await resolveConfinedPath(filePath, options.root)
          if (resolved.error)
            return resolved.error
          targetPath = resolved.path!
        }
        return FileStreamHandler.streamFile(targetPath, request, options as any)
      },
      writable: true,
      configurable: true,
    },

    /**
     * Stream a file with range support (for video/audio streaming)
     */
    streamFileWithRanges: {
      async value(
        filePath: string,
        req: EnhancedRequest,
        options?: {
          contentType?: string
          chunkSize?: number
          root?: string
        },
      ): Promise<Response> {
        return this.streamFile(filePath, req, { ...options, enableRanges: true })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Register a health check route
     */
    health: {
      value(): Router {
        this.get('/health', () => {
          return new Response('OK', {
            headers: {
              'Content-Type': 'text/plain',
            },
          })
        }, 'api')

        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Create a streaming response with proper cancel/error iterator cleanup
     */
    streamResponse: {
      value(
        generator: () => AsyncGenerator<string | Uint8Array, void, unknown>,
        options?: { headers?: Record<string, string>, status?: number },
      ): Response {
        return this.stream(generator, options?.status || 200, options?.headers || {})
      },
      writable: true,
      configurable: true,
    },

    /**
     * Transform an incoming stream using Bun's TransformStream
     */
    transformStream: {
      value(
        transformer: (chunk: string | Uint8Array) => string | Uint8Array | Promise<string | Uint8Array>,
        options?: { headers?: Record<string, string>, status?: number },
      ): (req: Request) => Response {
        return (req: Request) => {
          if (!req.body) {
            return new Response('Request body is required for stream transformation', { status: 400 })
          }

          const transformedStream = new TransformStream({
            async transform(chunk, controller) {
              try {
                const result = await transformer(chunk)
                if (typeof result === 'string') {
                  controller.enqueue(sharedTextEncoder.encode(result))
                }
                else {
                  controller.enqueue(result)
                }
              }
              catch (error) {
                controller.error(error)
              }
            },
          })

          const headers = new Headers()

          // Add custom headers if provided
          if (options?.headers) {
            for (const [key, value] of Object.entries(options.headers)) {
              headers.set(key, value)
            }
          }

          return new Response(
            req.body.pipeThrough(transformedStream),
            {
              status: options?.status || 200,
              headers,
            },
          )
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Laravel-style response()->stream() method
     * Creates a streaming response using a generator function
     */
    stream: {
      value(
        callback: () => Generator<string | Uint8Array, void, unknown> | AsyncGenerator<string | Uint8Array, void, unknown>,
        status: number = 200,
        headers: Record<string, string> = {},
      ): Response {
        const responseHeaders = new Headers(headers)
        let iterator: Iterator<string | Uint8Array> | AsyncIterator<string | Uint8Array> | null = null

        const stream = new ReadableStream({
          async pull(controller) {
            try {
              if (!iterator) {
                const iter = callback()
                iterator = Symbol.asyncIterator in iter
                  ? (iter as AsyncIterable<string | Uint8Array>)[Symbol.asyncIterator]()
                  : (iter as Iterable<string | Uint8Array>)[Symbol.iterator]()
              }
              const { value, done } = await iterator.next()
              if (done) {
                controller.close()
                return
              }
              controller.enqueue(typeof value === 'string' ? sharedTextEncoder.encode(value) : value)
            }
            catch (error) {
              await safeCloseIterator(iterator)
              errorReadableStreamAfterFailure(controller, error)
            }
          },
          async cancel() {
            await iterator?.return?.()
          },
        })

        return new Response(stream, {
          status,
          headers: responseHeaders,
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Laravel-style response()->streamJson() method
     * Stream JSON data progressively
     */
    streamJson: {
      value<T>(
        data: { [key: string]: Iterable<T> | AsyncIterable<T> },
        status: number = 200,
        headers: Record<string, string> = {},
      ): Response {
        const responseHeaders = new Headers(headers)
        if (!responseHeaders.has('content-type')) {
          responseHeaders.set('Content-Type', 'application/json')
        }

        async function* jsonChunks(): AsyncGenerator<Uint8Array> {
          yield sharedTextEncoder.encode('{')
          const keys = Object.keys(data)
          for (let i = 0; i < keys.length; i++) {
            const key = keys[i]
            const value = data[key]
            yield sharedTextEncoder.encode(`${JSON.stringify(key)}:[`)
            let isFirst = true
            for await (const item of value) {
              if (!isFirst)
                yield sharedTextEncoder.encode(',')
              yield sharedTextEncoder.encode(JSON.stringify(item) ?? 'null')
              isFirst = false
            }
            yield sharedTextEncoder.encode(']')
            if (i < keys.length - 1)
              yield sharedTextEncoder.encode(',')
          }
          yield sharedTextEncoder.encode('}')
        }

        let iterator: AsyncIterator<Uint8Array> | null = null
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              if (!iterator)
                iterator = jsonChunks()[Symbol.asyncIterator]()
              const { value, done } = await iterator.next()
              if (done) {
                controller.close()
                return
              }
              controller.enqueue(value)
            }
            catch (error) {
              await safeCloseIterator(iterator)
              errorReadableStreamAfterFailure(controller, error)
            }
          },
          async cancel() {
            await iterator?.return?.()
          },
        })

        return new Response(stream, {
          status,
          headers: responseHeaders,
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Laravel-style response()->eventStream() method
     * Creates Server-Sent Events stream
     */
    eventStream: {
      value(
        callback: () => Generator<{ data: any, event?: string, id?: string, retry?: number }, void, unknown> | AsyncGenerator<{ data: any, event?: string, id?: string, retry?: number }, void, unknown>,
        headers: Record<string, string> = {},
      ): Response {
        const responseHeaders = new Headers(headers)
        if (!responseHeaders.has('content-type')) {
          responseHeaders.set('Content-Type', 'text/event-stream')
        }
        if (!responseHeaders.has('cache-control')) {
          responseHeaders.set('Cache-Control', 'no-cache')
        }

        let iterator: Iterator<{ data: any, event?: string, id?: string, retry?: number }> | AsyncIterator<{ data: any, event?: string, id?: string, retry?: number }> | null = null
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              if (!iterator) {
                const iter = callback()
                iterator = Symbol.asyncIterator in iter
                  ? (iter as AsyncIterable<any>)[Symbol.asyncIterator]()
                  : (iter as Iterable<any>)[Symbol.iterator]()
              }
              const { value: event, done } = await iterator.next()
              if (done) {
                controller.close()
                return
              }

              let sseData = ''

              if (event.id !== undefined) {
                const safeId = String(event.id).replace(/[\r\n\0]/g, '')
                sseData += `id: ${safeId}\n`
              }

              if (event.event !== undefined) {
                const safeEvent = String(event.event).replace(/[\r\n\0]/g, '')
                sseData += `event: ${safeEvent}\n`
              }

              if (event.retry !== undefined && Number.isFinite(event.retry) && event.retry >= 0) {
                sseData += `retry: ${Math.trunc(event.retry)}\n`
              }

              const rawData = typeof event.data === 'string' ? event.data : (JSON.stringify(event.data) ?? 'null')
              const lines = rawData.split(/\r\n|\r|\n/)
              for (const line of lines) {
                sseData += `data: ${line}\n`
              }
              sseData += '\n'

              controller.enqueue(sharedTextEncoder.encode(sseData))
            }
            catch (error) {
              await safeCloseIterator(iterator)
              errorReadableStreamAfterFailure(controller, error)
            }
          },
          async cancel() {
            await iterator?.return?.()
          },
        })

        return new Response(stream, {
          status: 200,
          headers: responseHeaders,
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Laravel-style response()->streamDownload() method
     * Stream a download without writing to disk
     */
    streamDownload: {
      value(
        callback: () => Generator<string | Uint8Array, void, unknown> | AsyncGenerator<string | Uint8Array, void, unknown>,
        filename: string,
        headers: Record<string, string> = {},
      ): Response {
        const responseHeaders = new Headers(headers)
        if (!responseHeaders.has('content-type')) {
          responseHeaders.set('Content-Type', 'application/octet-stream')
        }
        if (!responseHeaders.has('content-disposition')) {
          responseHeaders.set('Content-Disposition', buildContentDisposition(filename))
        }

        let iterator: Iterator<string | Uint8Array> | AsyncIterator<string | Uint8Array> | null = null
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              if (!iterator) {
                const iter = callback()
                iterator = Symbol.asyncIterator in iter
                  ? (iter as AsyncIterable<string | Uint8Array>)[Symbol.asyncIterator]()
                  : (iter as Iterable<string | Uint8Array>)[Symbol.iterator]()
              }
              const { value, done } = await iterator.next()
              if (done) {
                controller.close()
                return
              }
              controller.enqueue(typeof value === 'string' ? sharedTextEncoder.encode(value) : value)
            }
            catch (error) {
              await safeCloseIterator(iterator)
              errorReadableStreamAfterFailure(controller, error)
            }
          },
          async cancel() {
            await iterator?.return?.()
          },
        })

        return new Response(stream, {
          status: 200,
          headers: responseHeaders,
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Stream async iterator utility
     */
  streamAsyncIterator: {
    value<T>(
      iterator: AsyncIterable<T>,
      options: DirectStreamConfig = {},
    ): Response {
      const streamResponse = StreamHandler.direct(iterator, options)
      return streamResponse.toResponse()
    },
    writable: true,
    configurable: true,
  },
}

/**
 * File streaming extension for Router class
 */
export function registerFileStreaming(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, fileStreamingDescriptors)
}
