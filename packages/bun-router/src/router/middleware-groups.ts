import type { MiddlewareHandler, MiddlewareReference } from '../types'

/**
 * Middleware Group Registry
 *
 * Allows defining named groups of middleware that can be applied to routes.
 * Similar to Laravel's middleware groups (web, api).
 *
 * @example
 * // Define groups
 * groups.define('web', ['session', 'csrf', 'cors'])
 * groups.define('api', ['throttle:60,1', 'cors'])
 *
 * // Use on routes
 * router.group({ middleware: 'web' }, () => { ... })
 */
export class MiddlewareGroupRegistry {
  private groups = new Map<string, (MiddlewareReference | MiddlewareHandler)[]>()
  private globalMiddleware: (MiddlewareReference | MiddlewareHandler)[] = []
  private middlewarePriority: Map<string, number> = new Map()

  /**
   * Define a middleware group
   */
  define(name: string, middleware: (MiddlewareReference | MiddlewareHandler)[]): this {
    this.groups.set(name, [...middleware])
    return this
  }

  /**
   * Extend an existing group with additional middleware
   */
  extend(name: string, middleware: (MiddlewareReference | MiddlewareHandler)[]): this {
    const existing = this.groups.get(name) || []
    this.groups.set(name, [...existing, ...middleware])
    return this
  }

  /**
   * Prepend middleware to an existing group
   */
  prepend(name: string, middleware: (MiddlewareReference | MiddlewareHandler)[]): this {
    const existing = this.groups.get(name) || []
    this.groups.set(name, [...middleware, ...existing])
    return this
  }

  /**
   * Get middleware for a group (defensive copy)
   */
  get(name: string): (MiddlewareReference | MiddlewareHandler)[] {
    const group = this.groups.get(name)
    return group ? [...group] : []
  }

  /**
   * Check if a group exists
   */
  has(name: string): boolean {
    return this.groups.has(name)
  }

  /**
   * Remove a group
   */
  remove(name: string): this {
    this.groups.delete(name)
    return this
  }

  /**
   * Resolve a middleware reference, expanding group names into their middleware.
   *
   * A group name is a middleware reference as far as a caller is concerned -
   * you write `.middleware('web')` and get the group - so an application that
   * declares its aliases in `RouterTypeRegistry` lists its group names there
   * too.
   */
  resolve(
    middleware: MiddlewareReference | MiddlewareHandler,
    visited: Set<string> = new Set(),
  ): (MiddlewareReference | MiddlewareHandler)[] {
    if (typeof middleware === 'function') {
      return [middleware]
    }

    // Recursively expand nested groups with cycle detection
    if (typeof middleware === 'string' && this.groups.has(middleware)) {
      if (visited.has(middleware)) {
        throw new Error(`Circular middleware group reference detected: "${middleware}"`)
      }
      const nextVisited = new Set(visited)
      nextVisited.add(middleware)
      const expanded: (MiddlewareReference | MiddlewareHandler)[] = []
      for (const item of this.groups.get(middleware)!) {
        expanded.push(...this.resolve(item, nextVisited))
      }
      return expanded
    }

    // It's an individual middleware reference
    return [middleware]
  }

  /**
   * Resolve multiple middleware references, expanding groups recursively
   */
  resolveAll(middleware: (MiddlewareReference | MiddlewareHandler)[]): (MiddlewareReference | MiddlewareHandler)[] {
    const resolved: (MiddlewareReference | MiddlewareHandler)[] = []

    for (const mw of middleware) {
      resolved.push(...this.resolve(mw))
    }

    return resolved
  }

  // ─── Global Middleware Stack ────────────────────────────────────

  /**
   * Add middleware to the global stack (runs on every request)
   */
  pushGlobal(...middleware: (MiddlewareReference | MiddlewareHandler)[]): this {
    this.globalMiddleware.push(...middleware)
    return this
  }

