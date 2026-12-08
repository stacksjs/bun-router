import { describe, expect, it } from 'bun:test'
import {
  buildUrlWithPreservedParams,
  generateQueryPreservationScript,
  injectQueryPreservationScript,
} from '../src/utils/query-preservation'

describe('P3-11: query-preservation hardening', () => {
  it('generateQueryPreservationScript honors enabled: false, default exclude, CSP nonce, window.location.href, same-origin navigate, and click guards', () => {
    expect(generateQueryPreservationScript({ enabled: false, preserve: ['siteId'] })).toBe('')

    const script = generateQueryPreservationScript({
      preserve: ['siteId', 'tag'],
      nonce: 'abc"123',
    })
    expect(script).toContain('nonce="abc&quot;123"')
    expect(script).toContain('window.location.href')
    expect(script).toContain('Object.create(null)')
    expect(script).toContain('current.getAll(key)')
    expect(script).toContain('e.metaKey || e.ctrlKey || e.shiftKey || e.altKey')
    expect(script).toContain('download')
    expect(script).toContain("parsed.origin !== window.location.origin")
    // Default exclude `_t` included when config.exclude is omitted
    expect(script).toContain('"_t"')
  })

  it('injectQueryPreservationScript is idempotent, case-insensitive, uses last </head>/</body>, and immune to $ replacement breakout', () => {
    const html = '<HTML><HEAD><title>Test</title></HEAD><BODY>Hello</BODY></HTML>'
    const config = { preserve: ['site$\'Id', 'a$$b'] }
    const injected = injectQueryPreservationScript(html, config)
    expect(injected).toContain('site$\'Id')
    expect(injected).toContain('a$$b')
    expect(injected).toContain('</HEAD>')
    // Idempotent on second call
    expect(injectQueryPreservationScript(injected, config)).toBe(injected)
  })

  it('buildUrlWithPreservedParams resolves relative URLs against full current URL, preserves #hash and multi-value params, respects enabled/exclude/routes, and leaves cross-origin untouched', () => {
    const current = 'https://app.test/org/123/dashboard?siteId=42&tag=a&tag=b&_t=999'

    // Relative link resolves against /org/123/dashboard -> /org/123/settings, preserving #section and multi-value tag!
    const rel = buildUrlWithPreservedParams('settings#billing', current, {
      preserve: ['siteId', 'tag', '_t'],
    })
    expect(rel).toBe('/org/123/settings?siteId=42&tag=a&tag=b#billing')

    // Query-only link `?tab=2` preserves current pathname
    const qOnly = buildUrlWithPreservedParams('?tab=2', current, {
      preserve: ['siteId'],
    })
    expect(qOnly).toBe('/org/123/dashboard?tab=2&siteId=42')

    // Cross-origin URL is returned untouched (never leaks preserved params or strips origin!)
    const ext = buildUrlWithPreservedParams('https://external.example/docs#top', current, {
      preserve: ['siteId'],
    })
    expect(ext).toBe('https://external.example/docs#top')

    // enabled: false does not attach preserved params
    const disabled = buildUrlWithPreservedParams('/next', current, {
      enabled: false,
      preserve: ['siteId'],
    })
    expect(disabled).toBe('/next')

    // routes restriction respected
    const restricted = buildUrlWithPreservedParams('/public/about', current, {
      preserve: ['siteId'],
      routes: ['/org/*'],
    })
    expect(restricted).toBe('/public/about')
  })
})
