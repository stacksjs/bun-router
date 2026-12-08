import type {
  DirectStreamConfig,
  EnhancedRequest,
} from '../types'
import type { Router } from './router'
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { FileStreamHandler, StreamHandler } from '../streaming/stream-handler'

const sharedTextEncoder = new TextEncoder()

function buildContentDisposition(filename: string): string {
  const safeName = filename
    .replace(/[/\\]/g, '_')
    .replace(/[\r\n\0"]/g, '')
    .trim() || 'download'
  const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_')
  if (safeName === asciiFallback && safeName === filename && /^[\w.-]+$/.test(safeName)) {
    return `attachment; filename="${asciiFallback}"`
  }
  const encoded = encodeURIComponent(safeName)
    .replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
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

/**
 * File streaming extension for Router class
 */
export function registerFileStreaming(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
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
          const rootReal = realpathSync(resolve(options.root))
          const candidate = resolve(rootReal, filePath)
          if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
            return new Response('Forbidden', { status: 403 })
          }
          try {
            const candidateReal = realpathSync(candidate)
            if (candidateReal !== rootReal && !candidateReal.startsWith(rootReal + sep)) {
              return new Response('Forbidden', { status: 403 })
            }
            targetPath = candidateReal
          }
          catch {
            return new Response('Not Found', { status: 404 })
          }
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
      async value(filePath: string, req: EnhancedRequest): Promise<Response> {
        return FileStreamHandler.streamFile(filePath, req, { enableRanges: true })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Register a health check route
     */
    health: {
      value(): Router {
        const path = '/health'
        const fullPath = this.config.apiPrefix ? `${this.config.apiPrefix}${path}` : path

        this.get(fullPath, () => {
          return new Response('OK', {
            headers: {
              'Content-Type': 'text/plain',
            },
          })
        })

        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Create a streaming response using Bun's optimized async generator support
     */
    streamResponse: {
      value(
        generator: () => AsyncGenerator<string | Uint8Array, void, unknown>,
        options?: { headers?: Record<string, string>, status?: number },
      ): Response {
        const headers = new Headers()

        // Add custom headers if provided
        if (options?.headers) {
          for (const [key, value] of Object.entries(options.headers)) {
            headers.set(key, value)
          }
        }

        // Use Bun's native async generator support for Response
        return new Response(generator() as any, {
          status: options?.status || 200,
          headers,
        })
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
            throw new Error('Request body is required for stream transformation')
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
        const responseHeaders = new Headers({
          'Content-Type': 'application/json',
          ...headers,
        })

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
        const responseHeaders = new Headers({
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          ...headers,
        })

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
        const responseHeaders = new Headers({
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': buildContentDisposition(filename),
          ...headers,
        })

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
  })
}
