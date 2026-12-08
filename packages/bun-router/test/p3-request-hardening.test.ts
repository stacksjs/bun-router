import { describe, expect, test } from 'bun:test'
import type { EnhancedRequest } from '../src/types'
import { parseBearerToken } from '../src/request/bearer'
import { BodyTooLargeError, createBoundedBodyStream, readBoundedBytes } from '../src/request/bounded-body'
import { runWithRequest } from '../src/request/context'
import { createCookieAccessor } from '../src/request/cookie-accessor'
import { CollectionImpl, createSafeData, enhanceRequestWithMethods } from '../src/request/enhanced-request'
import { matchGlob, RequestMacroFactory, RequestWithMacros } from '../src/request/macros'

function makeEnhanced(url: string, init?: RequestInit, extra?: Partial<EnhancedRequest>) {
  const raw = new Request(url, init) as EnhancedRequest
  RequestWithMacros.applyMacros(raw)
  Object.assign(raw, extra)
  return enhanceRequestWithMethods(raw)
}

describe('P3-2: request validation, cookies, bounded-body & macros', () => {
  test('req.validate() projects ONLY validated dot-notation & wildcard leaf paths (blocks mass-assignment)', async () => {
    const req = makeEnhanced('http://localhost/users', { method: 'POST' }, {
      jsonBody: {
        user: { name: 'Alice', isAdmin: true, role: 'superadmin' },
        items: [
          { title: 'Book', price: 10, secret: 'x' },
          { title: 'Pen', price: 2, secret: 'y' },
        ],
        extra: 'should-not-leak',
      },
    })

    const validated = await req.validate({
      'user.name': 'required|string',
      'items.*.title': 'required|string',
    })

    expect(validated).toEqual({
      user: { name: 'Alice' },
      items: [{ title: 'Book' }, { title: 'Pen' }],
    })
    expect((validated.user as any).isAdmin).toBeUndefined()
    expect((validated.items as any)[0].secret).toBeUndefined()
    expect(validated.extra).toBeUndefined()
    expect(req.safe().all()).toEqual(validated)
  })

  test('CookieAccessor keeps direct properties, get(), (), and getAll() in sync on production sinks', () => {
    const incoming: Record<string, string> = { existing: '1', removeMe: 'yes' }
    const queuedWrites: Record<string, string> = {}
    const queuedDeletes: string[] = []

    const cookies = createCookieAccessor({
      read: () => incoming,
      write: (name, value) => { queuedWrites[name] = value },
      remove: (name) => { queuedDeletes.push(name) },
    })

    cookies.set('theme', 'dark')
    expect(cookies.theme).toBe('dark')
    expect(cookies.get('theme')).toBe('dark')
    expect(cookies().theme).toBe('dark')
    expect(cookies.getAll().theme).toBe('dark')
    expect(queuedWrites.theme).toBe('dark')

    cookies.delete('removeMe')
    expect(cookies.removeMe).toBeUndefined()
    expect(cookies.get('removeMe')).toBeUndefined()
    expect(cookies().removeMe).toBeUndefined()
    expect(cookies.getAll().removeMe).toBeUndefined()
    expect(queuedDeletes).toContain('removeMe')
  })

  test('readBoundedBytes & createBoundedBodyStream reject NaN/negative maxBytes and strict-parse Content-Length', async () => {
    const req = new Request('http://localhost/upload', { method: 'POST', body: 'hello' })
    await expect(readBoundedBytes(req, Number.NaN)).rejects.toThrow(RangeError)
    await expect(readBoundedBytes(req, -1)).rejects.toThrow(RangeError)
    expect(() => createBoundedBodyStream(new ReadableStream(), Number.NaN)).toThrow(RangeError)

    const commaCL = new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'content-length': '2, 999999' },
      body: '1234567890',
    })
    await expect(readBoundedBytes(commaCL, 5)).rejects.toThrow(BodyTooLargeError)
  })

  test('rawBody delegates to bounded reader, throws BodyTooLargeError and propagates consumed errors', async () => {
    const big = new Request('http://localhost/hook', { method: 'POST', body: 'x'.repeat(50) }) as EnhancedRequest
    RequestWithMacros.applyMacros(big)
    await expect(big.rawBody(10)).rejects.toThrow(BodyTooLargeError)

    const consumed = new Request('http://localhost/hook', { method: 'POST', body: 'payload' }) as EnhancedRequest
    RequestWithMacros.applyMacros(consumed)
    await consumed.text() // exhaust body stream
    await expect(consumed.rawBody()).rejects.toThrow()
  })

  test('parseBearerToken rejects CR/LF/VT/Unicode whitespace per RFC 9110 OWS', () => {
    expect(parseBearerToken('Bearer abc.def')).toBe('abc.def')
    expect(parseBearerToken('\t Bearer   tok \t')).toBe('tok')
    expect(parseBearerToken('Bearer tok\r\n')).toBeNull()
    expect(parseBearerToken('Bearer tok\n')).toBeNull()
    expect(parseBearerToken('\u00A0Bearer tok')).toBeNull()
  })

  test('extractFastPathname handles query/fragment-first URLs with slashes and matchGlob is ReDoS-safe', () => {
    const qReq = new Request('https://example.com?foo=bar/baz') as EnhancedRequest
    RequestWithMacros.applyMacros(qReq)
    expect(qReq.path()).toBe('/')

    const hReq = new Request('https://example.com#a/b') as EnhancedRequest
    RequestWithMacros.applyMacros(hReq)
    expect(hReq.path()).toBe('/')

    // Pathological multi-star pattern completes in < 5ms instead of exponential ReDoS
    const start = performance.now()
    const matched = matchGlob('/*/*/*/*/*/*/*/*/*/*x', `/${'a/'.repeat(60)}y`)
    expect(matched).toBe(false)
    expect(performance.now() - start).toBeLessThan(20)
  })

  test('Request macros: acceptAllowsMediaType, isContentType, contentLength, file(), validateInput & prototype layering', async () => {
    const req = new Request('http://localhost/x', {
      headers: {
        'accept': 'application/vnd.api+jsonp',
        'content-type': 'TEXT/PLAIN; boundary=application/json',
        'content-length': '-5',
      },
    }) as EnhancedRequest
    RequestWithMacros.applyMacros(req)

    expect(req.wantsJson()).toBe(false)
    expect(req.isContentType('application/json')).toBe(false)
    expect(req.isContentType('text/plain')).toBe(true)
    expect(req.isContentType('TEXT/PLAIN')).toBe(true)
    expect(req.contentLength()).toBe(0)
    expect(req.file('avatar')).toBeNull()

    // Epoch bump after enhanceRequestWithMethods must not strip EnhancedRequestMethods
    const enhanced = makeEnhanced('http://localhost/x', { method: 'POST' }, {
      jsonBody: { name: 'Bob', email: 'not-an-email' },
    })
    RequestWithMacros.macro('p3TempTestMacro', () => 'ok')
    RequestWithMacros.applyMacros(enhanced)
    expect(typeof enhanced.validate).toBe('function')
    expect(typeof enhanced.integer).toBe('function')

    const validateMacro = RequestMacroFactory.validateInput({ email: 'required|email' })
    expect(await validateMacro.call(enhanced)).toBe(false)
  })

  test('enhanced-request: cache invalidation, merge precedence, safe data, numeric enum, date/int/float/bool, flash & CollectionImpl', () => {
    const req = makeEnhanced('http://localhost/items/10', { method: 'POST' }, {
      params: { id: '10' },
      formBody: { count: '42', badInt: '123abc', inf: 'Infinity', flag: 'YES', ts: '0' as any },
      jsonBody: { epoch: 0, status: 'Active', statusNum: '0' },
      session: {} as any,
    })

    // req.all() returns a copy so mutating it never poisons cache
    const snap = req.all()
    snap.id = 'HACKED'
    expect(req.get<string>('id')).toBe('10')

    // req.merge() overrides formBody & params
    req.merge({ id: '999' })
    expect(req.get<string>('id')).toBe('999')

    // Numeric enum reverse mapping handling
    enum Status { Active = 0, Disabled = 1 }
    expect(req.enum('status', Status)).toBe(Status.Active)
    expect(req.enum('statusNum', Status)).toBe(Status.Active)

    // Strict numeric & date & boolean parsing
    expect(req.date('epoch')?.getTime()).toBe(0)
    expect(req.integer('count')).toBe(42)
    expect(req.integer('badInt', -1)).toBe(-1)
    expect(req.float('inf', -1)).toBe(-1)
    expect(req.boolean('flag')).toBe(true)

    // Safe data rejects prototype keys
    const safe = createSafeData({ a: 1 })
    expect(safe.has('toString' as any)).toBe(false)
    expect(safe.only(['constructor' as any])).toEqual({})

    // Flash input persists to session and reads back via old()
    req.flashInput(['count'])
    expect((req.session as any)._flash_input).toEqual({ count: '42' })
    expect(req.old<string>('count')).toBe('42')
    expect(req.old('toString', 'fallback')).toBe('fallback')

    // CollectionImpl handles key 0 and negative take/skip
    const col = new CollectionImpl([[10, 'a'], [20, 'b']] as const)
    expect(col.sum(0)).toBe(30)
    expect(col.min(0)?.[0]).toBe(10)
    expect(col.max(0)?.[0]).toBe(20)
    expect(col.take(-1).toArray()).toEqual([])
    expect(col.skip(-2).toArray().length).toBe(2)

    // runWithRequest preserves synchronous return type
    const syncVal: number = runWithRequest(req, () => 123)
    expect(syncVal).toBe(123)
  })
})
