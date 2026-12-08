import type { BunFile } from 'bun'
import type {
  BufferedStreamConfig,
  ContentType,
  DirectStreamConfig,
  EnhancedRequest,
  ResponseStatus,
  StreamingCompression,
  StreamingFormat,
} from '../types'

const sharedTextEncoder = new TextEncoder()

function escapeCsvCell(value: unknown): string {
  const stringValue = value === null || value === undefined ? '' : String(value)
  if (stringValue.includes(',') || stringValue.includes('"') || stringValue.includes('\n') || stringValue.includes('\r')) {
    return `"${stringValue.replace(/"/g, '""')}"`
  }
  return stringValue
}

/**
 * Base streaming configuration
 */
export interface BaseStreamConfig {
  contentType?: ContentType
  headers?: Record<string, string>
  status?: ResponseStatus
  bufferSize?: number
  enableCompression?: boolean
  compressionType?: StreamingCompression
}

/**
 * Stream response wrapper
 */
export class StreamResponse {
  private stream: ReadableStream
  private headers: Headers
  private status: ResponseStatus

  constructor(
    stream: ReadableStream,
    options: {
      headers?: Headers | Record<string, string>
      status?: ResponseStatus
      contentType?: ContentType
    } = {},
  ) {
    this.stream = stream
    this.status = options.status || 200
    this.headers = new Headers(options.headers)

    if (options.contentType) {
      this.headers.set('Content-Type', options.contentType)
    }
  }

  toResponse(): Response {
    return new Response(this.stream, {
      status: this.status,
      headers: this.headers,
    })
  }

  addHeader(name: string, value: string): this {
    this.headers.set(name, value)
    return this
  }

  setContentType(contentType: ContentType): this {
    this.headers.set('Content-Type', contentType)
    return this
  }

  setStatus(status: ResponseStatus): this {
    this.status = status
    return this
  }
}

/**
 * Generic streaming handler
 */
export class StreamHandler {
  /**
   * Create a direct stream response
   */
  static direct<T>(
    data: T[] | AsyncIterable<T>,
    config: DirectStreamConfig = {},
  ): StreamResponse {
    const {
      format = 'json',
      delimiter = '\n',
      contentType,
      headers = {},
      status = 200,
      enableCompression: _enableCompression = false,
    } = config

    let iterator: Iterator<T> | AsyncIterator<T> | null = null
    let isFirst = true

    const stream = new ReadableStream({
      async pull(controller) {
        try {
          if (!iterator) {
            iterator = Symbol.asyncIterator in data
              ? (data as AsyncIterable<T>)[Symbol.asyncIterator]()
              : (data as Iterable<T>)[Symbol.iterator]()
          }
          const { value, done } = await iterator.next()
          if (done) {
            controller.close()
            return
          }
          const formatted = StreamHandler.formatData(value, format)
          const chunk = !isFirst && delimiter ? `${delimiter}${formatted}` : formatted
          isFirst = false
          controller.enqueue(sharedTextEncoder.encode(chunk))
        }
        catch (error) {
          controller.error(error)
        }
      },
      async cancel() {
        await iterator?.return?.()
      },
    })

    const responseHeaders = new Headers(headers)
    if (contentType) {
      responseHeaders.set('Content-Type', contentType)
    }
    else {
      responseHeaders.set('Content-Type', StreamHandler.getContentTypeForFormat(format))
    }

    return new StreamResponse(stream, {
      headers: responseHeaders,
      status,
    })
  }

