import type {
  EnhancedRequest,
  ExtractRouteParams,
  SSEConfig,
  SSEEvent,
  SSERouteHandler,
} from '../types'

const sharedSSEEncoder = new TextEncoder()

/**
 * Server-Sent Events handler
 */
export class SSEHandler {
  private config: Required<SSEConfig>
  private controller?: ReadableStreamDefaultController<Uint8Array>
  private isConnected = false
  private heartbeatInterval?: ReturnType<typeof setInterval>
  private timeoutTimer?: ReturnType<typeof setTimeout>
  private abortSignal?: AbortSignal
  private abortListener?: () => void
  private disconnectListeners = new Set<() => void>()

  constructor(config: SSEConfig = {}) {
    this.config = {
      heartbeatInterval: config.heartbeatInterval ?? 30000,
      enableHeartbeat: config.enableHeartbeat ?? true,
      maxConnections: config.maxConnections ?? 1000,
      connectionTimeout: config.connectionTimeout ?? 300000,
      retryDelay: config.retryDelay ?? 3000,
      retryInterval: config.retryInterval ?? 3000,
      keepAlive: config.keepAlive ?? 30000,
      compression: config.compression ?? 'none',
      headers: config.headers ?? {},
    }
  }

  /**
   * Register a callback invoked when the SSE connection disconnects.
   */
  onDisconnect(listener: () => void): void {
    this.disconnectListeners.add(listener)
  }

  /**
   * Create SSE response stream
   */
  createStream(signal?: AbortSignal): Response {
    const stream = new ReadableStream({
      start: (controller) => {
        this.controller = controller
        this.isConnected = true
        this.setupHeartbeat()
        this.setupConnectionTimeout()
        this.attachAbortSignal(signal)
        this.sendRetryDelay()
      },
      cancel: () => {
        this.disconnect()
      },
    })

    const headers = new Headers({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...this.config.headers,
    })

    return new Response(stream, {
      status: 200,
      headers,
    })
  }

  /**
   * Send an SSE event
   */
  send(event: SSEEvent): boolean {
    if (!this.isConnected || !this.controller) {
      return false
    }

    try {
      const eventData = this.formatEvent(event)
      this.controller.enqueue(sharedSSEEncoder.encode(eventData))
      return true
    }
    catch (error) {
      console.error('Failed to send SSE event:', error)
      this.disconnect()
      return false
    }
  }

  /**
   * Send multiple events
   */
  sendBatch(events: SSEEvent[]): number {
    let sentCount = 0
    for (const event of events) {
      if (this.send(event)) {
        sentCount++
      }
      else {
        break
      }
    }
    return sentCount
  }

  /**
   * Send a simple message
   */
  message(data: any, id?: string): boolean {
    return this.send({
      data,
      id,
    })
  }

  /**
   * Send an event with type
   */
  event(type: string, data: any, id?: string): boolean {
    return this.send({
      event: type,
      data,
      id,
    })
  }

  /**
   * Send a comment (for debugging)
   */
  comment(text: string): boolean {
    if (!this.isConnected || !this.controller) {
      return false
    }

    try {
      const lines = String(text).split(/\r\n|\r|\n/)
      const commentData = `${lines.map(line => `: ${line}`).join('\n')}\n\n`
      this.controller.enqueue(sharedSSEEncoder.encode(commentData))
      return true
    }
    catch (error) {
      console.error('Failed to send SSE comment:', error)
      this.disconnect()
      return false
    }
  }

  /**
   * Close the connection (idempotent — clears controller reference so double-close never throws)
   */
  close(): void {
    this.disconnect()
    const ctrl = this.controller
    this.controller = undefined
    if (ctrl) {
      try {
        ctrl.close()
      }
      catch {
        // Controller already closed or errored
      }
    }
  }

  /**
   * Check if connection is active
   */
  get connected(): boolean {
    return this.isConnected
  }

  /**
   * Format SSE event according to specification
   */
  private formatEvent(event: SSEEvent): string {
    let formatted = ''

    if (event.id !== undefined) {
      const safeId = String(event.id).replace(/[\r\n\0]/g, '')
      formatted += `id: ${safeId}\n`
    }

    if (event.event !== undefined) {
      const safeEvent = String(event.event).replace(/[\r\n\0]/g, '')
      if (safeEvent)
        formatted += `event: ${safeEvent}\n`
    }

    if (event.retry !== undefined && Number.isFinite(event.retry) && event.retry >= 0) {
      formatted += `retry: ${Math.trunc(event.retry)}\n`
    }

    if (event.data !== undefined) {
      const dataStr = typeof event.data === 'string'
        ? event.data
        : (JSON.stringify(event.data) ?? 'null')

      // Handle multi-line data per WHATWG SSE spec (CRLF, CR, and LF)
      const lines = dataStr.split(/\r\n|\r|\n/)
      for (const line of lines) {
        formatted += `data: ${line}\n`
      }
    }

    formatted += '\n'
    return formatted
  }

