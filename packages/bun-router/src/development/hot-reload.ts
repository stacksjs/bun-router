/**
 * Hot Reload Development
 *
 * Hot reload for development using Bun's --hot mode with state preservation
 */

import { watch } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export interface HotReloadConfig {
  enabled?: boolean
  watchPaths?: string[]
  ignorePaths?: string[]
  extensions?: string[]
  debounceMs?: number
  preserveState?: boolean
  onReload?: (changedFiles: string[]) => void
  onError?: (error: Error) => void
  verbose?: boolean
}

export interface HotReloadState {
  reloadCount: number
  lastReload: number
  changedFiles: string[]
  preservedState: Record<string, any>
  watchers: Map<string, any>
}

declare global {
  // eslint-disable-next-line vars-on-top
  var __HOT_RELOAD_STATE__: HotReloadState | undefined
  // eslint-disable-next-line vars-on-top
  var __HOT_RELOAD_PRESERVE__: Record<string, any>
}

/**
 * Hot reload manager for development
 */
export class HotReloadManager {
  private config: Required<HotReloadConfig>
  private state: HotReloadState = {
    reloadCount: 0,
    lastReload: Date.now(),
    changedFiles: [],
    preservedState: {},
    watchers: new Map(),
  }

  private watchers = new Map<string, any>()
  private debounceTimer?: ReturnType<typeof setTimeout>
  private isReloading = false
  private pendingReload = false
  private stopped = false

  constructor(config: HotReloadConfig = {}) {
    this.config = {
      enabled: config.enabled ?? true,
      watchPaths: config.watchPaths ?? ['.'],
      ignorePaths: config.ignorePaths ?? ['node_modules', '.git', 'dist', 'build'],
      extensions: config.extensions ?? ['.ts', '.js', '.json', '.env'],
      debounceMs: config.debounceMs ?? 100,
      preserveState: config.preserveState ?? true,
      onReload: config.onReload ?? (() => {}),
      onError: config.onError ?? (error => console.error('Hot reload error:', error)),
      verbose: config.verbose ?? false,
      ...config,
    }

    this.initializeState()
    this.setupWatchers()
  }

  /**
   * Initialize or restore hot reload state
   */
  private initializeState(): void {
    if (globalThis.__HOT_RELOAD_STATE__) {
      // Restore existing state
      this.state = globalThis.__HOT_RELOAD_STATE__

      // Ensure numeric values are valid
      if (typeof this.state.reloadCount !== 'number' || Number.isNaN(this.state.reloadCount)) {
        this.state.reloadCount = 0
      }
      if (typeof this.state.lastReload !== 'number' || Number.isNaN(this.state.lastReload)) {
        this.state.lastReload = Date.now()
      }

      this.state.reloadCount++
      this.state.lastReload = Date.now()

      // Ensure all required properties exist
      if (!this.state.changedFiles) {
        this.state.changedFiles = []
      }
      if (!this.state.watchers) {
        this.state.watchers = new Map()
      }
      if (!this.state.preservedState) {
        this.state.preservedState = {}
      }

      if (this.config.verbose) {
        console.log(`🔥 Hot reload #${this.state.reloadCount}`)
        if (this.state.changedFiles.length > 0) {
          console.log('📝 Changed files:', this.state.changedFiles)
        }
      }
    }
    else {
      // Initialize new state
      this.state = {
        reloadCount: 0,
        lastReload: Date.now(),
        changedFiles: [],
        preservedState: globalThis.__HOT_RELOAD_PRESERVE__ || {},
        watchers: new Map(),
      }

      globalThis.__HOT_RELOAD_STATE__ = this.state
      globalThis.__HOT_RELOAD_PRESERVE__ = this.state.preservedState

      if (this.config.verbose) {
        console.log('🔥 Hot reload initialized')
      }
    }
  }

