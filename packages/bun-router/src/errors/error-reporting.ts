/**
 * Advanced Error Handling - Error Reporting Integration
 *
 * Integration with external error reporting services (Sentry, Bugsnag, etc.)
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { ErrorContext, RouterException } from './exceptions'

export interface ErrorReportingConfig {
  enabled: boolean
  service: 'sentry' | 'bugsnag' | 'custom'
  dsn?: string
  apiKey?: string
  environment?: string
  release?: string
  sampleRate?: number
  beforeSend?: (error: Error, context: ErrorContext) => Error | null
  filters?: {
    ignoreErrors?: (string | RegExp)[]
    ignoreCodes?: string[]
    ignoreUrls?: (string | RegExp)[]
    allowUrls?: (string | RegExp)[]
  }
  tags?: Record<string, string>
  user?: {
    id?: string
    email?: string
    username?: string
  }
  extra?: Record<string, any>
  breadcrumbs?: {
    enabled: boolean
    maxBreadcrumbs: number
  }
  performance?: {
    enabled: boolean
    tracesSampleRate: number
  }
}

export interface ErrorReport {
  error: RouterException
  context: ErrorContext
  fingerprint?: string[]
  tags?: Record<string, string>
  extra?: Record<string, any>
  user?: Record<string, any>
  level?: 'debug' | 'info' | 'warning' | 'error' | 'fatal'
}

export interface ErrorReporter {
  report: (error: RouterException, context?: ErrorContext) => Promise<string | null>
  addBreadcrumb: (message: string, category?: string, level?: string, data?: Record<string, any>) => void
  setUser: (user: Record<string, any>) => void
  setTag: (key: string, value: string) => void
  setExtra: (key: string, value: any) => void
  setContext: (key: string, context: Record<string, any>) => void
  close: (timeout?: number) => Promise<boolean>
}

/**
 * Sentry error reporter implementation
 */
export class SentryReporter implements ErrorReporter {
  private config: ErrorReportingConfig
  private sentry: any
  private initPromise: Promise<void>

  constructor(config: ErrorReportingConfig) {
    this.config = config
    this.initPromise = this.initializeSentry()
  }

  private async initializeSentry(): Promise<void> {
    try {
      // Dynamic import to avoid bundling if not used
      // @ts-expect-error - Optional peer dependency
      const Sentry = await import('@sentry/node') as any

      Sentry.init({
        dsn: this.config.dsn,
        environment: this.config.environment || 'production',
        release: this.config.release,
        sampleRate: this.config.sampleRate ?? 1.0,
        beforeSend: (event: any, hint: any) => {
          const error = hint.originalException as RouterException
          if (error && this.config.beforeSend) {
            const filteredError = this.config.beforeSend(error, error.context)
            return filteredError ? event : null
          }
          return event
        },
        ignoreErrors: this.config.filters?.ignoreErrors,
        denyUrls: this.config.filters?.ignoreUrls,
        allowUrls: this.config.filters?.allowUrls,
        initialScope: {
          tags: this.config.tags,
          extra: this.config.extra,
          user: this.config.user,
        },
        maxBreadcrumbs: this.config.breadcrumbs?.maxBreadcrumbs ?? 100,
        tracesSampleRate: this.config.performance?.tracesSampleRate ?? 0.1,
      })

      this.sentry = Sentry
    }
    catch (error) {
      console.warn('Failed to initialize Sentry:', error)
    }
  }

