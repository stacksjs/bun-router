import type { HTTPMethod, MatchResult, Route } from '../types'
import type { Router } from './router'
import { RouteCompiler } from './route-compiler'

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
     * Optimized route matching using trie structure
     */
    matchRoute: {
      value(path: string, method: HTTPMethod, domain?: string, pathIsNormalized = false): MatchResult | undefined {
        this.initializeRouteCompiler()

        // Try domain-scoped routes first (supports exact, wildcard *.example.com, and {param}.example.com)
        if (domain && this._hasDomainRoutes) {
          const domainMatch = this.fallbackMatchRoute(path, method, domain, pathIsNormalized, true)
          if (domainMatch) {
            return domainMatch
          }
        }

        // Fall back to global trie & routes
        const match = this.routeCompiler.match(path, method)

        if (match && (!domain || !match.route.domain || match.route.domain === domain)) {
          return match
        }

        // Fallback to linear matching for edge cases
        const fallback = this.fallbackMatchRoute(path, method, undefined, pathIsNormalized, false)
        if (fallback) {
          return fallback
        }

        // A HEAD request is served by the matching GET route when no
        // explicit HEAD route exists (RFC 9110 §9.3.2)
        if (method === 'HEAD') {
          return this.matchRoute(path, 'GET', domain, pathIsNormalized)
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

        // Check legacy cache first
        if (this.routeCache.has(cacheKey)) {
          return this.routeCache.get(cacheKey)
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
                  const result = { route, params: { ...domainParams, ...match.pathname.groups } }
                  this.routeCache.set(cacheKey, result)
                  return result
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
            return result
          }
        }

        // Global routes: pattern match
        for (const route of this.routes) {
          if (route.method === method && route.pattern) {
            const match = route.pattern.exec(urlLike)
            if (match) {
              const result = { route, params: match.pathname.groups }
              this.routeCache.set(cacheKey, result)
              return result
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