  /**
   * Setup heartbeat to keep connection alive
   */
  private setupHeartbeat(): void {
    if (!this.config.enableHeartbeat)
      return

    this.heartbeatInterval = setInterval(() => {
      if (this.isConnected) {
        this.comment('heartbeat')
      }
      else {
        this.clearHeartbeat()
      }
    }, this.config.heartbeatInterval)
    this.heartbeatInterval.unref?.()
  }

  private setupConnectionTimeout(): void {
    if (this.config.connectionTimeout > 0 && Number.isFinite(this.config.connectionTimeout)) {
      this.timeoutTimer = setTimeout(() => {
        this.close()
      }, this.config.connectionTimeout)
      this.timeoutTimer.unref?.()
    }
  }

  private attachAbortSignal(signal?: AbortSignal): void {
    if (!signal)
      return
    if (signal.aborted) {
      this.close()
      return
    }
    this.abortSignal = signal
    this.abortListener = () => this.close()
    signal.addEventListener('abort', this.abortListener, { once: true })
  }

  /**
   * Clear heartbeat interval
   */
  private clearHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
      this.heartbeatInterval = undefined
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = undefined
    }
    if (this.abortSignal && this.abortListener) {
      this.abortSignal.removeEventListener('abort', this.abortListener)
      this.abortSignal = undefined
      this.abortListener = undefined
    }
  }

  /**
   * Send retry delay instruction (without a `data:` field so clients don't fire a blank message event)
   */
  private sendRetryDelay(): void {
    if (this.config.retryDelay > 0 && this.isConnected && this.controller) {
      try {
        this.controller.enqueue(sharedSSEEncoder.encode(`retry: ${Math.trunc(this.config.retryDelay)}\n\n`))
      }
      catch {
        this.disconnect()
      }
    }
  }

  /**
   * Disconnect and cleanup
   */
  private disconnect(): void {
    const wasConnected = this.isConnected
    this.isConnected = false
    this.clearHeartbeat()
    if (wasConnected) {
      for (const listener of this.disconnectListeners) {
        try {
          listener()
        }
        catch {
          // Ignore listener errors during teardown
        }
      }
      this.disconnectListeners.clear()
    }
  }
}

/**
 * SSE connection manager
 */
export class SSEConnectionManager {
  private connections = new Map<string, SSEHandler>()
  private connectionCounts = new Map<string, number>()

  /**
   * Create or get SSE connection
   */
  createConnection(
    connectionId: string,
    config: SSEConfig = {},
  ): SSEHandler {
    // Enforce maxConnections (default 1000 so unbounded connections cannot exhaust memory)
    const maxConnections = config.maxConnections ?? 1000
    if (maxConnections > 0 && Number.isFinite(maxConnections) && this.connections.size >= maxConnections && !this.connections.has(connectionId)) {
      throw new Error(`Maximum connections exceeded (${maxConnections})`)
    }

    // Close existing connection with the same ID cleanly before replacing so no heartbeat leaks
    const existing = this.connections.get(connectionId)
    if (existing) {
      existing.close()
      this.connections.delete(connectionId)
    }

    const handler = new SSEHandler(config)
    this.connections.set(connectionId, handler)
    this.connectionCounts.set(connectionId, 1)

    handler.onDisconnect(() => {
      if (this.connections.get(connectionId) === handler) {
        this.connections.delete(connectionId)
        this.connectionCounts.delete(connectionId)
      }
    })

    return handler
  }

  /**
   * Get existing connection
   */
  getConnection(connectionId: string): SSEHandler | undefined {
    return this.connections.get(connectionId)
  }

  /**
   * Close connection
   */
  closeConnection(connectionId: string): boolean {
    const handler = this.connections.get(connectionId)
    if (handler) {
      handler.close()
      this.connections.delete(connectionId)

      const currentCount = this.connectionCounts.get(connectionId) || 0
      if (currentCount <= 1) {
        this.connectionCounts.delete(connectionId)
      }
      else {
        this.connectionCounts.set(connectionId, currentCount - 1)
      }

      return true
    }
    return false
  }