  /**
   * Setup file watchers
   */
  private setupWatchers(): void {
    if (!this.config.enabled)
      return

    // Ensure state is initialized
    if (!this.state) {
      this.initializeState()
    }

    // Clear this instance's own watchers (never clobber other instances)
    this.watchers.forEach((watcher) => {
      try {
        watcher.close()
      }
      catch {
        // Ignore errors when closing watchers
      }
    })
    this.watchers.clear()

    // Close any stale global watchers left behind from a previous reload
    if (this.state.watchers && this.state.watchers.size > 0) {
      this.state.watchers.forEach((watcher) => {
        try {
          watcher.close()
        }
        catch {
          // Ignore errors when closing stale watchers
        }
      })
      this.state.watchers.clear()
    }

    // Setup new watchers
    for (const watchPath of this.config.watchPaths) {
      try {
        const resolvedPath = resolve(watchPath)
        const watcher = watch(resolvedPath, { recursive: true }, (eventType, filename) => {
          if (filename) {
            this.handleFileChange(eventType, join(resolvedPath, filename))
          }
        })

        // Prevent uncaught 'error' events on fs.FSWatcher from crashing the process
        if (typeof watcher.on === 'function') {
          watcher.on('error', (err: unknown) => {
            this.config.onError(err instanceof Error ? err : new Error(String(err)))
          })
        }

        this.watchers.set(watchPath, watcher)
        this.state.watchers.set(watchPath, watcher)

        if (this.config.verbose) {
          console.log(`👀 Watching: ${resolvedPath}`)
        }
      }
      catch (err) {
        this.config.onError(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }

  /**
   * Handle file change event
   */
  private handleFileChange(eventType: string, filePath: string): void {
    if (this.stopped)
      return

    // Check if file should be ignored
    if (this.shouldIgnoreFile(filePath))
      return

    // Check if file extension is watched
    if (!this.shouldWatchFile(filePath))
      return

    if (this.config.verbose) {
      console.log(`📁 File ${eventType}: ${filePath}`)
    }

    // Add to changed files (even if currently reloading, so changes are queued instead of dropped)
    if (!this.state.changedFiles.includes(filePath)) {
      this.state.changedFiles.push(filePath)
    }

    if (this.isReloading) {
      this.pendingReload = true
      return
    }

    // Debounce reload
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      this.triggerReload()
    }, this.config.debounceMs)
  }

  /**
   * Check if file should be ignored (matches exact path segments, not substrings like 'route-builder.ts')
   */
  private shouldIgnoreFile(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/')
    const segments = normalized.split('/').filter(Boolean)
    return this.config.ignorePaths.some((ignorePath) => {
      const cleanIgnore = ignorePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      if (cleanIgnore.includes('/')) {
        return normalized.includes(`/${cleanIgnore}/`) || normalized.endsWith(`/${cleanIgnore}`)
      }
      return segments.includes(cleanIgnore)
    })
  }

  /**
   * Check if file should be watched
   */
  private shouldWatchFile(filePath: string): boolean {
    if (this.config.extensions.length === 0)
      return true

    return this.config.extensions.some(ext =>
      filePath.endsWith(ext),
    )
  }

  /**
   * Trigger hot reload
   */
  private triggerReload(): void {
    if (this.isReloading || this.stopped)
      return

    this.isReloading = true
    const filesToReload = [...this.state.changedFiles]
    this.state.changedFiles = []

    const finish = (): void => {
      this.isReloading = false
      if (!this.stopped && (this.pendingReload || this.state.changedFiles.length > 0)) {
        this.pendingReload = false
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer)
        }
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = undefined
          this.triggerReload()
        }, this.config.debounceMs)
      }
    }

    try {
      const result: unknown = this.config.onReload(filesToReload)

      // Update state
      this.state.lastReload = Date.now()

      if (this.config.verbose) {
        console.log(`🔄 Hot reload triggered for ${filesToReload.length} files`)
      }

      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        Promise.resolve(result).then(
          () => finish(),
          (error) => {
            this.config.onError(error instanceof Error ? error : new Error(String(error)))
            finish()
          },
        )
        return
      }
    }
    catch (error) {
      this.config.onError(error instanceof Error ? error : new Error(String(error)))
    }

    finish()
  }

  /**
   * Preserve state across reloads
   */
  preserveState<T>(key: string, value: T): void {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      return
    if (this.config.preserveState) {
      this.state.preservedState[key] = value
      globalThis.__HOT_RELOAD_PRESERVE__[key] = value
    }
  }

  /**
   * Restore preserved state
   */
  restoreState<T>(key: string, defaultValue?: T): T | undefined {
    if (this.config.preserveState && Object.hasOwn(this.state.preservedState, key)) {
      return this.state.preservedState[key] as T
    }
    return defaultValue
  }

  /**
   * Clear preserved state
   */
  clearState(key?: string): void {
    if (key) {
      if (Object.hasOwn(this.state.preservedState, key)) {
        delete this.state.preservedState[key]
      }
      if (globalThis.__HOT_RELOAD_PRESERVE__ && Object.hasOwn(globalThis.__HOT_RELOAD_PRESERVE__, key)) {
        delete globalThis.__HOT_RELOAD_PRESERVE__[key]
      }
    }
    else {
      this.state.preservedState = {}
      globalThis.__HOT_RELOAD_PRESERVE__ = {}
    }
  }

  /**
   * Get hot reload statistics
   */
  getStats(): {
    reloadCount: number
    lastReload: number
    uptime: number
    watchedPaths: string[]
    preservedKeys: string[]
  } {
    return {
      reloadCount: this.state.reloadCount,
      lastReload: this.state.lastReload,
      uptime: Date.now() - this.state.lastReload,
      watchedPaths: Array.from(this.watchers.keys()),
      preservedKeys: Object.keys(this.state.preservedState),
    }
  }

  /**
   * Stop hot reload
   */
  stop(): void {
    this.stopped = true
    this.pendingReload = false

    // Clear debounce timer
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }

    // Close this instance's watchers
    this.watchers.forEach((watcher, key) => {
      try {
        watcher.close()
      }
      catch {
        // Ignore errors when closing watchers
      }
      if (this.state.watchers.get(key) === watcher) {
        this.state.watchers.delete(key)
      }
    })
    this.watchers.clear()

    // Clear cached hot modules so stopped runs release references
    hotModuleCache.clear()

    if (this.config.verbose) {
      console.log('🛑 Hot reload stopped')
    }
  }
}

