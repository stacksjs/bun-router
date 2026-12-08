import type { HTTPMethod, MatchResult, Route } from '../types'
import type { Router } from './router'
import { corsPreflightResponse } from '../middleware/cors'
import { matchPath } from '../utils'

/**
 * Route matching extension for Router class
 */
// eslint-disable-next-line pickier/no-unused-vars -- false positive: used on the next line
export function registerRouteMatching(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Match a route based on the path, method, and domain
     */
    matchRoute: {
      value(path: string, method: HTTPMethod, domain?: string): MatchResult | undefined {
        const url = new URL(path, 'http://localhost')

        // Generate cache key
        const cacheKey = `${domain || ''}:${method}:${url.pathname}`

        // Check cache first
        if (this.routeCache.has(cacheKey)) {
          return this.routeCache.get(cacheKey)
        }

        // Fast path for static routes
        if (this.staticRoutes.has(method)) {
          const staticRoute = this.staticRoutes.get(method)!.get(url.pathname)
          if (staticRoute && (!domain || !staticRoute.domain || staticRoute.domain === domain)) {
            const result = {
              route: staticRoute,
              params: {},
            }
            this.routeCache.set(cacheKey, result)
            return result
          }
        }

        // Get potential routes - either all routes or domain-specific routes
        const potentialRoutes: Route[] = domain && this.domains[domain]
          ? this.domains[domain]
          : this.routes

        // Filter routes to only those matching the HTTP method
        const methodRoutes = potentialRoutes.filter((route: Route) => route.method === method)

        // First, try to find an exact match
        for (const route of methodRoutes) {
          if (route.path === url.pathname) {
            const result = {
              route,
              params: {},
            }
            this.routeCache.set(cacheKey, result)
            return result
          }
        }

        // If no exact match, try matching patterns
        for (const route of methodRoutes) {
          if (route.pattern) {
            const match = route.pattern.exec(url)
            if (match) {
              const result = {
                route,
                params: match.pathname.groups,
              }
              this.routeCache.set(cacheKey, result)
              return result
            }
          }
        }

        // If still no match, try domain-specific * (wildcard) routes
        if (domain && this.domains[domain]) {
          const wildcardRoutes = this.domains[domain].filter((route: Route) =>
            route.method === method && route.path.endsWith('*'),
          )

          for (const route of wildcardRoutes) {
            const basePath = route.path.slice(0, -1) // Remove the '*'
            if (url.pathname.startsWith(basePath)) {
              const result = {
                route,
                params: {
                  wildcard: url.pathname.slice(basePath.length),
                },
              }
              this.routeCache.set(cacheKey, result)
              return result
            }
          }
        }

        // If no match in domain-specific routes, try global wildcard routes
        const globalWildcardRoutes = this.routes.filter((route: Route) =>
          route.method === method && route.path.endsWith('*') && (!domain || !route.domain),
        )

        for (const route of globalWildcardRoutes) {
          const basePath = route.path.slice(0, -1) // Remove the '*'
          if (url.pathname.startsWith(basePath)) {
            const result = {
              route,
              params: {
                wildcard: url.pathname.slice(basePath.length),
              },
            }
            this.routeCache.set(cacheKey, result)
            return result
          }
        }

        // If no match for specific method, try HEAD for GET requests
        if (method === 'HEAD') {
          return this.matchRoute(path, 'GET', domain)
        }

        // Try to match any OPTIONS requests to a generic options handler or to a matching route of another method
        if (method === 'OPTIONS') {
          // Check if we have a specific OPTIONS handler first
          const optionsMatch = potentialRoutes.find((route: Route) =>
            route.method === 'OPTIONS' && route.path === '*',
          )

          if (optionsMatch) {
            const result = {
              route: optionsMatch,
              params: {},
            }
            this.routeCache.set(cacheKey, result)
            return result
          }

          // Check if the path matches any route of another method
          for (const otherMethod of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
            const match = this.matchRoute(path, otherMethod as HTTPMethod, domain)
            if (match) {
              // We found a route that matches this path with another method,
              // so this is a valid OPTIONS request, answered by the same
              // preflight policy as a path with no route at all. It was a bare
              // 204 with no CORS headers, so the browser refused the request
              // a preflight for an unregistered path would have allowed.
              const router = this as Router
              const result = {
                route: {
                  ...match.route,
                  method: 'OPTIONS',
                  handler: (req: Request) => (router.config.preflight ?? corsPreflightResponse)(req),
                },
                params: match.params,
              }
              this.routeCache.set(cacheKey, result)
              return result
            }
          }
        }

        // No matching route found
        return undefined
      },
      writable: true,
      configurable: true,
    },

    /**
     * Match a domain pattern against a hostname (case-insensitive per RFC 4343)
     */
    matchDomain: {
      value(pattern: string, hostname: string): boolean {
        const lowerPattern = pattern.toLowerCase()
        const lowerHost = hostname.toLowerCase()

        // Exact match
        if (lowerPattern === lowerHost) {
          return true
        }

        // Wildcard subdomains (*.example.com)
        if (lowerPattern.startsWith('*.')) {
          const domain = lowerPattern.substring(2)
          return lowerHost === domain || lowerHost.endsWith(`.${domain}`)
        }

        // Dynamic parameters ({subdomain}.example.com)
        if (lowerPattern.includes('{')) {
          let regex = this.domainPatternCache.get(lowerPattern)
          if (!regex) {
            const regexStr = lowerPattern.replace(/\./g, '\\.').replace(/\{[^}]+\}/g, '([^.]+)')
            regex = new RegExp(`^${regexStr}$`, 'i')
            this.domainPatternCache.set(lowerPattern, regex)
          }
          return regex.test(lowerHost)
        }

        return false
      },
      writable: true,
      configurable: true,
    },

    /**
     * Extract domain parameters from a hostname (case-insensitive per RFC 4343)
     */
    extractDomainParams: {
      value(pattern: string, hostname: string): Record<string, string> {
        const params: Record<string, string> = {}

        if (!pattern.includes('{')) {
          return params
        }

        const lowerPattern = pattern.toLowerCase()
        const paramNames = pattern.match(/\{([^}]+)\}/g)?.map(p => p.substring(1, p.length - 1)) || []
        let regex = this.domainPatternCache.get(lowerPattern)
        if (!regex) {
          const regexStr = lowerPattern.replace(/\./g, '\\.').replace(/\{[^}]+\}/g, '([^.]+)')
          regex = new RegExp(`^${regexStr}$`, 'i')
          this.domainPatternCache.set(lowerPattern, regex)
        }
        const matches = hostname.match(regex)

        if (matches && matches.length > 1) {
          for (let i = 0; i < paramNames.length; i++) {
            params[paramNames[i]] = matches[i + 1]
          }
        }

        return params
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply pattern constraints to routes
     */
    pattern: {
      value(name: string, pattern: string): Router {
        this.patterns.set(name, pattern)
        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply constraints to route parameters.
     * Supports both `where({ id: '\\d+' })` and `where('id', /\\d+/)`.
     */
    where: {
      value(paramOrRecord: string | Record<string, string | RegExp>, pattern?: string | RegExp): Router {
        const normalized: Record<string, string> = {}
        const toSource = (p: string | RegExp): string => {
          if (p instanceof RegExp) {
            return p.source.replace(/^\^/, '').replace(/\$$/, '')
          }
          return p
        }

        if (typeof paramOrRecord === 'string') {
          if (pattern !== undefined) {
            normalized[paramOrRecord] = toSource(pattern)
          }
        }
        else if (paramOrRecord && typeof paramOrRecord === 'object') {
          for (const [k, v] of Object.entries(paramOrRecord)) {
            normalized[k] = toSource(v)
          }
        }

        // Apply to all routes registered by the most recent call (handles match/any/domain)
        const targets: Route[] = (this._lastRegisteredRoutes && this._lastRegisteredRoutes.length > 0)
          ? this._lastRegisteredRoutes
          : (this.routes.length > 0 ? [this.routes[this.routes.length - 1]] : [])

        if (targets.length > 0) {
          for (const target of targets) {
            target.constraints = { ...(target.constraints || {}), ...normalized }

            const routePath = target.path
            const constraintsRecord = target.constraints && !Array.isArray(target.constraints)
              ? target.constraints as Record<string, string>
              : undefined

            target.pattern = {
              exec: (url: URL): { pathname: { groups: Record<string, string> } } | null => {
                const params: Record<string, string> = {}
                const isMatch = matchPath(routePath, url.pathname, params, constraintsRecord)
                if (!isMatch)
                  return null
                return { pathname: { groups: params } }
              },
            }
          }

          this.routeCache.clear()
          this._allowedMethodsCache?.clear()

          // Mark trie dirty for lazy single rebuild before next match (eliminates O(N²) rebuild on chained .where())
          if (this.routeCompiler) {
            for (const target of targets) {
              if (!target.domain && !target.path.includes('*')) {
                target.pattern = undefined
              }
            }
            this._trieDirty = true
          }
        }

        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Keep the most recently registered route(s) on the fetch-handler
     * matcher even when serving with `nativeRoutes: true`.
     */
    withoutNativeDispatch: {
      value(): Router {
        const targets: Route[] = (this._lastRegisteredRoutes && this._lastRegisteredRoutes.length > 0)
          ? this._lastRegisteredRoutes
          : (this.routes.length > 0 ? [this.routes[this.routes.length - 1]] : [])
        for (const target of targets) {
          target.nativeDispatch = false
        }
        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply a numeric constraint to a parameter
     */
    whereNumber: {
      value(param: string): Router {
        return this.where({ [param]: '\\d+' })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply an alphabetic constraint to a parameter
     */
    whereAlpha: {
      value(param: string): Router {
        return this.where({ [param]: '[A-Za-z]+' })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply an alphanumeric constraint to a parameter
     */
    whereAlphaNumeric: {
      value(param: string): Router {
        return this.where({ [param]: '[A-Za-z0-9]+' })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply a UUID constraint to a parameter
     */
    whereUuid: {
      value(param: string): Router {
        return this.where({ [param]: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply an "in array" constraint to a parameter (escaped & grouped)
     */
    whereIn: {
      value(param: string, values: string[]): Router {
        const escaped = values.map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        return this.where({ [param]: `(?:${escaped.join('|')})` })
      },
      writable: true,
      configurable: true,
    },
  })
}
