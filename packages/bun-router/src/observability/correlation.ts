/**
 * Observability & Monitoring - Request Correlation IDs across Services
 *
 * Enterprise-grade request correlation for distributed systems tracing
 */

import type { EnhancedRequest } from '../types'
import { clientAddress } from '../request/client-address'

export interface CorrelationConfig {
  headerName?: string
  generateId?: () => string
  propagateHeaders?: string[]
  /** Origins allowed to receive propagated identity headers (e.g. ['https://internal.example.com']) */
  trustedOrigins?: string[]
  enableLogging?: boolean
  logLevel?: 'debug' | 'info' | 'warn' | 'error'
  maxIdLength?: number
  maxContexts?: number
  maxServiceCallsPerContext?: number
  validateId?: (id: string) => boolean
  /** Optional authorization guard for the trace inspection endpoint */
  authorizeTraceEndpoint?: (req: EnhancedRequest) => boolean
}

const IDENTITY_HEADERS = new Set(['x-user-id', 'x-session-id', 'authorization', 'cookie'])
const SENSITIVE_RESPONSE_HEADERS = new Set(['set-cookie', 'authorization', 'www-authenticate', 'x-api-key'])

export interface CorrelationContext {
  correlationId: string
  parentId?: string
  spanId?: string
  traceId?: string
  userId?: string
  sessionId?: string
  requestId?: string
  metadata: Record<string, any>
  startTime: number
  headers: Record<string, string>
}

export interface ServiceCall {
  id?: string
  serviceName: string
  method: string
  url: string
  correlationId: string
  parentId?: string
  startTime: number
  endTime?: number
  duration?: number
  status?: number
  error?: string
  metadata?: Record<string, any>
}

const LOG_LEVEL_PRIORITY: Record<'debug' | 'info' | 'warn' | 'error', number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
}

/**
 * Correlation ID manager
 */
export class CorrelationManager {
  private config: CorrelationConfig
  private contexts = new Map<string, CorrelationContext>()
  private serviceCalls = new Map<string, ServiceCall[]>()
  private activeRequests = new Set<string>()

  constructor(config: CorrelationConfig = {}) {
    this.config = {
      headerName: 'x-correlation-id',
      generateId: this.generateUUID,
      propagateHeaders: [
        'x-correlation-id',
        'x-request-id',
        'x-trace-id',
        'x-span-id',
      ],
      enableLogging: true,
      logLevel: 'info',
      maxIdLength: 128,
      maxContexts: 10000,
      maxServiceCallsPerContext: 500,
      validateId: this.isValidId,
      ...config,
    }
  }

  /**
   * Generate cryptographically secure UUID v4
   */
  private generateUUID(): string {
    return crypto.randomUUID()
  }

  /**
   * Validate correlation ID format
   */
  private isValidId(id: string): boolean {
    const maxLen = this.config?.maxIdLength ?? 128
    return typeof id === 'string'
      && id.length > 0
      && id.length <= maxLen
      && /^[\w-]+$/.test(id)
  }

  private storeContext(correlationId: string, context: CorrelationContext): void {
    const maxContexts = this.config.maxContexts ?? 10000
    if (!this.contexts.has(correlationId) && this.contexts.size >= maxContexts) {
      // Evict oldest inactive context, or oldest context if all active
      let evicted = false
      for (const id of this.contexts.keys()) {
        if (!this.activeRequests.has(id)) {
          this.contexts.delete(id)
          this.serviceCalls.delete(id)
          evicted = true
          break
        }
      }
      if (!evicted) {
        const oldest = this.contexts.keys().next().value
        if (oldest !== undefined) {
          this.contexts.delete(oldest)
          this.serviceCalls.delete(oldest)
        }
      }
    }
    this.contexts.set(correlationId, context)
  }

  getConfig(): CorrelationConfig {
    return this.config
  }