/**
 * Hot reload middleware for preserving server state
 */
export function createHotReloadMiddleware(hotReload: HotReloadManager) {
  return async (request: Request, next: () => Promise<Response>): Promise<Response> => {
    // Add hot reload info to response headers in development
    const response = await next()

    if (hotReload.getStats().reloadCount > 0) {
      const newHeaders = new Headers(response.headers)
      newHeaders.set('X-Hot-Reload-Count', hotReload.getStats().reloadCount.toString())
      newHeaders.set('X-Hot-Reload-Last', new Date(hotReload.getStats().lastReload).toISOString())

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      })
    }

    return response
  }
}

/**
 * Hot reload utilities
 */
export const HotReloadUtils = {
  /**
   * Check if running in hot reload mode
   */
  isHotReloadEnabled: (): boolean => {
    return !!(globalThis.__HOT_RELOAD_STATE__
      && typeof globalThis.__HOT_RELOAD_STATE__.reloadCount === 'number'
      && !Number.isNaN(globalThis.__HOT_RELOAD_STATE__.reloadCount))
  },

  /**
   * Get current reload count
   */
  getReloadCount: (): number => {
    return globalThis.__HOT_RELOAD_STATE__?.reloadCount || 0
  },

  /**
   * Create hot-reloadable module cache
   */
  createModuleCache: <T>() => {
    const cache = new Map<string, T>()

    return {
      get: (key: string): T | undefined => cache.get(key),
      set: (key: string, value: T): void => {
        cache.set(key, value)
      },
      clear: (): void => cache.clear(),
      delete: (key: string): boolean => cache.delete(key),
      has: (key: string): boolean => cache.has(key),
      size: (): number => cache.size,
    }
  },

  /**
   * Create hot-reloadable configuration
   */
  createHotConfig: <T>(initialConfig: T, configPath?: string): {
    get: () => T
    reload: () => Promise<T>
    onChange: (callback: (config: T) => void) => void
  } => {
    let currentConfig = initialConfig
    const changeCallbacks: Array<(config: T) => void> = []

    const reloadConfig = async (): Promise<T> => {
      if (configPath) {
        try {
          const resolved = resolve(configPath)
          if (resolved.endsWith('.json')) {
            const parsed = await Bun.file(resolved).json()
            if (parsed && typeof parsed === 'object') {
              currentConfig = { ...currentConfig, ...parsed }
            }
          }
          else {
            const mod = await import(`${resolved}?t=${Date.now()}`)
            const loaded = mod.default ?? mod
            if (loaded && typeof loaded === 'object') {
              currentConfig = { ...currentConfig, ...loaded }
            }
          }
        }
        catch (err) {
          console.error('Failed to reload config:', err)
        }
      }

      // Always notify change callbacks on reload
      changeCallbacks.forEach(callback => callback(currentConfig))
      return currentConfig
    }

    return {
      get: () => currentConfig,
      reload: reloadConfig,
      onChange: (callback: (config: T) => void) => {
        changeCallbacks.push(callback)
      },
    }
  },
}

