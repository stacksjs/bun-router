import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SSEConnectionManager, SSEHandler } from '../src/streaming/sse-handler'
import { FileStreamHandler, StreamHandler, StreamUtils } from '../src/streaming/stream-handler'

describe('Streaming & SSE hardening', () => {
  it('FileStreamHandler returns 404 for nonexistent file, clamps Range end to EOF, rejects NaN ranges, and emits Content-Range on 416', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bun-router-fs-'))
    try {
      const filePath = join(dir, 'sample.txt')
      writeFileSync(filePath, '0123456789') // 10 bytes

      const missing = await FileStreamHandler.streamFile(join(dir, 'nope.txt'), new Request('http://localhost/f') as any)
      expect(missing.status).toBe(404)

      // Range end beyond EOF clamps to fileSize - 1 per RFC 9110
      const clamped = await FileStreamHandler.streamFile(
        filePath,
        new Request('http://localhost/f', { headers: { Range: 'bytes=5-9999' } }) as any,
      )
      expect(clamped.status).toBe(206)
      expect(clamped.headers.get('Content-Range')).toBe('bytes 5-9/10')
      expect(await clamped.text()).toBe('56789')

      // Invalid/NaN range returns 416 with Content-Range: bytes */10
      const invalid = await FileStreamHandler.streamFile(
        filePath,
        new Request('http://localhost/f', { headers: { Range: 'bytes=abc-def' } }) as any,
      )
      expect(invalid.status).toBe(416)
      expect(invalid.headers.get('Content-Range')).toBe('bytes */10')

      // Suffix -0 is invalid
      const suffixZero = await FileStreamHandler.streamFile(
        filePath,
        new Request('http://localhost/f', { headers: { Range: 'bytes=-0' } }) as any,
      )
      expect(suffixZero.status).toBe(416)
      expect(suffixZero.headers.get('Content-Range')).toBe('bytes */10')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('StreamHandler handles NDJSON delimiters, CSV header/CR quoting, null formatData, and rateLimit(<=0) guard', async () => {
    expect(() => StreamUtils.rateLimit(0)).toThrow(RangeError)
    expect(() => StreamUtils.rateLimit(-5)).toThrow(RangeError)

    const ndjsonRes = StreamHandler.buffered([{ a: 1 }, { a: 2 }], { format: 'ndjson', bufferSize: 1024 }).toResponse()
    expect(ndjsonRes.headers.get('Content-Type')).toBe('application/x-ndjson')
    expect(await ndjsonRes.text()).toBe('{"a":1}\n{"a":2}\n')

    const csvRes = StreamHandler.csv(
      [{ 'a,b': 'val\rwith\rcr', 'q"h': 'ok' }],
      { csvHeaders: ['a,b', 'q"h'] },
    ).toResponse()
    const csvText = await csvRes.text()
    expect(csvText).toBe('"a,b","q""h"\n"val\rwith\rcr",ok\n')

    const nullCsv = StreamHandler.direct([null as any], { format: 'csv' }).toResponse()
    expect(await nullCsv.text()).toBe('')
  })

  it('SSEHandler sanitizes CR/LF in events/comments, omits data on retry, respects AbortSignal, and drops wildcard CORS default', async () => {
    const abortController = new AbortController()
    const sse = new SSEHandler({ retryDelay: 2500, enableHeartbeat: false })
    const res = sse.createStream(abortController.signal)

    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()

    sse.send({ id: '1\r\nBad: x', event: 'note\r\nInject: y', data: 'line1\r\nline2\rline3' })
    sse.comment('first\r\nsecond')
    abortController.abort()

    expect(sse.connected).toBe(false)
    const body = await res.text()
    // Initial retry directive must NOT carry a bogus empty `data:` line
    expect(body.startsWith('retry: 2500\n\n')).toBe(true)
    expect(body).toContain('id: 1Bad: x\n')
    expect(body).toContain('event: noteInject: y\n')
    expect(body).toContain('data: line1\ndata: line2\ndata: line3\n\n')
    expect(body).toContain(': first\n: second\n\n')
  })

  it('SSEConnectionManager cleans up overwritten duplicate IDs, auto-removes disconnected streams, and enforces maxConnections', () => {
    const manager = new SSEConnectionManager()
    const first = manager.createConnection('c1', { enableHeartbeat: false, maxConnections: 2 })
    first.createStream()
    expect(first.connected).toBe(true)

    // Replacing c1 closes the previous handler cleanly
    const replacement = manager.createConnection('c1', { enableHeartbeat: false, maxConnections: 2 })
    replacement.createStream()
    expect(first.connected).toBe(false)
    expect(manager.getStats().totalConnections).toBe(1)

    const second = manager.createConnection('c2', { enableHeartbeat: false, maxConnections: 2 })
    second.createStream()
    expect(manager.getStats().totalConnections).toBe(2)

    // Third distinct connection exceeds maxConnections=2
    expect(() => manager.createConnection('c3', { enableHeartbeat: false, maxConnections: 2 })).toThrow(/Maximum connections/)

    // Closing second auto-removes it from manager
    second.close()
    expect(manager.getStats().totalConnections).toBe(1)
    replacement.close()
    expect(manager.getStats().totalConnections).toBe(0)
  })
})
