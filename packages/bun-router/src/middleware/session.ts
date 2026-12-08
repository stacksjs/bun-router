import type { CookieOptions, EnhancedRequest, NextFunction } from '../types'
import type { SessionData, SessionStore } from '../types/core'
import { getCurrentConfig } from '../config'
import { generateSessionId, SessionManager } from '../session/index'
import { MemorySessionStore } from '../session/memory-store'

/**
 * Session middleware with pluggable store support.
 *
 * By default uses an in-memory store. Configure with a different store
 * for persistent sessions (file, redis, database).
 *
 * @example
 * // Use default memory store
 * const session = new Session()
 *
 * // Use a custom store
 * import { RedisSessionStore } from 'bun-router/session'
 * const session = new Session({ store: new RedisSessionStore(redisClient) })
 */
export default class Session {
  private store: SessionStore<SessionData>
  private enabled?: boolean

  constructor(options?: { store?: SessionStore<SessionData>, enabled?: boolean }) {
    this.store = options?.store || new MemorySessionStore()
    this.enabled = options?.enabled
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    const sessionConfig = getCurrentConfig().server?.security?.auth?.session as (
      NonNullable<NonNullable<NonNullable<ReturnType<typeof getCurrentConfig>['server']>['security']>['auth']>['session']
      & { enabled?: boolean, cookie?: { domain?: string } }
    ) | undefined

    if (this.enabled === false || (this.enabled === undefined && sessionConfig?.enabled === false)) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    const cookieName = sessionConfig?.name || 'session'
    const ttlSeconds = sessionConfig?.cookie?.maxAge

    // Get session ID from cookie or generate a new one
    const incomingSessionId = req.cookies?.get(cookieName) || ''
    let sessionId = incomingSessionId
    let isNewSession = false

    // Load session data from store if a cookie was provided
    let sessionData = sessionId ? await this.store.get(sessionId) : null

    // Always generate a fresh CSPRNG session ID when missing or unknown to prevent session fixation
    if (!sessionData) {
      sessionId = generateSessionId()
      sessionData = { id: sessionId }
      isNewSession = true
    }

    // Create session manager (propagating configured TTL) and attach to request
    const manager = new SessionManager(sessionId, sessionData, this.store, ttlSeconds)
    req.session = manager

    // Continue to next middleware/handler
    const response = await next()

    const baseCookieOptions: CookieOptions = {
      path: sessionConfig?.cookie?.path || '/',
      httpOnly: sessionConfig?.cookie?.httpOnly !== false,
      sameSite: sessionConfig?.cookie?.sameSite ?? 'lax',
      ...(sessionConfig?.cookie?.secure ? { secure: true } : {}),
      ...(sessionConfig?.cookie?.domain ? { domain: sessionConfig.cookie.domain } : {}),
    }

    if (manager.isDestroyed) {
      if (!req._cookiesToDelete) {
        req._cookiesToDelete = []
      }
      req._cookiesToDelete.push({
        name: cookieName,
        options: baseCookieOptions,
      })
      return response || new Response('Not Found', { status: 404 })
    }

    const shouldSave = manager.isDirty
      || manager.hadPreviousFlash
      || Boolean(sessionConfig?.resave)
      || (isNewSession && Boolean(sessionConfig?.saveUninitialized))

    if (shouldSave) {
      await manager.save()
    }
    else if (sessionConfig?.rolling && !isNewSession) {
      // Extend server-side store TTL on rolling read-only requests
      await manager.touch()
    }

    const shouldSetCookie = manager.isDirty
      || manager.id !== incomingSessionId
      || Boolean(sessionConfig?.rolling)
      || (isNewSession && Boolean(sessionConfig?.saveUninitialized))

    if (shouldSetCookie && (shouldSave || !isNewSession)) {
      const cookieOptions: CookieOptions = {
        ...baseCookieOptions,
        maxAge: ttlSeconds ?? 86400,
      }

      if (!req._cookiesToSet) {
        req._cookiesToSet = []
      }

      req._cookiesToSet.push({
        name: cookieName,
        value: manager.id,
        options: cookieOptions,
      })
    }

    return response || new Response('Not Found', { status: 404 })
  }
}