/**
 * mtime-keyed cache for hot-loaded handlers & middleware so unchanged files
 * reuse the already-imported module instead of leaking a new ESM record per request.
 */
interface HotModuleEntry {
  mtimeMs: number
  exported: unknown
}

const hotModuleCache = new Map<string, HotModuleEntry>()

async function loadHotModule(filePath: string): Promise<unknown> {
  const resolved = resolve(filePath)
  const fileStat = await stat(resolved)
  const cached = hotModuleCache.get(resolved)
  if (cached && cached.mtimeMs === fileStat.mtimeMs) {
    return cached.exported
  }

  const specifier = `${resolved}?t=${fileStat.mtimeMs}`
  const loadedModule = await import(specifier)
  const exported = loadedModule.default || loadedModule
  hotModuleCache.set(resolved, { mtimeMs: fileStat.mtimeMs, exported })
  return exported
}

/**
 * Clear the hot handler/middleware mtime module cache.
 */
export function clearHotModuleCache(): void {
  hotModuleCache.clear()
}

/**
 * Hot reload helpers for common patterns
 */
export const HotReloadHelpers = {
  /**
   * Create hot-reloadable route handlers (mtime-cached ESM import — only re-imports when file changes)
   */
  createHotHandler: (handlerPath: string) => {
    return async (request: Request): Promise<Response> => {
      try {
        const handler = await loadHotModule(handlerPath)

        if (typeof handler === 'function') {
          return await handler(request)
        }
        else {
          return new Response('Handler not available', { status: 501 })
        }
      }
      catch (error) {
        console.error('Hot handler error:', error)
        return new Response('Handler Error', { status: 500 })
      }
    }
  },

  /**
   * Create hot-reloadable middleware (fail-closed, mtime-cached ESM import)
   */
  createHotMiddleware: (middlewarePath: string) => {
    return async (request: Request, next: () => Promise<Response>): Promise<Response> => {
      try {
        const middleware = await loadHotModule(middlewarePath)

        if (typeof middleware === 'function') {
          return await middleware(request, next)
        }
        return new Response('Invalid hot middleware export', { status: 500 })
      }
      catch (error) {
        console.error('Hot middleware error:', error)
        return new Response('Middleware Error', { status: 500 })
      }
    }
  },

  /**
   * Create development server with hot reload
   */
  createDevelopmentServer: (config: {
    port?: number
    hostname?: string
    hotReload?: HotReloadConfig
    onReload?: () => void
  } = {}) => {
    const hotReload = new HotReloadManager({
      ...config.hotReload,
      onReload: (changedFiles) => {
        console.log(`🔥 Hot reload: ${changedFiles.length} files changed`)
        config.onReload?.()
        config.hotReload?.onReload?.(changedFiles)
      },
    })

    // Preserve server instance across reloads
    const serverKey = 'development_server'
    let server = hotReload.restoreState<any>(serverKey)

    if (!server) {
      const port = config.port ?? 3000
      server = Bun.serve({
        port, // 0 binds an ephemeral random port in Bun
        hostname: config.hostname || 'localhost',

        fetch: async (request) => {
          // Add hot reload middleware
          const hotReloadMiddleware = createHotReloadMiddleware(hotReload)

          return await hotReloadMiddleware(request, async () => {
            return new Response('Hot Reload Development Server', {
              headers: { 'Content-Type': 'text/plain' },
            })
          })
        },
      })

      hotReload.preserveState(serverKey, server)
      console.log(`🚀 Development server started on http://${config.hostname || 'localhost'}:${server.port}`)
    }
    else {
      console.log(`🔄 Development server reloaded`)
    }

    return {
      server: server as ReturnType<typeof Bun.serve>,
      hotReload: hotReload as HotReloadManager,
      stop: (): void => {
        hotReload.clearState(serverKey)
        hotReload.stop()
        server.stop()
      },
    }
  },
}