  async report(error: RouterException, context?: ErrorContext): Promise<string | null> {
    if (!this.config.enabled) {
      return null
    }
    await this.initPromise
    if (!this.sentry) {
      return null
    }

    try {
      // Check if error should be ignored
      if (this.shouldIgnoreError(error)) {
        return null
      }

      const mergedContext = { ...error.context, ...context }

      return this.sentry.withScope((scope: any) => {
        // Set error context
        if (mergedContext.requestId) {
          scope.setTag('requestId', mergedContext.requestId)
        }
        if (mergedContext.userId) {
          scope.setUser({ id: mergedContext.userId })
        }
        if (mergedContext.traceId) {
          scope.setTag('traceId', mergedContext.traceId)
        }
        if (mergedContext.route) {
          scope.setTag('route', mergedContext.route)
        }
        if (mergedContext.method) {
          scope.setTag('method', mergedContext.method)
        }

        // Set error metadata
        scope.setTag('errorCode', error.code)
        scope.setTag('severity', error.severity)
        scope.setTag('category', error.category)
        scope.setLevel(this.mapSeverityToLevel(error.severity))

        // Set extra context
        scope.setExtra('statusCode', error.statusCode)
        scope.setExtra('retryable', error.retryable)
        scope.setExtra('timestamp', error.timestamp)
        scope.setExtra('context', mergedContext)

        // Forward per-request scoped user, tags, extras, and contexts if present
        const meta = mergedContext.metadata as Record<string, any> | undefined
        if (meta?.user && typeof meta.user === 'object') {
          scope.setUser(meta.user)
        }
        if (meta?.tags && typeof meta.tags === 'object') {
          for (const [k, v] of Object.entries(meta.tags)) {
            scope.setTag(k, String(v))
          }
        }
        if (meta?.extras && typeof meta.extras === 'object') {
          for (const [k, v] of Object.entries(meta.extras)) {
            scope.setExtra(k, v)
          }
        }
        if (meta?.contexts && typeof meta.contexts === 'object') {
          for (const [k, v] of Object.entries(meta.contexts)) {
            scope.setContext(k, v)
          }
        }

        // Set fingerprint for grouping
        const fingerprint = this.generateFingerprint(error)
        if (fingerprint.length > 0) {
          scope.setFingerprint(fingerprint)
        }

        return this.sentry.captureException(error)
      })
    }
    catch (reportingError) {
      console.error('Failed to report error to Sentry:', reportingError)
      return null
    }
  }

  addBreadcrumb(message: string, category = 'default', level = 'info', data?: Record<string, any>): void {
    if (!this.sentry || !this.config.breadcrumbs?.enabled) {
      return
    }

    this.sentry.addBreadcrumb({
      message,
      category,
      level,
      data,
      timestamp: Date.now() / 1000,
    })
  }

  setUser(user: Record<string, any>): void {
    if (!this.sentry)
      return
    this.sentry.setUser(user)
  }

  setTag(key: string, value: string): void {
    if (!this.sentry)
      return
    this.sentry.setTag(key, value)
  }

  setExtra(key: string, value: any): void {
    if (!this.sentry)
      return
    this.sentry.setExtra(key, value)
  }

  setContext(key: string, context: Record<string, any>): void {
    if (!this.sentry)
      return
    this.sentry.setContext(key, context)
  }

  async close(timeout = 2000): Promise<boolean> {
    await this.initPromise
    if (!this.sentry)
      return true
    return this.sentry.close(timeout)
  }

  private shouldIgnoreError(error: RouterException): boolean {
    const filters = this.config.filters
    if (!filters)
      return false

    // Check ignore codes
    if (filters.ignoreCodes?.includes(error.code)) {
      return true
    }

    // Check ignore errors (message patterns)
    if (filters.ignoreErrors?.some((pattern) => {
      if (typeof pattern === 'string') {
        return error.message.includes(pattern)
      }
      return pattern.test(error.message)
    })) {
      return true
    }

    return false
  }

  private mapSeverityToLevel(severity: string): string {
    switch (severity) {
      case 'low': return 'info'
      case 'medium': return 'warning'
      case 'high': return 'error'
      case 'critical': return 'fatal'
      default: return 'error'
    }
  }

  private generateFingerprint(error: RouterException): string[] {
    const fingerprint: string[] = []

    // Group by error code and category
    fingerprint.push(error.code)
    fingerprint.push(error.category)

    // Add route if available for better grouping
    if (error.context.route) {
      fingerprint.push(error.context.route)
    }

    return fingerprint
  }
}

/**
 * Bugsnag error reporter implementation
 */