  /**
   * Extract correlation context from request
   */
  extractContext(req: EnhancedRequest): CorrelationContext {
    const headers = req.headers

    // Try to get existing correlation ID
    let correlationId = headers.get(this.config.headerName!)
      || headers.get('x-request-id')
      || headers.get('x-trace-id')

    // Generate new ID if not found or invalid
    if (!correlationId || !this.config.validateId!(correlationId)) {
      correlationId = this.config.generateId!()
    }

    // Extract other correlation headers (reject self-referential parentId)
    const rawParentId = headers.get('x-parent-id')
    const parentId = rawParentId && rawParentId !== correlationId && this.config.validateId!(rawParentId)
      ? rawParentId
      : null
    const spanId = headers.get('x-span-id')
    const traceId = headers.get('x-trace-id')
    const userId = headers.get('x-user-id')
    const sessionId = headers.get('x-session-id')
    const requestId = headers.get('x-request-id')

    // Build propagation headers
    const propagationHeaders: Record<string, string> = {}
    for (const headerName of this.config.propagateHeaders!) {
      const value = headers.get(headerName)
      if (value) {
        propagationHeaders[headerName] = value
      }
    }

    // Ensure correlation ID is in propagation headers
    propagationHeaders[this.config.headerName!] = correlationId

    const context: CorrelationContext = {
      correlationId,
      parentId: parentId || undefined,
      spanId: spanId || undefined,
      traceId: traceId || correlationId,
      userId: userId || undefined,
      sessionId: sessionId || undefined,
      requestId: requestId || correlationId,
      metadata: {
        method: req.method,
        url: req.url,
        userAgent: headers.get('user-agent') || '',
        remoteAddr: clientAddress(req) ?? 'unknown',
      },
      startTime: Date.now(),
      headers: propagationHeaders,
    }

    // Store context (bounded)
    this.storeContext(correlationId, context)
    this.activeRequests.add(correlationId)

    // Log context creation
    if (this.config.enableLogging) {
      this.log('info', `Created correlation context: ${correlationId}`, {
        correlationId,
        method: req.method,
        url: req.url,
        parentId,
      })
    }

    return context
  }

  /**
   * Get correlation context by ID
   */
  getContext(correlationId: string): CorrelationContext | undefined {
    return this.contexts.get(correlationId)
  }

  /**
   * Update correlation context
   */
  updateContext(correlationId: string, updates: Partial<CorrelationContext>): void {
    const context = this.contexts.get(correlationId)
    if (context) {
      Object.assign(context, updates)
      this.contexts.set(correlationId, context)
    }
  }

  /**
   * Add metadata to correlation context
   */
  addMetadata(correlationId: string, metadata: Record<string, any>): void {
    const context = this.contexts.get(correlationId)
    if (context) {
      Object.assign(context.metadata, metadata)
    }
  }

  /**
   * Create child correlation context
   */
  createChildContext(parentId: string, serviceName: string): CorrelationContext {
    const parent = this.contexts.get(parentId)
    if (!parent) {
      throw new Error(`Parent context not found: ${parentId}`)
    }

    const childId = this.config.generateId!()
    const childContext: CorrelationContext = {
      correlationId: childId,
      parentId: parent.correlationId,
      spanId: childId,
      traceId: parent.traceId,
      userId: parent.userId,
      sessionId: parent.sessionId,
      requestId: parent.requestId,
      metadata: {
        ...parent.metadata,
        serviceName,
        parentService: parent.metadata.serviceName,
      },
      startTime: Date.now(),
      headers: {
        ...parent.headers,
        [this.config.headerName!]: childId,
        'x-parent-id': parent.correlationId,
        'x-span-id': childId,
      },
    }

    this.storeContext(childId, childContext)
    this.activeRequests.add(childId)

    return childContext
  }

  /**
   * Record service call and return its unique call ID for accurate concurrent completion matching.
   */
  recordServiceCall(call: Omit<ServiceCall, 'startTime'>): string {
    const callId = call.id || this.generateUUID()
    const serviceCall: ServiceCall = {
      ...call,
      id: callId,
      startTime: Date.now(),
    }

    const calls = this.serviceCalls.get(call.correlationId) || []
    const maxCalls = this.config.maxServiceCallsPerContext ?? 500
    if (calls.length >= maxCalls) {
      calls.shift()
    }
    calls.push(serviceCall)
    this.serviceCalls.set(call.correlationId, calls)

    if (this.config.enableLogging) {
      this.log('debug', `Service call started: ${call.serviceName}`, {
        correlationId: call.correlationId,
        callId,
        service: call.serviceName,
        method: call.method,
        url: call.url,
      })
    }

    return callId
  }