  /**
   * Prepend middleware to the global stack
   */
  prependGlobal(...middleware: (MiddlewareReference | MiddlewareHandler)[]): this {
    this.globalMiddleware.unshift(...middleware)
    return this
  }

  /**
   * Remove middleware from the global stack
   */
  removeGlobal(middleware: string | MiddlewareHandler): this {
    this.globalMiddleware = this.globalMiddleware.filter((mw) => {
      if (typeof middleware === 'function') {
        return mw !== middleware
      }
      if (typeof mw === 'string') {
        const baseName = mw.includes(':') ? mw.slice(0, mw.indexOf(':')) : mw
        return mw !== middleware && baseName !== middleware
      }
      return mw.name !== middleware
    })
    return this
  }

  /**
   * Get the global middleware stack
   */
  getGlobal(): (MiddlewareReference | MiddlewareHandler)[] {
    return [...this.globalMiddleware]
  }

  // ─── Middleware Priority ───────────────────────────────────────

  /**
   * Set execution priority for a middleware (lower = runs first)
   */
  setPriority(name: string, priority: number): this {
    this.middlewarePriority.set(name, priority)
    return this
  }

  /**
   * Sort middleware by priority
   */
  sortByPriority(middleware: (MiddlewareReference | MiddlewareHandler)[]): (MiddlewareReference | MiddlewareHandler)[] {
    const getName = (mw: MiddlewareReference | MiddlewareHandler): string => {
      if (typeof mw === 'string') {
        const colon = mw.indexOf(':')
        return colon === -1 ? mw : mw.slice(0, colon)
      }
      return mw.name || ''
    }
    return [...middleware].sort((a, b) => {
      const priorityA = this.middlewarePriority.get(getName(a)) ?? 100
      const priorityB = this.middlewarePriority.get(getName(b)) ?? 100
      return priorityA - priorityB
    })
  }

  // ─── Route-Level Exclusions ────────────────────────────────────

  /**
   * Filter middleware by applying except/only rules (both may be combined).
   *
   * @param middleware - Full middleware list
   * @param options - except or only filter
   */
  filter(
    middleware: (MiddlewareReference | MiddlewareHandler)[],
    options: { except?: string[], only?: string[] },
  ): (MiddlewareReference | MiddlewareHandler)[] {
    const getName = (mw: MiddlewareReference | MiddlewareHandler): string => {
      if (typeof mw === 'string') {
        const colon = mw.indexOf(':')
        return colon === -1 ? mw : mw.slice(0, colon)
      }
      return mw.name || ''
    }

    let result = middleware
    if (options.only && options.only.length > 0) {
      const onlySet = new Set(options.only)
      result = result.filter((mw) => {
        const name = getName(mw)
        return name !== '' && onlySet.has(name)
      })
    }

    if (options.except && options.except.length > 0) {
      const exceptSet = new Set(options.except)
      result = result.filter((mw) => {
        const name = getName(mw)
        return name === '' || !exceptSet.has(name)
      })
    }

    return result
  }

  /**
   * Clear all groups and global middleware
   */
  flush(): void {
    this.groups.clear()
    this.globalMiddleware = []
    this.middlewarePriority.clear()
  }
}

/**
 * Default middleware group registry instance
 */
export const middlewareGroups: MiddlewareGroupRegistry = new MiddlewareGroupRegistry()

// Pre-define common groups
middlewareGroups.define('web', ['session', 'csrf', 'cors'])
middlewareGroups.define('api', ['throttle:60,1', 'cors'])

// Set default priorities (lower = runs first)
middlewareGroups.setPriority('session', 10)
middlewareGroups.setPriority('cors', 20)
middlewareGroups.setPriority('csrf', 30)
middlewareGroups.setPriority('auth', 40)
middlewareGroups.setPriority('throttle', 50)
middlewareGroups.setPriority('role', 60)
middlewareGroups.setPriority('permission', 60)
middlewareGroups.setPriority('can', 70)
middlewareGroups.setPriority('abilities', 70)
middlewareGroups.setPriority('verified', 80)