export class BugsnagReporter implements ErrorReporter {
  private config: ErrorReportingConfig
  private bugsnag: any
  private initPromise: Promise<void>

  constructor(config: ErrorReportingConfig) {
    this.config = config
    this.initPromise = this.initializeBugsnag()
  }

  private async initializeBugsnag(): Promise<void> {
    try {
      // Dynamic import to avoid bundling if not used
      // @ts-expect-error - Optional peer dependency
      const Bugsnag = await import('@bugsnag/js') as any

      const releaseStage = this.config.environment || 'production'
      const enabledReleaseStages = Array.from(new Set(['production', 'staging', releaseStage]))
      Bugsnag.start({
        apiKey: this.config.apiKey!,
        appVersion: this.config.release,
        releaseStage,
        enabledReleaseStages,
        maxBreadcrumbs: this.config.breadcrumbs?.maxBreadcrumbs ?? 25,
        onError: (event: any) => {
          const error = event.originalError as RouterException
          if (error && this.config.beforeSend) {
            const filteredError = this.config.beforeSend(error, error.context)
            return filteredError !== null
          }
          return !this.shouldIgnoreError(error)
        },
      })

      this.bugsnag = Bugsnag
    }
    catch (error) {
      console.warn('Failed to initialize Bugsnag:', error)
    }
  }

  async report(error: RouterException, context?: ErrorContext): Promise<string | null> {
    if (!this.config.enabled) {
      return null
    }
    await this.initPromise
    if (!this.bugsnag) {
      return null
    }

    try {
      if (this.shouldIgnoreError(error)) {
        return null
      }

      const mergedContext = { ...error.context, ...context }

      this.bugsnag.notify(error, (event: any) => {
        // Set severity
        event.severity = this.mapSeverityToBugsnag(error.severity)

        // Set context
        event.context = mergedContext.route || mergedContext.url

        // Set user
        if (mergedContext.userId) {
          event.setUser(mergedContext.userId, undefined, undefined)
        }

        // Add metadata
        event.addMetadata('error', {
          code: error.code,
          category: error.category,
          statusCode: error.statusCode,
          retryable: error.retryable,
          timestamp: error.timestamp,
        })

        event.addMetadata('request', {
          requestId: mergedContext.requestId,
          method: mergedContext.method,
          url: mergedContext.url,
          userAgent: mergedContext.userAgent,
          ip: mergedContext.ip,
        })

        const meta = mergedContext.metadata as Record<string, any> | undefined
        if (meta?.tags && typeof meta.tags === 'object') {
          event.addMetadata('tags', meta.tags)
        }
        if (meta?.extras && typeof meta.extras === 'object') {
          event.addMetadata('extras', meta.extras)
        }
        if (meta?.contexts && typeof meta.contexts === 'object') {
          for (const [k, v] of Object.entries(meta.contexts)) {
            event.addMetadata(k, v)
          }
        }

        // Set grouping hash
        event.groupingHash = this.generateGroupingHash(error)
      })

      return 'reported' // Bugsnag doesn't return event ID
    }
    catch (reportingError) {
      console.error('Failed to report error to Bugsnag:', reportingError)
      return null
    }
  }

  addBreadcrumb(message: string, category = 'manual', _level = 'info', data?: Record<string, any>): void {
    if (!this.bugsnag || !this.config.breadcrumbs?.enabled) {
      return
    }

    this.bugsnag.leaveBreadcrumb(message, data, category)
  }

  setUser(user: Record<string, any>): void {
    if (!this.bugsnag)
      return
    this.bugsnag.setUser(user.id, user.email, user.username)
  }

  setTag(key: string, value: string): void {
    // Bugsnag doesn't have tags, use metadata instead
    if (!this.bugsnag)
      return
    this.bugsnag.addMetadata('tags', { [key]: value })
  }

  setExtra(key: string, value: any): void {
    if (!this.bugsnag)
      return
    this.bugsnag.addMetadata('extra', { [key]: value })
  }

