/**
 * Development Tools - Route Debugging
 *
 * Comprehensive route debugging with detailed logging and inspection
 */

import type { EnhancedRequest } from '../types'
import process from 'node:process'
import { BodyTooLargeError, readBoundedText } from '../request/bounded-body'

const SENSITIVE_DEBUG_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
])

const SENSITIVE_FIELD_KEYS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'authtoken',
  'authorization',
  'cookie',
  'sessionid',
  'creditcard',
  'cardnumber',
  'cvv',
  'ssn',
  'privatekey',
  'clientsecret',
])

const MAX_REDACT_DEPTH = 32

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_\s]/g, '')
  return SENSITIVE_FIELD_KEYS.has(normalized)
}

function redactObjectFields(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object')
    return value
  if (depth >= MAX_REDACT_DEPTH)
    return '[REDACTED:MAX_DEPTH]'
  if (seen.has(value as object))
    return '[Circular]'
  seen.add(value as object)

  if (Array.isArray(value))
    return value.map(item => redactObjectFields(item, depth + 1, seen))

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) {
      out[k] = '[REDACTED]'
    }
    else {
      out[k] = redactObjectFields(v, depth + 1, seen)
    }
  }
  return out
}

/**
 * Strip ANSI escape sequences and control characters (CR/LF/NUL/etc.) to prevent
 * terminal escape injection and log forging from attacker-controlled inputs.
 */
function sanitizeLogText(input: string): string {
  // Strip ANSI CSI and OSC sequences first, then neutralize C0/DEL control chars
  return input
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]/g, ' ')
}

function parseUrlSafe(url: string): URL {
  try {
    return new URL(url, 'http://localhost')
  }
  catch {
    return new URL('http://localhost/')
  }
}

export interface RouteDebugConfig {
  enabled?: boolean
  logLevel?: 'debug' | 'info' | 'warn' | 'error'
  includeHeaders?: boolean
  includeBody?: boolean
  includeParams?: boolean
  includeQuery?: boolean
  includeTimings?: boolean
  maxBodySize?: number
  maxSessions?: number
  colorOutput?: boolean
  outputFormat?: 'console' | 'json' | 'structured'
}

export interface RouteMatchAttempt {
  pattern: string
  method: string
  matched: boolean
  reason?: string
  params?: Record<string, string>
  score?: number
  timing: number
}

export interface RouteDebugInfo {
  requestId: string
  timestamp: number
  method: string
  url: string
  path: string
  headers?: Record<string, string>
  query?: Record<string, string>
  params?: Record<string, string>
  body?: any
  matchAttempts: RouteMatchAttempt[]
  finalMatch?: {
    pattern: string
    handler: string
    middleware: string[]
    params: Record<string, string>
  }
  timings: {
    routeMatching: number
    middlewareExecution: number
    handlerExecution: number
    total: number
  }
  performance: {
    memoryUsage: NodeJS.MemoryUsage
    cpuTime: number
  }
}

/**
 * Route debugger for development
 */
export class RouteDebugger {
  private config: RouteDebugConfig
  private debugSessions = new Map<string, RouteDebugInfo>()
  private routePatterns = new Map<string, { pattern: string, method: string, handler: (...args: any[]) => any, middleware: ((...args: any[]) => any)[] }>()

  constructor(config: RouteDebugConfig = {}) {
    this.config = {
      enabled: true,
      logLevel: 'debug',
      includeHeaders: true,
      includeBody: true,
      includeParams: true,
      includeQuery: true,
      includeTimings: true,
      maxBodySize: 1024 * 10, // 10KB
      maxSessions: 1000,
      colorOutput: true,
      outputFormat: 'console',
      ...config,
    }
  }