/**
 * Hot reload decorators for classes and methods
 */
export const HotReloadDecorators = {
  /**
   * Class decorator for hot-reloadable classes (deterministic key per class)
   */
  hotReloadable: <T extends new (...args: any[]) => any>(constructor: T): T => {
    const className = constructor.name

    return class extends constructor {
      constructor(...args: any[]) {
        super(...args)

        // Preserve instance state if hot reloading using deterministic key
        if (HotReloadUtils.isHotReloadEnabled()) {
          const stateKey = `class_${className}`
          const preserved = globalThis.__HOT_RELOAD_PRESERVE__?.[stateKey]

          if (preserved) {
            Object.assign(this, preserved)
          }

          queueMicrotask(() => {
            if (globalThis.__HOT_RELOAD_PRESERVE__) {
              globalThis.__HOT_RELOAD_PRESERVE__[stateKey] = { ...this }
            }
          })
        }
      }
    } as T
  },

  /**
   * Method decorator for hot-reloadable methods
   */
  hotMethod: (target: any, propertyKey: string, descriptor: PropertyDescriptor): void => {
    const originalMethod = descriptor.value

    descriptor.value = function (...args: any[]) {
      try {
        return originalMethod.apply(this, args)
      }
      catch (err) {
        console.error(`Hot method error in ${propertyKey}:`, err)
        throw err
      }
    }
  },
}

/**
 * Global hot reload instance
 */
let globalHotReload: HotReloadManager | null = null

/**
 * Initialize global hot reload
 */
export function initializeHotReload(config?: HotReloadConfig): HotReloadManager {
  if (!globalHotReload) {
    globalHotReload = new HotReloadManager(config)
  }
  return globalHotReload
}

/**
 * Get global hot reload instance
 */
export function getHotReload(): HotReloadManager | null {
  return globalHotReload
}

/**
 * Hot reload factory functions
 */
export const HotReloadFactory = {
  /**
   * Create development hot reload
   */
  createDevelopment: (): HotReloadManager => {
    return new HotReloadManager({
      enabled: true,
      watchPaths: ['.'],
      ignorePaths: ['node_modules', '.git', 'dist', 'build', '.next', '.nuxt'],
      extensions: ['.ts', '.js', '.tsx', '.jsx', '.json', '.env'],
      debounceMs: 100,
      preserveState: true,
      verbose: true,
    })
  },

  /**
   * Create production hot reload (disabled)
   */
  createProduction: (): HotReloadManager => {
    return new HotReloadManager({
      enabled: false,
      preserveState: false,
      verbose: false,
    })
  },

  /**
   * Create testing hot reload
   */
  createTesting: (): HotReloadManager => {
    return new HotReloadManager({
      enabled: false,
      preserveState: true,
      verbose: false,
    })
  },
}