  setContext(key: string, context: Record<string, any>): void {
    if (!this.bugsnag)
      return
    this.bugsnag.addMetadata(key, context)
  }

  async close(): Promise<boolean> {
    // Bugsnag doesn't have a close method
    return true
  }

  private shouldIgnoreError(error: RouterException): boolean {
    const filters = this.config.filters
    if (!filters)
      return false

    if (filters.ignoreCodes?.includes(error.code)) {
      return true
    }

    if (filters.ignoreErrors?.some((pattern) => {
      if (typeof pattern === 'string') {
        return error.message.includes(pattern)
      }
      return pattern.test(error.message)
    })) {
      return true
    }

    return false
  }

  private mapSeverityToBugsnag(severity: string): string {
    switch (severity) {
      case 'low': return 'info'
      case 'medium': return 'warning'
      case 'high': return 'error'
      case 'critical': return 'error'
      default: return 'warning'
    }
  }

  private generateGroupingHash(error: RouterException): string {
    return `${error.code}-${error.category}-${error.context.route || 'unknown'}`
  }
}

/**
 * Custom error reporter for custom implementations
 */
export class CustomReporter implements ErrorReporter {
  private config: ErrorReportingConfig
  private reportHandler: (report: ErrorReport) => Promise<string | null>
  private globalTags: Record<string, string> = {}
  private globalExtra: Record<string, any> = {}
  private globalUser?: Record<string, any>
  private globalContexts: Record<string, Record<string, any>> = {}

  constructor(
    config: ErrorReportingConfig,
    reportHandler: (report: ErrorReport) => Promise<string | null>,
  ) {
    this.config = config
    this.reportHandler = reportHandler
  }

  private shouldIgnoreError(error: RouterException, mergedContext: ErrorContext): boolean {
    const filters = this.config.filters
    if (!filters)
      return false

    if (filters.ignoreCodes?.includes(error.code)) {
      return true
    }

    if (filters.ignoreErrors?.some((pattern) => {
      return typeof pattern === 'string' ? error.message.includes(pattern) : pattern.test(error.message)
    })) {
      return true
    }

    const url = mergedContext.url || mergedContext.route
    if (url && filters.ignoreUrls?.some(p => (typeof p === 'string' ? url.includes(p) : p.test(url)))) {
      return true
    }
    if (url && filters.allowUrls && filters.allowUrls.length > 0) {
      const allowed = filters.allowUrls.some(p => (typeof p === 'string' ? url.includes(p) : p.test(url)))
      if (!allowed)
        return true
    }

    return false
  }

  async report(error: RouterException, context?: ErrorContext): Promise<string | null> {
    if (!this.config.enabled) {
      return null
    }

    const sampleRate = this.config.sampleRate ?? 1.0
    if (sampleRate <= 0 || (sampleRate < 1 && Math.random() >= sampleRate)) {
      return null
    }

    try {
      const mergedContext = { ...error.context, ...context }

      if (this.shouldIgnoreError(error, mergedContext)) {
        return null
      }

      if (this.config.beforeSend) {
        const filteredError = this.config.beforeSend(error, mergedContext)
        if (!filteredError) {
          return null
        }
      }

      // Merge per-request scoped metadata (from ErrorReportingManager.runWithScope)
      const meta = mergedContext.metadata as Record<string, any> | undefined
      const mergedTags: Record<string, string> = {
        ...this.config.tags,
        ...this.globalTags,
        ...(meta?.tags && typeof meta.tags === 'object' ? meta.tags : {}),
      }
      const mergedExtra: Record<string, any> = {
        ...this.config.extra,
        ...this.globalExtra,
        ...(Object.keys(this.globalContexts).length > 0 ? { contexts: { ...this.globalContexts } } : {}),
        ...(meta?.extras && typeof meta.extras === 'object' ? meta.extras : {}),
        ...(meta?.contexts && typeof meta.contexts === 'object' ? { contexts: { ...this.globalContexts, ...meta.contexts } } : {}),
      }
      const mergedUser = (meta?.user && typeof meta.user === 'object')
        ? meta.user
        : (this.globalUser ?? this.config.user)

      const report: ErrorReport = {
        error,
        context: mergedContext,
        level: this.mapSeverityToLevel(error.severity),
        tags: Object.keys(mergedTags).length > 0 ? mergedTags : undefined,
        extra: Object.keys(mergedExtra).length > 0 ? mergedExtra : undefined,
        user: mergedUser,
      }

      return await this.reportHandler(report)
    }
    catch (reportingError) {
      console.error('Failed to report error with custom handler:', reportingError)
      return null
    }
  }

