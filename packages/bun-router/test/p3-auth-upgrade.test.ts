import type { EnhancedRequest } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import Auth, {
  ApiKeyManager,
  BasicAuth,
  createJWKSResolver,
  JWT,
  OAuth2Helper,
} from '../src/auth'

function makeReq(url: string, init?: RequestInit): EnhancedRequest {
  const req = new Request(url, init) as EnhancedRequest
  req.params = {}
  return req
}

describe('P3-9: JWT, JWKS, OAuth2 PKCE/Revocation/Introspection, ApiKeyManager & BasicAuth', () => {
  it('JWT supports PS256 (RFC 7518 saltLength=digest), ECDSA curve/length validation, key-pair constructor, canonical base64url, clockTolerance/maxAge/jwtid/crit/arrays, and strict parseTimespan', () => {
    // 1. PS256 with RSA key pair
    const rsa = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const psJwt = new JWT({ privateKey: rsa.privateKey, publicKey: rsa.publicKey })
    const psToken = psJwt.sign({ sub: 'user-ps' }, { algorithm: 'PS256', expiresIn: '1h', jwtid: 'jti-1' })
    const psVerified = psJwt.verify(psToken, { algorithms: ['PS256'], jwtid: 'jti-1' })
    expect(psVerified?.sub).toBe('user-ps')
    expect(psJwt.verify(psToken, { algorithms: ['PS256'], jwtid: 'wrong-jti' })).toBeNull()

    // Reject PEM public key used with HS256 signing
    expect(() => new JWT(rsa.publicKey).sign({ sub: 'x' }, { algorithm: 'HS256' })).toThrow()

    // 2. ECDSA curve enforcement (P-256 key rejected for ES384!)
    const ec256 = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const ec384 = generateKeyPairSync('ec', {
      namedCurve: 'secp384r1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const ecJwt = new JWT({ privateKey: ec256.privateKey, publicKey: ec256.publicKey })
    const es256Tok = ecJwt.sign({ sub: 'ec-1' }, { algorithm: 'ES256' })
    expect(ecJwt.verify(es256Tok, { algorithms: ['ES256'] })?.sub).toBe('ec-1')
    // Signing ES384 with a P-256 key throws
    expect(() => ecJwt.sign({ sub: 'ec-1' }, { algorithm: 'ES384' })).toThrow(/curve mismatch/i)
    // Verifying ES256 token against P-384 public key fails
    expect(new JWT({ publicKey: ec384.publicKey }).verify(es256Tok, { algorithms: ['ES256'] })).toBeNull()

    // 3. Canonical base64url enforced on asymmetric signatures too (malleable trailing bits rejected)
    const parts = es256Tok.split('.')
    const lastChar = parts[2]!.slice(-1)
    const flipped = lastChar === 'A' ? 'B' : 'A'
    // Flip a non-canonical bit or pad-corrupt -> verify must reject
    expect(ecJwt.verify(`${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -1)}${flipped}`, { algorithms: ['ES256'] })).toBeNull()

    // 4. header.alg cannot override options.algorithm
    const hs = new JWT('super-secret-symmetric-key-123456')
    const tok = hs.sign({ sub: 'u1' }, { algorithm: 'HS256', header: { alg: 'HS512' as any } })
    expect(hs.decode(tok)?.header.alg).toBe('HS256')

    // 5. crit header rejected
    const critHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', crit: ['exp'] })).toString('base64url')
    const critPayload = Buffer.from(JSON.stringify({ sub: 'u1' })).toString('base64url')
    const critSig = new Bun.CryptoHasher('sha256', 'super-secret-symmetric-key-123456')
      .update(`${critHeader}.${critPayload}`)
      .digest('base64url')
    expect(hs.verify(`${critHeader}.${critPayload}.${critSig}`)).toBeNull()

    // 6. clockTolerance, maxAge, array issuer/audience, strict parseTimespan
    const now = Math.floor(Date.now() / 1000)
    const skewed = hs.sign({ sub: 'u2', iat: now + 3, exp: now - 2, iss: 'svc-b', aud: ['web', 'mobile'] })
    expect(hs.verify(skewed)).toBeNull()
    expect(hs.verify(skewed, { clockTolerance: 5, issuer: ['svc-a', 'svc-b'], audience: ['admin', 'mobile'] })?.sub).toBe('u2')

    const oldTok = hs.sign({ sub: 'old', iat: now - 120, exp: now + 3600 })
    expect(hs.verify(oldTok, { maxAge: '1m' })).toBeNull()
    expect(hs.verify(oldTok, { maxAge: '5m' })?.sub).toBe('old')

    expect(() => hs.sign({ sub: 'x' }, { expiresIn: '1x' })).toThrow(/Invalid JWT timespan/)
    expect(hs.sign({ sub: 'x' }, { expiresIn: '2w' })).toBeTruthy()
  })

  it('JWT.verifyWithJWKS resolves public JWK by kid and caches responses', async () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const jwk = { ...ec.publicKey.export({ format: 'jwk' }), kid: 'k-2026', use: 'sig' }

    let fetchCount = 0
    const resolver = createJWKSResolver('https://idp.example.com/.well-known/jwks.json', {
      fetchFn: async () => {
        fetchCount++
        return new Response(JSON.stringify({ keys: [jwk] }), {
          headers: { 'Content-Type': 'application/json' },
        })
      },
    })

    const signer = new JWT({ privateKey: ec.privateKey })
    const token = signer.sign({ sub: 'jwks-user' }, { algorithm: 'ES256', keyid: 'k-2026' })

    const p1 = await JWT.verifyWithJWKS(token, resolver)
    const p2 = await JWT.verifyWithJWKS(token, resolver)
    expect(p1?.sub).toBe('jwks-user')
    expect(p2?.sub).toBe('jwks-user')
    expect(fetchCount).toBe(1) // cached!
  })

  it('ApiKeyManager hashes keys with pepper, expires <= 0 immediately, uses source-aware keyName, handles relative URLs & raw Cookie header, and returns defensive copies', () => {
    const mgr = new ApiKeyManager({ maxKeys: 10 })
    const scopes = ['read']
    const key = mgr.generateKey('alice', scopes, 3600)
    // Mutating caller scopes array does not mutate internal record
    scopes.push('admin')
    expect(mgr.validateKey(key, ['admin'])).toBe(false)
    expect(mgr.validateKey(key, ['read'])).toBe(true)

    // Plaintext key is NOT stored directly in internal Map keys
    const internalKeys = Array.from(((mgr as unknown) as { keys: Map<string, unknown> }).keys.keys())
    expect(internalKeys).not.toContain(key)

    // Defensive copy on getKeyInfo
    const info = mgr.getKeyInfo(key)
    info!.scopes.push('root')
    expect(mgr.validateKey(key, ['root'])).toBe(false)

    // expiresIn: 0 expires immediately (NOT infinite!)
    const expiredKey = mgr.generateKey('bob', ['read'], 0)
    expect(mgr.validateKey(expiredKey)).toBe(false)

    // Source-aware default keyName & raw Cookie header fallback
    const queryMgr = new ApiKeyManager({ source: 'query' })
    expect(queryMgr.extractFromRequest(makeReq('http://localhost/x?api_key=q123'))).toBe('q123')
    const relReq = { url: '/items?api_key=rel1', headers: new Headers() } as unknown as EnhancedRequest
    expect(queryMgr.extractFromRequest(relReq)).toBe('rel1')

    const cookieMgr = new ApiKeyManager({ source: 'cookie' })
    expect(
      cookieMgr.extractFromRequest(makeReq('http://localhost/x', { headers: { Cookie: 'other=1; api_key=ck99' } })),
    ).toBe('ck99')
  })

  it('OAuth2Helper supports PKCE, constant-time state, blocks reserved param override, supports Basic/public auth, rejects { error }, and supports revokeToken & introspectToken', async () => {
    const calls: Array<{ url: string, headers: Record<string, string>, body: string }> = []
    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body = String(init?.body ?? '')
      calls.push({ url, headers, body })

      if (url.includes('/token-err')) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'code expired' }), { status: 200 })
      }
      if (url.includes('/token')) {
        return new Response(JSON.stringify({ access_token: 'at_123', token_type: 'Bearer', expires_in: 3600 }), { status: 200 })
      }
      if (url.includes('/revoke')) {
        return new Response(null, { status: 200 })
      }
      if (url.includes('/introspect')) {
        return new Response(JSON.stringify({ active: true, sub: 'u99' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const oauth = new OAuth2Helper({
      clientId: 'cid',
      clientSecret: 'csec',
      authorizeUrl: 'https://idp.test/authorize',
      tokenUrl: 'https://idp.test/token',
      revocationUrl: 'https://idp.test/revoke',
      introspectionUrl: 'https://idp.test/introspect',
      redirectUri: 'https://app.test/cb',
      tokenAuthMethod: 'client_secret_basic',
      fetchFn: mockFetch,
    })

    const pkce = oauth.generatePKCE()
    expect(pkce.codeChallengeMethod).toBe('S256')
    const state = oauth.generateState()
    expect(oauth.verifyState(state, state)).toBe(true)
    expect(oauth.verifyState(state, 'wrong')).toBe(false)

    const authUrl = new URL(oauth.getAuthorizationUrl({
      state,
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: pkce.codeChallengeMethod,
      additionalParams: { prompt: 'consent' },
    }))
    expect(authUrl.searchParams.get('code_challenge')).toBe(pkce.codeChallenge)
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authUrl.searchParams.get('state')).toBe(state)
    expect(authUrl.searchParams.get('prompt')).toBe('consent')

    // Rejects overriding reserved params
    expect(() => oauth.getAuthorizationUrl({ redirect_uri: 'https://evil.test' })).toThrow(/reserved OAuth2 parameter/)

    // Exchange code sends Accept: application/json, Basic auth header, and code_verifier
    const tokenRes = await oauth.exchangeCodeForToken('auth_code_1', { codeVerifier: pkce.codeVerifier })
    expect(tokenRes.access_token).toBe('at_123')
    expect(calls[0]!.headers.Accept).toBe('application/json')
    expect(calls[0]!.headers.Authorization).toStartWith('Basic ')
    expect(calls[0]!.body).toContain(`code_verifier=${pkce.codeVerifier}`)

    // Revoke & introspect
    await oauth.revokeToken('at_123', { tokenTypeHint: 'access_token' })
    const intro = await oauth.introspectToken('at_123')
    expect(intro.active).toBe(true)
    expect(intro.sub).toBe('u99')

    // Rejects HTTP 200 `{ error: 'invalid_grant' }` payloads
    const errOauth = new OAuth2Helper({
      clientId: 'cid',
      authorizeUrl: 'https://idp.test/authorize',
      tokenUrl: 'https://idp.test/token-err',
      redirectUri: 'https://app.test/cb',
      tokenAuthMethod: 'none',
      fetchFn: mockFetch,
    })
    await expect(errOauth.exchangeCodeForToken('bad')).rejects.toThrow(/invalid_grant/)
  })

  it('BasicAuth encodes, decodes (preserving colons in password), verifies in constant time, and formats WWW-Authenticate challenge', () => {
    const header = BasicAuth.encode('admin', 'p@ss:word:123')
    expect(BasicAuth.decode(header)).toEqual({ username: 'admin', password: 'p@ss:word:123' })
    expect(BasicAuth.verify(header, 'admin', 'p@ss:word:123')).toBe(true)
    expect(BasicAuth.verify(header, 'admin', 'wrong')).toBe(false)
    expect(BasicAuth.challenge('API "v1"\r\n')).toBe('Basic realm="API v1", charset="UTF-8"')
    expect(Auth.BasicAuth).toBe(BasicAuth)
  })
})