  /**
   * Start debugging a request
   */
  startDebugging(req: EnhancedRequest): string {
    if (!this.config.enabled)
      return ''

    const requestId = this.generateRequestId()
    const parsedUrl = parseUrlSafe(req.url)

    const debugInfo: RouteDebugInfo = {
      requestId,
      timestamp: Date.now(),
      method: req.method,
      url: req.url,
      path: parsedUrl.pathname,
      matchAttempts: [],
      timings: {
        routeMatching: 0,
        middlewareExecution: 0,
        handlerExecution: 0,
        total: 0,
      },
      performance: {
        memoryUsage: process.memoryUsage(),
        cpuTime: process.cpuUsage().user,
      },
    }

    // Include optional data based on config (redacting sensitive headers)
    if (this.config.includeHeaders) {
      const redactedHeaders: Record<string, string> = {}
      req.headers.forEach((value, key) => {
        redactedHeaders[key] = SENSITIVE_DEBUG_HEADERS.has(key.toLowerCase()) ? '[REDACTED]' : value
      })
      debugInfo.headers = redactedHeaders
    }

    if (this.config.includeQuery) {
      const redactedQuery: Record<string, string> = {}
      parsedUrl.searchParams.forEach((value, key) => {
        redactedQuery[key] = isSensitiveKey(key) ? '[REDACTED]' : value
      })
      debugInfo.query = redactedQuery
    }

    if (this.config.includeParams && (req as any).params) {
      debugInfo.params = (req as any).params
    }

    if (this.config.includeBody && req.body) {
      void this.captureRequestBody(req, debugInfo)
    }

    // Bound active debug sessions to prevent leaks on aborted/unclosed requests
    const maxSessions = this.config.maxSessions ?? 1000
    if (maxSessions > 0 && this.debugSessions.size >= maxSessions) {
      const oldestKey = this.debugSessions.keys().next().value
      if (oldestKey !== undefined) {
        this.debugSessions.delete(oldestKey)
      }
    }

    this.debugSessions.set(requestId, debugInfo)

    this.log('info', `🔍 Starting route debugging for ${req.method} ${debugInfo.path}`, {
      requestId,
      timestamp: new Date(debugInfo.timestamp).toISOString(),
    })

    return requestId
  }

  /**
   * Record route match attempt
   */
  recordMatchAttempt(
    requestId: string,
    pattern: string,
    method: string,
    matched: boolean,
    reason?: string,
    params?: Record<string, string>,
  ): void {
    if (!this.config.enabled || !requestId)
      return

    const debugInfo = this.debugSessions.get(requestId)
    if (!debugInfo)
      return

    const timing = performance.now()

    const attempt: RouteMatchAttempt = {
      pattern,
      method,
      matched,
      reason,
      params,
      timing,
    }

    debugInfo.matchAttempts.push(attempt)

    const status = matched ? '✅' : '❌'
    const reasonText = reason ? ` (${reason})` : ''

    this.log('debug', `${status} Route match: ${method} ${pattern}${reasonText}`, {
      requestId,
      pattern,
      method,
      matched,
      reason,
      params,
    })
  }

  /**
   * Record final route match
   */
  recordFinalMatch(
    requestId: string,
    pattern: string,
    handler: (..._args: any[]) => any,
    middleware: ((..._args: any[]) => any)[],
    params: Record<string, string>,
  ): void {
    if (!this.config.enabled || !requestId)
      return

    const debugInfo = this.debugSessions.get(requestId)
    if (!debugInfo)
      return

    debugInfo.finalMatch = {
      pattern,
      handler: handler.name || 'anonymous',
      middleware: middleware.map(m => m.name || 'anonymous'),
      params,
    }

    this.log('info', `🎯 Final route match: ${pattern}`, {
      requestId,
      pattern,
      handler: debugInfo.finalMatch.handler,
      middleware: debugInfo.finalMatch.middleware,
      params,
    })
  }

  /**
   * Record timing information
   */
  recordTiming(requestId: string, phase: keyof RouteDebugInfo['timings'], duration: number): void {
    if (!this.config.enabled || !requestId)
      return

    const debugInfo = this.debugSessions.get(requestId)
    if (!debugInfo)
      return

    debugInfo.timings[phase] = duration

    if (this.config.includeTimings) {
      this.log('debug', `⏱️  ${phase}: ${duration.toFixed(2)}ms`, {
        requestId,
        phase,
        duration,
      })
    }
  }

  /**
   * Finish debugging session
   */
  finishDebugging(requestId: string, response?: Response): RouteDebugInfo | null {
    if (!this.config.enabled || !requestId)
      return null

    const debugInfo = this.debugSessions.get(requestId)
    if (!debugInfo)
      return null

    // Calculate total time without double-counting an already-recorded total
    if (debugInfo.timings.total <= 0) {
      debugInfo.timings.total
        = (debugInfo.timings.routeMatching > 0 ? debugInfo.timings.routeMatching : 0)
        + (debugInfo.timings.middlewareExecution > 0 ? debugInfo.timings.middlewareExecution : 0)
        + (debugInfo.timings.handlerExecution > 0 ? debugInfo.timings.handlerExecution : 0)
    }

    // Update performance metrics
    const endMemory = process.memoryUsage()
    const endCpuTime = process.cpuUsage().user

    debugInfo.performance = {
      memoryUsage: {
        rss: endMemory.rss - debugInfo.performance.memoryUsage.rss,
        heapTotal: endMemory.heapTotal - debugInfo.performance.memoryUsage.heapTotal,
        heapUsed: endMemory.heapUsed - debugInfo.performance.memoryUsage.heapUsed,
        external: endMemory.external - debugInfo.performance.memoryUsage.external,
        arrayBuffers: endMemory.arrayBuffers - debugInfo.performance.memoryUsage.arrayBuffers,
      },
      cpuTime: endCpuTime - debugInfo.performance.cpuTime,
    }

    // Log summary
    this.logSummary(debugInfo, response)

    // Clean up session
    this.debugSessions.delete(requestId)

    return debugInfo
  }