  addBreadcrumb(): void {
    // Handled via ErrorReportingManager breadcrumbs / context.metadata.breadcrumbs
  }

  setUser(user: Record<string, any>): void {
    this.globalUser = { ...user }
  }

  setTag(key: string, value: string): void {
    this.globalTags[key] = value
  }

  setExtra(key: string, value: any): void {
    this.globalExtra[key] = value
  }

  setContext(key: string, context: Record<string, any>): void {
    this.globalContexts[key] = context
  }

  async close(): Promise<boolean> {
    return true
  }

  private mapSeverityToLevel(severity: string): 'debug' | 'info' | 'warning' | 'error' | 'fatal' {
    switch (severity) {
      case 'low': return 'info'
      case 'medium': return 'warning'
      case 'high': return 'error'
      case 'critical': return 'fatal'
      default: return 'error'
    }
  }
}

interface RequestReportingScope {
  breadcrumbs: Array<{ message: string, timestamp: Date, data?: any }>
  user?: Record<string, any>
  tags: Record<string, string>
  extras: Record<string, any>
  contexts: Record<string, Record<string, any>>
}

/**
 * Error reporting manager (uses AsyncLocalStorage when run inside `runWithScope()` so
 * concurrent requests never cross-contaminate user identity, tags, or breadcrumbs).
 */
export class ErrorReportingManager {
  private reporters: ErrorReporter[] = []
  private breadcrumbs: Array<{ message: string, timestamp: Date, data?: any }> = []
  private maxBreadcrumbs = 50
  private scopeStorage = new AsyncLocalStorage<RequestReportingScope>()

  constructor(configs: ErrorReportingConfig[]) {
    this.initializeReporters(configs)
  }

  /**
   * Execute `fn` inside an isolated per-request error-reporting scope
   */
  runWithScope<T>(fn: () => T): T {
    return this.scopeStorage.run({
      breadcrumbs: [],
      tags: {},
      extras: {},
      contexts: {},
    }, fn)
  }

  private initializeReporters(configs: ErrorReportingConfig[]): void {
    for (const config of configs) {
      if (!config.enabled)
        continue

      switch (config.service) {
        case 'sentry':
          this.reporters.push(new SentryReporter(config))
          break
        case 'bugsnag':
          this.reporters.push(new BugsnagReporter(config))
          break
        case 'custom':
          // Custom reporter would be added separately
          break
      }
    }
  }

  addReporter(reporter: ErrorReporter): void {
    this.reporters.push(reporter)
  }

  async report(error: RouterException, context?: ErrorContext): Promise<string[]> {
    const reportIds: string[] = []
    const scope = this.scopeStorage.getStore()

    // Add breadcrumb for this error
    this.addBreadcrumb(`Error occurred: ${error.message}`, 'error', {
      code: error.code,
      severity: error.severity,
    })

    const mergedContext: ErrorContext | undefined = scope
      ? {
          ...context,
          metadata: {
            ...context?.metadata,
            ...(scope.user ? { user: scope.user } : {}),
            ...(Object.keys(scope.tags).length > 0 ? { tags: scope.tags } : {}),
            ...(Object.keys(scope.extras).length > 0 ? { extras: scope.extras } : {}),
            ...(Object.keys(scope.contexts).length > 0 ? { contexts: scope.contexts } : {}),
            breadcrumbs: [...scope.breadcrumbs],
          },
        }
      : context

    // Report to all configured reporters
    const promises = this.reporters.map(async (reporter) => {
      try {
        const reportId = await reporter.report(error, mergedContext)
        if (reportId) {
          reportIds.push(reportId)
        }
      }
      catch (reportingError) {
        console.error('Reporter failed:', reportingError)
      }
    })

    await Promise.allSettled(promises)
    return reportIds
  }

