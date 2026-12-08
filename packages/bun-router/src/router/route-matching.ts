import type { Route } from '../types'
import type { Router } from './router'
import { matchPath } from '../utils'

function compileDomainPatternRegex(lowerPattern: string): RegExp {
  // Escape all regex metacharacters except `{param}` placeholders
  let out = ''
  let i = 0
  while (i < lowerPattern.length) {
    if (lowerPattern[i] === '{') {
      const close = lowerPattern.indexOf('}', i + 1)
      if (close !== -1) {
        out += '([^.]+)'
        i = close + 1
        continue
      }
    }
    const ch = lowerPattern[i]!
    out += /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
    i++
  }
  return new RegExp(`^${out}$`, 'i')
}

/**
 * Route matching extension for Router class
 */
// eslint-disable-next-line pickier/no-unused-vars -- false positive: used on the next line
export function registerRouteMatching(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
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
            regex = compileDomainPatternRegex(lowerPattern)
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
          regex = compileDomainPatternRegex(lowerPattern)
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
            const existingConstraints = target.constraints && !Array.isArray(target.constraints)
              ? target.constraints as Record<string, string>
              : {}
            target.constraints = { ...existingConstraints, ...normalized }

            // Evict from staticResponses if this route had a Response handler
            const staticMap = this.staticResponses?.get(target.path)
            if (staticMap) {
              staticMap.delete(target.method)
              if (staticMap.size === 0)
                this.staticResponses.delete(target.path)
            }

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
          const staticMap = this.staticResponses?.get(target.path)
          if (staticMap) {
            staticMap.delete(target.method)
            if (staticMap.size === 0)
              this.staticResponses.delete(target.path)
          }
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
        return this.where({ [param]: '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Apply an "in array" constraint to a parameter (escaped & grouped)
     */
    whereIn: {
      value(param: string, values: string[]): Router {
        if (values.length === 0) {
          return this.where({ [param]: '(?!)' })
        }
        const escaped = values.map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        return this.where({ [param]: `(?:${escaped.join('|')})` })
      },
      writable: true,
      configurable: true,
    },
  })
}
