import type { CookieOptions, EnhancedRequest, NextFunction } from '../types'
import type { SessionStore, SessionData } from '../types/core'
import { config } from '../config'
import { MemorySessionStore } from '../session/memory-store'
import { SessionManager, generateSessionId } from '../session/index'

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

  constructor(options?: { store?: SessionStore<SessionData> }) {
    this.store = options?.store || new MemorySessionStore()
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    const sessionConfig = config.server?.security?.auth?.session

    const cookieName = sessionConfig?.name || 'session'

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

    // Create session manager and attach to request
    const manager = new SessionManager(sessionId, sessionData, this.store)
    req.session = manager

    // Continue to next middleware/handler
    const response = await next()

    if (manager.isDestroyed) {
      if (!req._cookiesToDelete) {
        req._cookiesToDelete = []
      }
      req._cookiesToDelete.push({
        name: cookieName,
        options: { path: sessionConfig?.cookie?.path || '/' },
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

    const shouldSetCookie = manager.isDirty
      || manager.id !== incomingSessionId
      || Boolean(sessionConfig?.rolling)
      || (isNewSession && Boolean(sessionConfig?.saveUninitialized))

    if (shouldSetCookie && (shouldSave || !isNewSession)) {
      const cookieOptions: CookieOptions = {
        maxAge: sessionConfig?.cookie?.maxAge ?? 86400,
        path: sessionConfig?.cookie?.path || '/',
        httpOnly: sessionConfig?.cookie?.httpOnly !== false,
        sameSite: sessionConfig?.cookie?.sameSite ?? 'lax',
      }

      if (sessionConfig?.cookie?.secure) {
        cookieOptions.secure = true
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