  addBreadcrumb(message: string, category = 'default', data?: any): void {
    const entry = {
      message,
      timestamp: new Date(),
      data: { category, ...data },
    }
    const scope = this.scopeStorage.getStore()
    if (scope) {
      scope.breadcrumbs.push(entry)
      if (scope.breadcrumbs.length > this.maxBreadcrumbs) {
        scope.breadcrumbs = scope.breadcrumbs.slice(-this.maxBreadcrumbs)
      }
      return
    }

    // Add to internal breadcrumbs when outside a request scope
    this.breadcrumbs.push(entry)
    if (this.breadcrumbs.length > this.maxBreadcrumbs) {
      this.breadcrumbs = this.breadcrumbs.slice(-this.maxBreadcrumbs)
    }

    // Add to all reporters
    this.reporters.forEach((reporter) => {
      reporter.addBreadcrumb(message, category, 'info', data)
    })
  }

  setUser(user: Record<string, any>): void {
    const scope = this.scopeStorage.getStore()
    if (scope) {
      scope.user = user
      return
    }
    this.reporters.forEach(reporter => reporter.setUser(user))
  }

  setTag(key: string, value: string): void {
    const scope = this.scopeStorage.getStore()
    if (scope) {
      scope.tags[key] = value
      return
    }
    this.reporters.forEach(reporter => reporter.setTag(key, value))
  }

  setExtra(key: string, value: any): void {
    const scope = this.scopeStorage.getStore()
    if (scope) {
      scope.extras[key] = value
      return
    }
    this.reporters.forEach(reporter => reporter.setExtra(key, value))
  }

  setContext(key: string, context: Record<string, any>): void {
    const scope = this.scopeStorage.getStore()
    if (scope) {
      scope.contexts[key] = context
      return
    }
    this.reporters.forEach(reporter => reporter.setContext(key, context))
  }

  async close(timeout = 5000): Promise<boolean> {
    const promises = this.reporters.map(reporter => reporter.close(timeout))
    const results = await Promise.allSettled(promises)
    return results.every(result => result.status === 'fulfilled' && result.value)
  }

  getBreadcrumbs(): Array<{ message: string, timestamp: Date, data?: any }> {
    const scope = this.scopeStorage.getStore()
    return scope ? [...scope.breadcrumbs] : [...this.breadcrumbs]
  }
}

/**
 * Factory function to create error reporting manager
 */
export function createErrorReporting(configs: ErrorReportingConfig[]): ErrorReportingManager {
  return new ErrorReportingManager(configs)
}

/**
 * Default configuration presets
 */
export const ErrorReportingPresets = {
  sentry: (dsn: string, environment = 'production'): ErrorReportingConfig => ({
    enabled: true,
    service: 'sentry',
    dsn,
    environment,
    sampleRate: 1.0,
    breadcrumbs: {
      enabled: true,
      maxBreadcrumbs: 100,
    },
    performance: {
      enabled: true,
      tracesSampleRate: 0.1,
    },
    filters: {
      ignoreErrors: [
        'Non-Error promise rejection captured',
        'ResizeObserver loop limit exceeded',
      ],
      ignoreCodes: ['VALIDATION_ERROR'],
    },
  }),

  bugsnag: (apiKey: string, environment = 'production'): ErrorReportingConfig => ({
    enabled: true,
    service: 'bugsnag',
    apiKey,
    environment,
    breadcrumbs: {
      enabled: true,
      maxBreadcrumbs: 25,
    },
    filters: {
      ignoreCodes: ['VALIDATION_ERROR'],
    },
  }),

  development: (): ErrorReportingConfig => ({
    enabled: false,
    service: 'custom',
    environment: 'development',
  }),
}