  /**
   * Create a buffered stream response
   */
  static buffered<T>(
    data: T[] | AsyncIterable<T>,
    config: BufferedStreamConfig = {},
  ): StreamResponse {
    const {
      format = 'json',
      bufferSize = 1024,
      flushInterval = 100,
      contentType,
      headers = {},
      status = 200,
    } = config

    let flushTimer: ReturnType<typeof setInterval> | undefined
    let cancelled = false
    const itemDelimiter = format === 'text' ? '' : '\n'

    const stream = new ReadableStream({
      async start(controller) {
        try {
          let buffer: string[] = []
          let bufferLength = 0

          const flush = () => {
            if (cancelled || buffer.length === 0)
              return
            const chunk = buffer.join('')
            buffer = []
            bufferLength = 0
            try {
              controller.enqueue(sharedTextEncoder.encode(chunk))
            }
            catch {
              cancelled = true
              if (flushTimer) {
                clearInterval(flushTimer)
                flushTimer = undefined
              }
            }
          }

          // Set up flush interval (unref so it never blocks process exit)
          flushTimer = setInterval(flush, flushInterval)
          flushTimer.unref?.()

          try {
            for await (const item of data) {
              if (cancelled)
                break
              const formatted = StreamHandler.formatData(item, format) + itemDelimiter
              buffer.push(formatted)
              bufferLength += formatted.length

              if (bufferLength >= bufferSize) {
                flush()
              }
            }

            // Final flush
            flush()
          }
          finally {
            if (flushTimer) {
              clearInterval(flushTimer)
              flushTimer = undefined
            }
          }

          if (!cancelled)
            controller.close()
        }
        catch (error) {
          if (!cancelled)
            controller.error(error)
        }
      },
      cancel() {
        cancelled = true
        if (flushTimer) {
          clearInterval(flushTimer)
          flushTimer = undefined
        }
      },
    })

    const responseHeaders = new Headers(headers)
    if (contentType) {
      responseHeaders.set('Content-Type', contentType)
    }
    else {
      responseHeaders.set('Content-Type', StreamHandler.getContentTypeForFormat(format))
    }

    return new StreamResponse(stream, {
      headers: responseHeaders,
      status,
    })
  }

  /**
   * Create a JSON stream response
   */
  static json<T>(
    data: T[] | AsyncIterable<T>,
    config: BaseStreamConfig = {},
  ): StreamResponse {
    return StreamHandler.direct(data, {
      ...config,
      format: 'json',
      contentType: config.contentType || 'application/json',
    })
  }

  /**
   * Create a text stream response
   */
  static text(
    data: string[] | AsyncIterable<string>,
    config: BaseStreamConfig = {},
  ): StreamResponse {
    return StreamHandler.direct(data, {
      ...config,
      format: 'text',
      contentType: config.contentType || 'text/plain',
    })
  }

  /**
   * Create a CSV stream response
   */
  static csv<T extends Record<string, any>>(
    data: T[] | AsyncIterable<T>,
    config: BaseStreamConfig & { csvHeaders?: string[] } = {},
  ): StreamResponse {
    const { csvHeaders, ...streamConfig } = config

    let iterator: Iterator<T> | AsyncIterator<T> | null = null
    let headersSent = false

    const stream = new ReadableStream({
      async pull(controller) {
        try {
          if (!headersSent) {
            headersSent = true
            if (csvHeaders && csvHeaders.length > 0) {
              const headerRow = csvHeaders.map(escapeCsvCell).join(',')
              controller.enqueue(sharedTextEncoder.encode(`${headerRow}\n`))
            }
          }
          if (!iterator) {
            iterator = Symbol.asyncIterator in data
              ? (data as AsyncIterable<T>)[Symbol.asyncIterator]()
              : (data as Iterable<T>)[Symbol.iterator]()
          }
          const { value, done } = await iterator.next()
          if (done) {
            controller.close()
            return
          }
          const csvRow = StreamHandler.objectToCsvRow(value, csvHeaders)
          controller.enqueue(sharedTextEncoder.encode(`${csvRow}\n`))
        }
        catch (error) {
          controller.error(error)
        }
      },
      async cancel() {
        await iterator?.return?.()
      },
    })

    return new StreamResponse(stream, {
      headers: streamConfig.headers,
      status: streamConfig.status,
      contentType: streamConfig.contentType || 'text/csv',
    })
  }

  /**
   * Format data according to the specified format
   */
  private static formatData<T>(data: T, format: StreamingFormat): string {
    switch (format) {
      case 'json':
        return JSON.stringify(data) ?? 'null'
      case 'text':
        return String(data)
      case 'csv':
        return typeof data === 'object' && data !== null
          ? StreamHandler.objectToCsvRow(data as Record<string, any>)
          : escapeCsvCell(data)
      case 'ndjson':
        return JSON.stringify(data) ?? 'null'
      default:
        return JSON.stringify(data) ?? 'null'
    }
  }