  /**
   * Broadcast to all connections
   */
  broadcast(event: SSEEvent): number {
    let sentCount = 0
    for (const handler of this.connections.values()) {
      if (handler.send(event)) {
        sentCount++
      }
    }
    return sentCount
  }

  /**
   * Broadcast to specific connections
   */
  broadcastToConnections(connectionIds: string[], event: SSEEvent): number {
    let sentCount = 0
    for (const id of connectionIds) {
      const handler = this.connections.get(id)
      if (handler && handler.send(event)) {
        sentCount++
      }
    }
    return sentCount
  }

  /**
   * Get connection statistics
   */
  getStats(): { totalConnections: number, connectionsByUser: Record<string, number>, activeConnections: string[] } {
    return {
      totalConnections: this.connections.size,
      connectionsByUser: Object.fromEntries(this.connectionCounts),
      activeConnections: Array.from(this.connections.keys()),
    }
  }

  /**
   * Cleanup dead connections
   */
  cleanup(): void {
    for (const [id, handler] of this.connections.entries()) {
      if (!handler.connected) {
        this.closeConnection(id)
      }
    }
  }
}

/**
 * Global SSE connection manager instance
 */
export const sseManager: SSEConnectionManager = new SSEConnectionManager()

/**
 * SSE middleware for route handlers
 */
export function createSSEMiddleware(config: SSEConfig = {}) {
  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    // RFC 9110 §12.5.1: missing Accept or wildcard Accept (*/*, text/*) accepts text/event-stream
    const accept = req.headers.get('accept')
    if (
      accept
      && !accept.includes('text/event-stream')
      && !accept.includes('*/*')
      && !accept.includes('text/*')
    ) {
      return new Response('SSE not supported', { status: 406 })
    }

    // Add SSE helper to request
    const handler = new SSEHandler(config)
    req.sse = {
      id: crypto.randomUUID(),
      eventSource: handler,
    }

    return next()
  }
}

/**
 * SSE utility functions
 */
export const SSEUtils = {
  /**
   * Create a simple SSE route handler
   */
  createHandler<TPath extends string>(
    handler: SSERouteHandler<TPath>,
  ): (req: EnhancedRequest & { params: ExtractRouteParams<TPath> }) => Promise<Response> {
    return async (req) => {
      const sse = new SSEHandler()
      const response = sse.createStream(req.signal)

      // Guard synchronous throws from handler(req) so heartbeat/timeout timers never leak
      let result: ReturnType<SSERouteHandler<TPath>>
      try {
        result = handler(req)
      }
      catch (error) {
        sse.close()
        throw error
      }

      // Consume the generator
      ;(async () => {
        try {
          // Check if result is a function (SSEGenerator) or already an AsyncGenerator
          const generator = typeof result === 'function' ? result() : result
          for await (const event of generator) {
            if (!sse.send(event)) {
              break
            }
          }
        }
        catch (error) {
          console.error('SSE handler error:', error)
        }
        finally {
          sse.close()
        }
      })()

      return response
    }
  },

  /**
   * Create SSE event from object
   */
  createEvent(data: any, options: Partial<SSEEvent> = {}): SSEEvent {
    return {
      data,
      ...options,
    }
  },

  /**
   * Validate SSE event
   */
  validateEvent(event: SSEEvent): boolean {
    return event.data !== undefined || event.event !== undefined
  },

  /**
   * Create periodic SSE sender
   */
  createPeriodicSender(
    sse: SSEHandler,
    dataFn: () => any | Promise<any>,
    intervalMs: number,
  ): () => void {
    const interval: ReturnType<typeof setInterval> = setInterval(async () => {
      try {
        const data = await dataFn()
        if (!sse.send({ data })) {
          clearInterval(interval)
        }
      }
      catch (error) {
        console.error('Periodic SSE sender error:', error)
        sse.close()
        clearInterval(interval)
      }
    }, intervalMs)

    return () => clearInterval(interval)
  },

  /**
   * Create SSE from async iterable
   */
  async fromAsyncIterable<T>(
    sse: SSEHandler,
    iterable: AsyncIterable<T>,
    transform?: (item: T) => SSEEvent,
  ): Promise<void> {
    try {
      for await (const item of iterable) {
        const event = transform ? transform(item) : { data: item }
        if (!sse.send(event)) {
          break
        }
      }
    }
    catch (error) {
      console.error('SSE from async iterable error:', error)
    }
    finally {
      sse.close()
    }
  },
}
