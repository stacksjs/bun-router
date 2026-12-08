import { afterEach, describe, expect, test } from 'bun:test'
import { config, defaultConfig, getConfig, resetConfig, setConfig, validateConfig } from '../src/config'

describe('Configuration security & lifecycle', () => {
  afterEach(() => {
    resetConfig()
  })

  test('does not ship hardcoded default secrets or trustProxy: true', () => {
    expect(defaultConfig.server?.security?.csrf?.secret).not.toBe('csrf-secret')
    expect(defaultConfig.server?.security?.auth?.jwt?.secret).not.toBe('jwt-secret')
    expect(defaultConfig.server?.security?.auth?.session?.secret).not.toBe('session-secret')
    expect(defaultConfig.server?.security?.ddos?.trustProxy).toBe(false)
    expect(defaultConfig.server?.security?.auth?.session?.cookie?.maxAge).toBe(86400)
  })

  test('exported config is an isolated clone of defaultConfig', () => {
    expect(config).not.toBe(defaultConfig)
    const originalPort = defaultConfig.server?.port
    if (config.server) {
      config.server.port = 9999
    }
    expect(defaultConfig.server?.port).toBe(originalPort)
    if (config.server && originalPort !== undefined) {
      config.server.port = originalPort
    }
  })

  test('deduplicates concurrent getConfig() calls and supports reset/set', async () => {
    const [a, b] = await Promise.all([getConfig(), getConfig()])
    expect(a).toBe(b)

    const custom = structuredClone(defaultConfig)
    custom.verbose = true
    setConfig(custom)
    expect((await getConfig()).verbose).toBe(true)

    resetConfig()
    const reloaded = await getConfig()
    expect(reloaded).not.toBe(custom)
  })

  test('validateConfig catches invalid ports and negative rate limits', () => {
    const bad = structuredClone(defaultConfig)
    bad.server!.port = 70000
    bad.server!.rateLimit!.max = -1
    bad.server!.rateLimit!.timeWindow = 0
    const errors = validateConfig(bad)
    expect(errors.length).toBe(3)
  })
})