  /**
   * Register route pattern for debugging
   */
  registerRoute(method: string, pattern: string, handler: (...args: any[]) => any, middleware: ((...args: any[]) => any)[] = []): void {
    const key = `${method}:${pattern}`
    this.routePatterns.set(key, { pattern, method, handler, middleware })
  }

  /**
   * Get all registered routes
   */
  getRegisteredRoutes(): Array<{ method: string, pattern: string, handler: string, middleware: string[] }> {
    return Array.from(this.routePatterns.values()).map(route => ({
      method: route.method,
      pattern: route.pattern,
      handler: route.handler.name || 'anonymous',
      middleware: route.middleware.map(m => m.name || 'anonymous'),
    }))
  }

  /**
   * Get debug session
   */
  getDebugSession(requestId: string): RouteDebugInfo | undefined {
    return this.debugSessions.get(requestId)
  }

  /**
   * Clear all debug sessions
   */
  clearSessions(): void {
    this.debugSessions.clear()
  }

  /**
   * Generate unique request ID
   */
  private generateRequestId(): string {
    return `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  }

  /**
   * Capture request body safely with stream-bounded reading so large/chunked bodies
   * never exhaust memory and downstream handlers can still read the stream.
   */
  private async captureRequestBody(req: EnhancedRequest, debugInfo: RouteDebugInfo): Promise<void> {
    const maxBytes = this.config.maxBodySize ?? 1024 * 10
    try {
      const contentType = req.headers.get('content-type')?.toLowerCase() ?? ''
      if (!contentType.includes('application/json') && !contentType.includes('application/x-www-form-urlencoded')) {
        return
      }

      const cloned = typeof req.clone === 'function' ? req.clone() : req
      const text = await readBoundedText(cloned, maxBytes)

      if (contentType.includes('application/json')) {
        debugInfo.body = redactObjectFields(JSON.parse(text))
      }
      else if (contentType.includes('application/x-www-form-urlencoded')) {
        const params = new URLSearchParams(text)
        const formObj: Record<string, string> = {}
        params.forEach((value, key) => {
          formObj[key] = isSensitiveKey(key) ? '[REDACTED]' : value
        })
        debugInfo.body = formObj
      }
    }
    catch (error) {
      if (error instanceof BodyTooLargeError) {
        debugInfo.body = `[Body too large: exceeds ${maxBytes} bytes]`
      }
      else {
        debugInfo.body = `[Error reading body: ${error instanceof Error ? error.message : String(error)}]`
      }
    }
  }

  /**
   * Log debug message (sanitizes ANSI escapes and control characters against log forging)
   */
  private log(level: string, message: string, data?: any): void {
    if (!this.shouldLog(level))
      return

    const timestamp = new Date().toISOString()
    const safeMessage = sanitizeLogText(message)

    switch (this.config.outputFormat) {
      case 'json':
        console.log(JSON.stringify({ timestamp, level, message: safeMessage, data }))
        break

      case 'structured':
        console.log(`[${timestamp}] [${level.toUpperCase()}] ${safeMessage}`)
        if (data)
          console.log('  Data:', sanitizeLogText(JSON.stringify(data, null, 2)))
        break

      default: // console
        if (this.config.colorOutput) {
          const colors = {
            debug: '\x1B[36m', // cyan
            info: '\x1B[32m', // green
            warn: '\x1B[33m', // yellow
            error: '\x1B[31m', // red
          }
          const reset = '\x1B[0m'
          const color = colors[level as keyof typeof colors] || ''
          console.log(`${color}[ROUTE-DEBUG]${reset} ${safeMessage}`)
        }
        else {
          console.log(`[ROUTE-DEBUG] ${safeMessage}`)
        }
        if (data && level !== 'debug') {
          console.log('  ', data)
        }
        break
    }
  }

  /**
   * Log debugging summary
   */
  private logSummary(debugInfo: RouteDebugInfo, response?: Response): void {
    const { timings, matchAttempts, finalMatch } = debugInfo

    this.log('info', `📊 Route debugging summary for ${debugInfo.method} ${debugInfo.path}`, {
      requestId: debugInfo.requestId,
      totalTime: `${timings.total.toFixed(2)}ms`,
      matchAttempts: matchAttempts.length,
      successfulMatch: !!finalMatch,
      responseStatus: response?.status,
      memoryDelta: `${(debugInfo.performance.memoryUsage.heapUsed / 1024 / 1024).toFixed(2)}MB`,
      cpuTime: `${(debugInfo.performance.cpuTime / 1000).toFixed(2)}ms`,
    })

    // Log failed matches if any
    const failedMatches = matchAttempts.filter(attempt => !attempt.matched)
    if (failedMatches.length > 0) {
      this.log('warn', `❌ ${failedMatches.length} failed route matches:`, failedMatches.map(attempt => `${attempt.method} ${attempt.pattern} (${attempt.reason})`),
      )
    }

    // Log performance warnings
    if (timings.total > 1000) {
      this.log('warn', `⚠️  Slow request detected: ${timings.total.toFixed(2)}ms`)
    }

    if (debugInfo.performance.memoryUsage.heapUsed > 50 * 1024 * 1024) { // 50MB
      this.log('warn', `⚠️  High memory usage: ${(debugInfo.performance.memoryUsage.heapUsed / 1024 / 1024).toFixed(2)}MB`)
    }
  }

  /**
   * Check if should log at level
   */
  private shouldLog(level: string): boolean {
    const levels = { debug: 0, info: 1, warn: 2, error: 3 }
    const currentLevel = levels[this.config.logLevel as keyof typeof levels] || 0
    const messageLevel = levels[level as keyof typeof levels] || 0
    return messageLevel >= currentLevel
  }
}

/**
 * Global route debugger instance
 */
let globalDebugger: RouteDebugger | null = null

/**
 * Initialize global route debugger
 */
export function initializeRouteDebugger(config?: RouteDebugConfig): RouteDebugger {
  globalDebugger = new RouteDebugger(config)
  return globalDebugger
}

/**
 * Get global route debugger
 */
export function getRouteDebugger(): RouteDebugger | null {
  return globalDebugger
}

/**
 * Route debugging middleware factory
 */
export function createRouteDebugMiddleware(config?: RouteDebugConfig, debuggerInstance?: RouteDebugger) {
  const routeDebugger = debuggerInstance || globalDebugger || new RouteDebugger(config)

  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    const requestId = routeDebugger.startDebugging(req)

    // Add debugger to request for route matching
    Reflect.set(req, 'debugger', routeDebugger)
    Reflect.set(req, 'debugRequestId', requestId)

    const startTime = performance.now()

    try {
      const response = await next()

      const endTime = performance.now()
      routeDebugger.recordTiming(requestId, 'total', endTime - startTime)

      routeDebugger.finishDebugging(requestId, response)

      return response
    }
    catch (error) {
      const endTime = performance.now()
      routeDebugger.recordTiming(requestId, 'total', endTime - startTime)

      routeDebugger.finishDebugging(requestId)
      throw error
    }
  }
}

/**
 * Route debugging helpers
 */
export const RouteDebugHelpers = {
  /**
   * Record route match attempt from request context
   */
  recordMatch: (req: EnhancedRequest, pattern: string, method: string, matched: boolean, reason?: string, params?: Record<string, string>): void => {
    const routeDebugger = (req as any).debugger as RouteDebugger
    const requestId = (req as any).debugRequestId as string

    if (routeDebugger && requestId) {
      routeDebugger.recordMatchAttempt(requestId, pattern, method, matched, reason, params)
    }
  },

  /**
   * Record final match from request context
   */
  recordFinalMatch: (req: EnhancedRequest, pattern: string, handler: (...args: any[]) => any, middleware: ((...args: any[]) => any)[], params: Record<string, string>): void => {
    const routeDebugger = (req as any).debugger as RouteDebugger
    const requestId = (req as any).debugRequestId as string

    if (routeDebugger && requestId) {
      routeDebugger.recordFinalMatch(requestId, pattern, handler, middleware, params)
    }
  },

  /**
   * Record timing from request context
   */
  recordTiming: (req: EnhancedRequest, phase: keyof RouteDebugInfo['timings'], duration: number): void => {
    const routeDebugger = (req as any).debugger as RouteDebugger
    const requestId = (req as any).debugRequestId as string

    if (routeDebugger && requestId) {
      routeDebugger.recordTiming(requestId, phase, duration)
    }
  },
}