  /**
   * Convert object to CSV row
   */
  private static objectToCsvRow(obj: Record<string, any>, headers?: string[]): string {
    const keys = headers || Object.keys(obj)
    return keys.map(key => escapeCsvCell(obj[key])).join(',')
  }

  /**
   * Get appropriate content type for format
   */
  private static getContentTypeForFormat(format: StreamingFormat): ContentType {
    switch (format) {
      case 'json':
        return 'application/json'
      case 'ndjson':
        return 'application/x-ndjson' as ContentType
      case 'text':
        return 'text/plain'
      case 'csv':
        return 'text/csv'
      default:
        return 'application/json'
    }
  }
}

/**
 * Stream utilities
 */
export const StreamUtils = {
  /**
   * Create a transform stream
   */
  transform<T, U>(
    transformFn: (chunk: T) => U | Promise<U>,
  ): TransformStream<T, U> {
    return new TransformStream({
      async transform(chunk, controller) {
        try {
          const transformed = await transformFn(chunk)
          controller.enqueue(transformed)
        }
        catch (error) {
          controller.error(error)
        }
      },
    })
  },

  /**
   * Create a filter stream
   */
  filter<T>(
    filterFn: (chunk: T) => boolean | Promise<boolean>,
  ): TransformStream<T, T> {
    return new TransformStream({
      async transform(chunk, controller) {
        try {
          const shouldInclude = await filterFn(chunk)
          if (shouldInclude) {
            controller.enqueue(chunk)
          }
        }
        catch (error) {
          controller.error(error)
        }
      },
    })
  },

  /**
   * Create a batch stream
   */
  batch<T>(batchSize: number): TransformStream<T, T[]> {
    let batch: T[] = []

    return new TransformStream({
      transform(chunk, controller) {
        batch.push(chunk)
        if (batch.length >= batchSize) {
          controller.enqueue([...batch])
          batch = []
        }
      },
      flush(controller) {
        if (batch.length > 0) {
          controller.enqueue(batch)
        }
      },
    })
  },

  /**
   * Create a delay stream
   */
  delay<T>(ms: number): TransformStream<T, T> {
    return new TransformStream({
      async transform(chunk, controller) {
        await new Promise(resolve => setTimeout(resolve, ms))
        controller.enqueue(chunk)
      },
    })
  },

  /**
   * Create a rate limit stream
   */
  rateLimit<T>(itemsPerSecond: number): TransformStream<T, T> {
    if (!Number.isFinite(itemsPerSecond) || itemsPerSecond <= 0) {
      throw new RangeError('itemsPerSecond must be a positive finite number')
    }
    const interval = 1000 / itemsPerSecond
    let lastEmit = 0

    return new TransformStream({
      async transform(chunk, controller) {
        const now = Date.now()
        const timeSinceLastEmit = now - lastEmit

        if (timeSinceLastEmit < interval) {
          await new Promise(resolve => setTimeout(resolve, interval - timeSinceLastEmit))
        }

        lastEmit = Date.now()
        controller.enqueue(chunk)
      },
    })
  },
}

/**
 * File streaming utilities
 */