  /**
   * Complete service call (matches by unique `callId` when provided to avoid concurrent collisions)
   */
  completeServiceCall(
    correlationId: string,
    serviceName: string,
    status: number,
    error?: string,
    metadata?: Record<string, any>,
    callId?: string,
  ): void {
    const calls = this.serviceCalls.get(correlationId) || []
    const call = callId
      ? calls.find(c => c.id === callId && !c.endTime)
      : calls.find(c => c.serviceName === serviceName && !c.endTime)

    if (call) {
      call.endTime = Date.now()
      call.duration = call.endTime - call.startTime
      call.status = status
      call.error = error
      call.metadata = metadata

      if (this.config.enableLogging) {
        const level = status >= 400 ? 'warn' : 'debug'
        this.log(level, `Service call completed: ${serviceName}`, {
          correlationId,
          callId: call.id,
          service: serviceName,
          status,
          duration: call.duration,
          error,
        })
      }
    }
  }

  /**
   * Get service calls for correlation ID
   */
  getServiceCalls(correlationId: string): ServiceCall[] {
    return this.serviceCalls.get(correlationId) || []
  }

  /**
   * Finish correlation context
   */
  finishContext(correlationId: string, status?: number, error?: string): void {
    const context = this.contexts.get(correlationId)
    if (context) {
      const duration = Date.now() - context.startTime

      // Add completion metadata
      context.metadata.endTime = Date.now()
      context.metadata.duration = duration
      context.metadata.status = status
      context.metadata.error = error

      this.activeRequests.delete(correlationId)

      if (this.config.enableLogging) {
        const level = status && status >= 400 ? 'warn' : 'info'
        this.log(level, `Correlation context finished: ${correlationId}`, {
          correlationId,
          duration,
          status,
          error,
          serviceCalls: this.getServiceCalls(correlationId).length,
        })
      }
    }
  }

