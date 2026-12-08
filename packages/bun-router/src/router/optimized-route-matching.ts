import type { HTTPMethod, MatchResult, Route } from '../types'
import type { Router } from './router'
import { decodeParam } from '../utils/decode-param'
import { RouteCompiler } from './route-compiler'

function decodeParamsRecord(raw: Record<string, string> | undefined): Record<string, string> {
  if (!raw)
    return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) {
      out[k] = typeof v === 'string' && v.includes('%') ? decodeParam(v) : v
    }
  }
  return out
}

function cloneMatchResult(result: MatchResult | undefined): MatchResult | undefined {
  if (!result)
    return undefined
  return { route: result.route, params: { ...result.params } }
}

/**
 * Optimized route matching extension for Router class
 * Replaces the original route matching with high-performance trie-based matching
 */
export function registerOptimizedRouteMatching(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Initialize the route compiler
     */
    initializeRouteCompiler: {
      value() {
        if (!this.routeCompiler) {
          this.routeCompiler = new RouteCompiler({
            enableCaching: true,
            enableMethodGrouping: true,
            enablePriorityOptimization: true,
            cacheSize: 1000,
            precompilePatterns: true,
          })
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Add route to the optimized compiler
     */
    addRouteToCompiler: {
      value(route: Route) {
        this.initializeRouteCompiler()
        this.routeCompiler.addRoute(route)
      },
      writable: true,
      configurable: true,
    },

    /**
     * Optimized route matching using O(1) static map fast path + RouteTrie
     */
    matchRoute: {
      value(path: string, method: HTTPMethod, domain?: string, pathIsNormalized = false): MatchResult | undefined {
        this.initializeRouteCompiler()

        // Flush any deferred `.where()` constraint updates in a single rebuild
        if (this._trieDirty) {
          this._trieDirty = false
          this.rebuildRouteCompiler()
        }

        // Try domain-scoped routes first (supports exact, wildcard *.example.com, and {param}.example.com)
        if (domain && this._hasDomainRoutes) {
          const domainMatch = this.fallbackMatchRoute(path, method, domain, pathIsNormalized, true)
          if (domainMatch) {
            return domainMatch
          }
        }

        // O(1) static route fast path — zero string concat, zero trie walk
        const normalizedPath = pathIsNormalized ? path : (path.includes('?') || path.includes('#') ? new URL(path, 'http://localhost').pathname : path)
        const staticMethodMap = this.staticRoutes.get(method)
        if (staticMethodMap) {
          const staticRoute = staticMethodMap.get(normalizedPath)
          if (staticRoute) {
            return { route: staticRoute, params: {} }
          }
        }

        // Dynamic/parameterized routes via compiled RouteTrie
        const match = this.routeCompiler.match(normalizedPath, method)
        if (match && (!domain || !match.route.domain || match.route.domain.toLowerCase() === domain.toLowerCase())) {
          return match
        }

        // Only fall back to linear scan if routes were pushed directly into `this.routes`
        // outside `addRoute()` (ignoring duplicate global routes already rejected by RouteCompiler)
        const expectedCompiled = this.routes.length - (this._duplicateGlobalRouteCount || 0)
        if (expectedCompiled > this.routeCompiler.routeCount) {
          const fallback = this.fallbackMatchRoute(normalizedPath, method, undefined, true, false)
          if (fallback) {
            return fallback
          }
        }

        // A HEAD request is served by the matching GET route when no
        // explicit HEAD route exists (RFC 9110 §9.3.2)
        if (method === 'HEAD') {
          return this.matchRoute(normalizedPath, 'GET', domain, true)
        }

        return undefined
      },
      writable: true,
      configurable: true,
    },

    /**
     * Fallback to original route matching logic
     */
    fallbackMatchRoute: {
      value(path: string, method: HTTPMethod, domain?: string, pathIsNormalized = false, domainOnly = false): MatchResult | undefined {
        let pathname = path
        if (!pathIsNormalized) {
          pathname = new URL(path, 'http://localhost').pathname
        }

        // Generate cache key
        const cacheKey = `${domain || ''}:${domainOnly ? 'd' : 'g'}:${method}:${pathname}`

        // Check legacy cache first — always hand each request its own params copy
        if (this.routeCache.has(cacheKey)) {
          return cloneMatchResult(this.routeCache.get(cacheKey))
        }

        // Bound the legacy cache
        if (this.routeCache.size >= 10_000) {
          this.routeCache.clear()
        }

        // Fast path for global static routes
        if (!domainOnly && this.staticRoutes.has(method)) {
          const staticRoute = this.staticRoutes.get(method)!.get(pathname)
          if (staticRoute && (!domain || !staticRoute.domain || staticRoute.domain === domain)) {
            const result = {
              route: staticRoute,
              params: {},
            }
            this.routeCache.set(cacheKey, result)
            return result
          }
        }

        // Lightweight URL-like object avoids allocating `new URL()` on every scan
        const urlLike = { pathname } as URL

        if (domain) {
          // Match registered domain patterns (exact, *.example.com, {tenant}.example.com)
          for (const [pattern, domainRoutes] of Object.entries(this.domains) as Array<[string, Route[]]>) {
            if (!this.matchDomain(pattern, domain)) {
              continue
            }
            const domainParams = this.extractDomainParams(pattern, domain)

            // Exact path match
            for (const route of domainRoutes) {
              if (route.method === method && route.path === pathname) {
                const result = { route, params: { ...domainParams } }
                this.routeCache.set(cacheKey, result)
                return result
              }
            }
            // Pattern match
            for (const route of domainRoutes) {
              if (route.method === method && route.pattern) {
                const match = route.pattern.exec(urlLike)
                if (match) {
                  const result = { route, params: { ...domainParams, ...decodeParamsRecord(match.pathname.groups) } }
                  this.routeCache.set(cacheKey, result)
                  return cloneMatchResult(result)
                }
              }
            }
          }

          if (domainOnly) {
            this.routeCache.set(cacheKey, undefined)
            return undefined
          }
        }

        // Global routes: exact match first
        for (const route of this.routes) {
          if (route.method === method && route.path === pathname) {
            const result = { route, params: {} }
            this.routeCache.set(cacheKey, result)
            return cloneMatchResult(result)
          }
        }

        // Global routes: pattern match
        for (const route of this.routes) {
          if (route.method === method && route.pattern) {
            const match = route.pattern.exec(urlLike)
            if (match) {
              const result = { route, params: decodeParamsRecord(match.pathname.groups) }
              this.routeCache.set(cacheKey, result)
              return cloneMatchResult(result)
            }
          }
        }

        // Cache the miss too
        this.routeCache.set(cacheKey, undefined)
        return undefined
      },
      writable: true,
      configurable: true,
    },

    /**
     * Get route matching statistics
     */
    getRouteStats: {
      value() {
        this.initializeRouteCompiler()
        if (this._trieDirty) {
          this._trieDirty = false
          this.rebuildRouteCompiler()
        }
        return this.routeCompiler.getStats()
      },
      writable: true,
      configurable: true,
    },

    /**
     * Get cache statistics
     */
    getCacheStats: {
      value() {
        this.initializeRouteCompiler()
        return this.routeCompiler.getCacheStats()
      },
      writable: true,
      configurable: true,
    },

    /**
     * Warm up the route cache with common paths
     */
    warmRouteCache: {
      value(commonPaths: Array<{ path: string, method: HTTPMethod }>) {
        this.initializeRouteCompiler()
        this.routeCompiler.warmCache(commonPaths)
      },
      writable: true,
      configurable: true,
    },

    /**
     * Get routes grouped by HTTP method for debugging
     */
    getRoutesByMethod: {
      value() {
        this.initializeRouteCompiler()
        if (this._trieDirty) {
          this._trieDirty = false
          this.rebuildRouteCompiler()
        }
        return this.routeCompiler.getRoutesByMethod()
      },
      writable: true,
      configurable: true,
    },

    /**
     * Get route conflicts for debugging
     */
    getRouteConflicts: {
      value() {
        this.initializeRouteCompiler()
        if (this._trieDirty) {
          this._trieDirty = false
          this.rebuildRouteCompiler()
        }
        return this.routeCompiler.getRouteConflicts()
      },
      writable: true,
      configurable: true,
    },

    /**
     * Clear route compiler caches
     */
    clearRouteCache: {
      value() {
        if (this.routeCompiler) {
          // Clear ONLY the match cache, never wipe out the compiled RouteTrie!
          this.routeCompiler.clearCache()
        }
        // Also clear legacy caches
        this.routeCache.clear()
      },
      writable: true,
      configurable: true,
    },

    /**
     * Rebuild route compiler with current global routes
     */
    rebuildRouteCompiler: {
      value() {
        this.routeCompiler = new RouteCompiler({
          enableCaching: true,
          enableMethodGrouping: true,
          enablePriorityOptimization: true,
          cacheSize: 1000,
          precompilePatterns: true,
        })

        // Re-add only global routes (never poison the method+path trie with domain routes)
        for (const route of this.routes) {
          if (!route.domain) {
            this.routeCompiler.addRoute(route)
          }
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Optimize route order based on usage patterns
     */
    optimizeRoutes: {
      value(usageStats: Record<string, number> = {}) {
        this.initializeRouteCompiler()
        this.routeCompiler.optimizeRouteOrder(usageStats)
      },
      writable: true,
      configurable: true,
    },
  })
}