export class FileStreamHandler {
  /**
   * Stream a file with range support
   */
  static async streamFile(
    filePath: string,
    request: EnhancedRequest,
    options: {
      contentType?: ContentType
      enableRanges?: boolean
      chunkSize?: number
    } = {},
  ): Promise<Response> {
    const { contentType, enableRanges = true, chunkSize: _chunkSize = 64 * 1024 } = options

    try {
      const file = Bun.file(filePath)
      if (!(await file.exists())) {
        return new Response('File not found', { status: 404 })
      }
      const fileSize = file.size
      const lastModified = new Date(file.lastModified).toUTCString()
      const range = enableRanges ? request.headers.get('range') : null
      const isHead = request.method === 'HEAD'

      // RFC 9110 §14.2: ignore Range headers with unknown units (serve 200 full representation);
      // also honor If-Range before serving 206 partial content.
      if (range && enableRanges && /^bytes=/i.test(range.trim())) {
        const ifRange = request.headers.get('if-range')
        let ifRangeOk = true
        if (ifRange) {
          const ifRangeMs = Date.parse(ifRange.trim())
          const lastModMs = Date.parse(lastModified)
          ifRangeOk = !Number.isNaN(ifRangeMs) && !Number.isNaN(lastModMs) && lastModMs <= ifRangeMs
        }
        if (ifRangeOk) {
          return FileStreamHandler.handleRangeRequest(file, range, contentType, isHead, lastModified)
        }
      }

      const headers = new Headers({
        'Content-Length': fileSize.toString(),
        'Accept-Ranges': enableRanges ? 'bytes' : 'none',
        'Last-Modified': lastModified,
      })

      if (contentType) {
        headers.set('Content-Type', contentType)
      }

      return new Response(isHead ? null : file.stream(), {
        status: 200,
        headers,
      })
    }
    catch (error) {
      console.error('Error streaming file:', error)
      return new Response('File not found', { status: 404 })
    }
  }

  /**
   * Handle range requests for file streaming
   */
  private static async handleRangeRequest(
    file: BunFile,
    rangeHeader: string,
    contentType?: ContentType,
    isHead = false,
    lastModified?: string,
  ): Promise<Response> {
    const ranges = FileStreamHandler.parseRangeHeader(rangeHeader, file.size)

    if (!ranges || ranges.length === 0) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: {
          'Content-Range': `bytes */${file.size}`,
        },
      })
    }

    const [start, end] = ranges[0]!
    const contentLength = end - start + 1

    const headers = new Headers({
      'Content-Range': `bytes ${start}-${end}/${file.size}`,
      'Content-Length': contentLength.toString(),
      'Accept-Ranges': 'bytes',
    })
    if (lastModified) {
      headers.set('Last-Modified', lastModified)
    }

    if (contentType) {
      headers.set('Content-Type', contentType)
    }

    const slice = file.slice(start, end + 1)

    return new Response(isHead ? null : slice.stream(), {
      status: 206,
      headers,
    })
  }

  /**
   * Parse Range header (RFC 9110 §14.1.2)
   */
  private static parseRangeHeader(rangeHeader: string, fileSize: number): [number, number][] | null {
    if (fileSize <= 0)
      return null

    const matches = rangeHeader.trim().match(/^bytes=(.+)$/i)
    if (!matches)
      return null

    const ranges: [number, number][] = []
    const rangeSpecs = matches[1]!.split(',')

    for (const rawSpec of rangeSpecs) {
      const spec = rawSpec.trim()
      const dashIdx = spec.indexOf('-')
      if (dashIdx === -1)
        return null

      const startStr = spec.slice(0, dashIdx).trim()
      const endStr = spec.slice(dashIdx + 1).trim()
      if (startStr === '' && endStr === '')
        return null

      let start: number
      let end: number

      if (startStr === '') {
        // Suffix range: -500 (last 500 bytes)
        if (!/^\d+$/.test(endStr))
          return null
        const suffixLen = Number.parseInt(endStr, 10)
        if (!Number.isFinite(suffixLen) || suffixLen <= 0)
          return null
        start = Math.max(0, fileSize - suffixLen)
        end = fileSize - 1
      }
      else if (endStr === '') {
        // Prefix range: 500- (from byte 500 to end)
        if (!/^\d+$/.test(startStr))
          return null
        start = Number.parseInt(startStr, 10)
        end = fileSize - 1
      }
      else {
        // Full range: 500-1000 (RFC 9110: end beyond EOF clamps to fileSize - 1)
        if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr))
          return null
        start = Number.parseInt(startStr, 10)
        end = Math.min(Number.parseInt(endStr, 10), fileSize - 1)
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || start > end) {
        return null
      }

      ranges.push([start, end])
    }

    return ranges
  }
}