  /**
   * Create HTTP client with correlation propagation
   */
  createHttpClient(correlationId: string): {
    fetch: (url: string, options?: RequestInit) => Promise<Response>
    get: (url: string, options?: RequestInit) => Promise<Response>
    post: (url: string, options?: RequestInit) => Promise<Response>
    put: (url: string, options?: RequestInit) => Promise<Response>
    delete: (url: string, options?: RequestInit) => Promise<Response>
  } {
    const context = this.contexts.get(correlationId)
    if (!context) {
      throw new Error(`Correlation context not found: ${correlationId}`)
    }

    return {
      fetch: async (url: string, options: RequestInit = {}): Promise<Response> => {
        const parsedTarget = new URL(url)
        const serviceName = parsedTarget.hostname
        const isTrustedOrigin = Array.isArray(this.config.trustedOrigins)
          && this.config.trustedOrigins.includes(parsedTarget.origin)

        // Record service call start with unique call ID
        const callId = this.recordServiceCall({
          serviceName,
          method: options.method || 'GET',
          url,
          correlationId,
          parentId: context.correlationId,
        })

        // Add correlation headers (never leak identity headers to untrusted origins)
        const headers = new Headers(options.headers)
        Object.entries(context.headers).forEach(([key, value]) => {
          if (!isTrustedOrigin && IDENTITY_HEADERS.has(key.toLowerCase())) {
            return
          }
          headers.set(key, value)
        })

        try {
          const response = await fetch(url, {
            ...options,
            headers,
          })

          // Redact sensitive response headers before storing in trace metadata
          const safeResponseHeaders: Record<string, string> = {}
          response.headers.forEach((value, key) => {
            safeResponseHeaders[key] = SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase())
              ? '[REDACTED]'
              : value
          })

          // Record completion matched by unique callId
          this.completeServiceCall(
            correlationId,
            serviceName,
            response.status,
            response.ok ? undefined : `HTTP ${response.status}`,
            {
              responseHeaders: safeResponseHeaders,
            },
            callId,
          )

          return response
        }
        catch (error) {
          // Record error matched by unique callId
          this.completeServiceCall(
            correlationId,
            serviceName,
            0,
            error instanceof Error ? error.message : String(error),
            undefined,
            callId,
          )
          throw error
        }
      },

      get: (url: string, options?: RequestInit): Promise<Response> =>
        this.createHttpClient(correlationId).fetch(url, { ...options, method: 'GET' }),

      post: (url: string, options?: RequestInit): Promise<Response> =>
        this.createHttpClient(correlationId).fetch(url, { ...options, method: 'POST' }),

      put: (url: string, options?: RequestInit): Promise<Response> =>
        this.createHttpClient(correlationId).fetch(url, { ...options, method: 'PUT' }),

      delete: (url: string, options?: RequestInit): Promise<Response> =>
        this.createHttpClient(correlationId).fetch(url, { ...options, method: 'DELETE' }),
    }
  }

  /**
   * Get correlation trace
   */
  getTrace(correlationId: string): {
    context: CorrelationContext
    serviceCalls: ServiceCall[]
    children: string[]
  } | null {
    const context = this.contexts.get(correlationId)
    if (!context)
      return null

    const serviceCalls = this.getServiceCalls(correlationId)

    // Find child contexts
    const children = Array.from(this.contexts.values())
      .filter(ctx => ctx.parentId === correlationId)
      .map(ctx => ctx.correlationId)

    return {
      context,
      serviceCalls,
      children,
    }
  }

  /**
   * Get full trace tree (cycle-safe with visited set)
   */
  getFullTrace(rootCorrelationId: string): any {
    const visited = new Set<string>()
    const buildTrace = (correlationId: string): any => {
      if (visited.has(correlationId))
        return null
      visited.add(correlationId)

      const trace = this.getTrace(correlationId)
      if (!trace)
        return null

      return {
        ...trace,
        children: trace.children
          .filter(childId => !visited.has(childId))
          .map(childId => buildTrace(childId))
          .filter(Boolean),
      }
    }

    return buildTrace(rootCorrelationId)
  }

  /**
   * Cleanup old contexts
   */
  cleanup(maxAge = 3600000): void { // 1 hour default
    const cutoff = Date.now() - maxAge

    for (const [id, context] of this.contexts.entries()) {
      if (context.startTime < cutoff && !this.activeRequests.has(id)) {
        this.contexts.delete(id)
        this.serviceCalls.delete(id)
      }
    }
  }

  /**
   * Get statistics
   */
  getStats(): {
    activeContexts: number
    totalContexts: number
    totalServiceCalls: number
    averageCallsPerContext: number
  } {
    const totalServiceCalls = Array.from(this.serviceCalls.values())
      .reduce((sum, calls) => sum + calls.length, 0)

    return {
      activeContexts: this.activeRequests.size,
      totalContexts: this.contexts.size,
      totalServiceCalls,
      averageCallsPerContext: this.contexts.size > 0 ? totalServiceCalls / this.contexts.size : 0,
    }
  }

  /**
   * Log with correlation context (respects configured `logLevel`)
   */
  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, data: any): void {
    if (!this.config.enableLogging)
      return

    const minLevel = this.config.logLevel ?? 'info'
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[minLevel])
      return

    const logData = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...data,
    }

    console.log(`[CORRELATION] ${JSON.stringify(logData)}`)
  }
}

/**
 * Global correlation manager
 */
let globalCorrelationManager: CorrelationManager | null = null

/**
 * Initialize global correlation manager
 */
export function initializeCorrelation(config?: CorrelationConfig): CorrelationManager {
  globalCorrelationManager = new CorrelationManager(config)
  return globalCorrelationManager
}

/**
 * Get global correlation manager
 */
export function getCorrelationManager(): CorrelationManager | null {
  return globalCorrelationManager
}

/**
 * Correlation middleware factory
 */
export function createCorrelationMiddleware(config?: Partial<CorrelationConfig>) {
  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    const manager = getCorrelationManager()
    if (!manager) {
      return await next()
    }

    // Extract correlation context
    const context = manager.extractContext(req)

    // Add context to request
    ;(req as any).correlationId = context.correlationId
    ;(req as any).correlationContext = context
    ;(req as any).httpClient = manager.createHttpClient(context.correlationId)

    let response: Response
    try {
      response = await next()

      // Finish context with success
      manager.finishContext(context.correlationId, response.status)
    }
    catch (error) {
      // Finish context with error
      manager.finishContext(
        context.correlationId,
        500,
        error instanceof Error ? error.message : String(error),
      )
      throw error
    }

    // Add correlation headers to response
    const responseHeaders = new Headers(response.headers)
    responseHeaders.set(config?.headerName || 'x-correlation-id', context.correlationId)
    responseHeaders.set('x-request-id', context.requestId || context.correlationId)

    if (context.traceId) {
      responseHeaders.set('x-trace-id', context.traceId)
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    })
  }
}

/**
 * Correlation helper functions
 */
export const CorrelationHelpers = {
  /**
   * Get correlation ID from request
   */
  getId: (req: EnhancedRequest): string | null => {
    return (req as any).correlationId || null
  },

  /**
   * Get correlation context from request
   */
  getContext: (req: EnhancedRequest): CorrelationContext | null => {
    return (req as any).correlationContext || null
  },

  /**
   * Get HTTP client from request
   */
  getHttpClient: (req: EnhancedRequest): any => {
    return (req as any).httpClient || null
  },

  /**
   * Add metadata to current correlation
   */
  addMetadata: (req: EnhancedRequest, metadata: Record<string, any>): void => {
    const manager = getCorrelationManager()
    const correlationId = CorrelationHelpers.getId(req)

    if (manager && correlationId) {
      manager.addMetadata(correlationId, metadata)
    }
  },

  /**
   * Create child context for service call
   */
  createChild: (req: EnhancedRequest, serviceName: string): CorrelationContext | null => {
    const manager = getCorrelationManager()
    const correlationId = CorrelationHelpers.getId(req)

    if (manager && correlationId) {
      return manager.createChildContext(correlationId, serviceName)
    }

    return null
  },

  /**
   * Get trace for current request
   */
  getTrace: (req: EnhancedRequest): any => {
    const manager = getCorrelationManager()
    const correlationId = CorrelationHelpers.getId(req)

    if (manager && correlationId) {
      return manager.getFullTrace(correlationId)
    }

    return null
  },
}

function sanitizeTraceForResponse(node: any): any {
  if (!node)
    return node
  const sanitizedContext = node.context
    ? {
        correlationId: node.context.correlationId,
        parentId: node.context.parentId,
        spanId: node.context.spanId,
        traceId: node.context.traceId,
        requestId: node.context.requestId,
        startTime: node.context.startTime,
        metadata: node.context.metadata
          ? {
              method: node.context.metadata.method,
              status: node.context.metadata.status,
              duration: node.context.metadata.duration,
              serviceName: node.context.metadata.serviceName,
            }
          : {},
      }
    : undefined

  const sanitizedCalls = Array.isArray(node.serviceCalls)
    ? node.serviceCalls.map((call: ServiceCall) => ({
        serviceName: call.serviceName,
        method: call.method,
        correlationId: call.correlationId,
        startTime: call.startTime,
        endTime: call.endTime,
        duration: call.duration,
        status: call.status,
        error: call.error,
      }))
    : []

  return {
    context: sanitizedContext,
    serviceCalls: sanitizedCalls,
    children: Array.isArray(node.children)
      ? node.children.map(sanitizeTraceForResponse)
      : [],
  }
}

/**
 * Correlation endpoint handlers
 */
export const CorrelationEndpoints = {
  /**
   * Get correlation trace endpoint (requires authorization or redacts sensitive fields)
   */
  trace: async (req: EnhancedRequest): Promise<Response> => {
    const manager = getCorrelationManager()
    if (!manager) {
      return new Response('Correlation not initialized', { status: 500 })
    }

    const authz = manager.getConfig().authorizeTraceEndpoint
    if (authz && !authz(req)) {
      return new Response('Forbidden', { status: 403 })
    }

    const url = new URL(req.url)
    const correlationId = url.searchParams.get('id') || CorrelationHelpers.getId(req)

    if (!correlationId) {
      return new Response('Correlation ID required', { status: 400 })
    }

    const trace = manager.getFullTrace(correlationId)
    if (!trace) {
      return new Response('Trace not found', { status: 404 })
    }

    const payload = authz ? trace : sanitizeTraceForResponse(trace)

    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
    })
  },

  /**
   * Get correlation statistics endpoint
   */
  stats: async (_req: EnhancedRequest): Promise<Response> => {
    const manager = getCorrelationManager()
    if (!manager) {
      return new Response('Correlation not initialized', { status: 500 })
    }

    const stats = manager.getStats()

    return new Response(JSON.stringify(stats, null, 2), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
    })
  },
}
