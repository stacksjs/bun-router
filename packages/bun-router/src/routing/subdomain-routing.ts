import type { EnhancedRequest, MiddlewareHandler, RouteHandler } from '../types'
import { getParsedURL } from '../request/macros'
import { joinPaths } from '../utils'

const DOMAIN_PATTERN_CACHE = new Map<string, DomainPattern>()
const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/

/**
 * Domain pattern configuration
 */
export interface DomainPattern {
  pattern: string // e.g., '{account}.app.com', 'api.{domain}.com'
  parameters: string[] // Extracted parameter names
  regex: RegExp // Compiled regex for matching
}

/**
 * Domain group configuration
 */
export interface DomainGroupConfig {
  domain: string
  middleware?: MiddlewareHandler[]
  prefix?: string
  name?: string
}

/**
 * Subdomain route information
 */
export interface SubdomainRouteInfo {
  domain: string
  parameters: Record<string, string>
  subdomain?: string
  rootDomain?: string
}

/**
 * Domain pattern parser and matcher
 */
export class DomainMatcher {
  /**
   * Parse domain pattern into regex and parameter names
   */
  static parseDomainPattern(pattern: string): DomainPattern {
    const cached = DOMAIN_PATTERN_CACHE.get(pattern)
    if (cached)
      return cached

    const parameters: string[] = []

    // Extract parameters from pattern (e.g., {account}, {subdomain})
    const paramMatches = pattern.match(/\{([^}]+)\}/g) || []

    for (const match of paramMatches) {
      const paramName = match.slice(1, -1) // Remove { }
      parameters.push(paramName)
    }

    let compiled: DomainPattern
    // Exact catch-all '*' matches any hostname
    if (pattern === '*') {
      compiled = {
        pattern,
        parameters,
        regex: /^.+$/i,
      }
    }
    else {
      // Convert pattern to regex safely: escape regex chars except {} and *, then
      // replace {param} with ([^.]+) and * with ([^.]+) so `*.example.com` compiles cleanly
      let regexPattern = pattern
        .replace(/[.+?^$()|[\]\\]/g, '\\$&')
        .replace(/\{([^}]+)\}/g, '([^.]+)')
        .replace(/\*/g, '[^.]+')

      // Ensure full domain match
      regexPattern = `^${regexPattern}$`

      compiled = {
        pattern,
        parameters,
        regex: new RegExp(regexPattern, 'i'),
      }
    }

    if (DOMAIN_PATTERN_CACHE.size >= 500) {
      DOMAIN_PATTERN_CACHE.clear()
    }
    DOMAIN_PATTERN_CACHE.set(pattern, compiled)
    return compiled
  }

  /**
   * Match domain against pattern and extract parameters
   */
  static matchDomain(domain: string, pattern: DomainPattern): Record<string, string> | null {
    const match = domain.match(pattern.regex)
    if (!match) {
      return null
    }

    const parameters: Record<string, string> = {}

    // Extract parameter values from regex groups
    for (let i = 0; i < pattern.parameters.length; i++) {
      const paramName = pattern.parameters[i]
      const paramValue = match[i + 1] // match[0] is full match, parameters start at index 1
      parameters[paramName] = paramValue
    }

    return parameters
  }

  /**
   * Extract subdomain information from domain
   */
  static extractSubdomainInfo(domain: string): SubdomainRouteInfo {
    const clean = domain.toLowerCase().replace(/^\[|\]$/g, '')
    // IPv4 / IPv6 literals have no subdomains
    if (clean.includes(':') || IPV4_REGEX.test(clean)) {
      return {
        domain,
        parameters: {},
        rootDomain: domain,
      }
    }

    const parts = clean.split('.')

    // Support `app.localhost` local development subdomains
    if (parts.length === 2 && parts[1] === 'localhost') {
      const subdomain = parts[0]!
      return {
        domain,
        parameters: { subdomain },
        subdomain,
        rootDomain: 'localhost',
      }
    }

    if (parts.length <= 2) {
      return {
        domain,
        parameters: {},
        rootDomain: domain,
      }
    }

    const subdomain = parts[0]!
    const rootDomain = parts.slice(1).join('.')

    return {
      domain,
      parameters: { subdomain },
      subdomain,
      rootDomain,
    }
  }
}

/**
 * Domain group for organizing routes by domain patterns
 */
export class DomainGroup {
  private routes: Array<{
    method: string
    path: string
    handler: RouteHandler
    middleware: MiddlewareHandler[]
    name?: string
  }> = []

  constructor(
    public pattern: DomainPattern,
    public config: DomainGroupConfig,
  ) {}

  /**
   * Add route to domain group
   */
  addRoute(
    method: string,
    path: string,
    handler: RouteHandler,
    middleware: MiddlewareHandler[] = [],
    name?: string,
  ): void {
    // Combine group middleware with route middleware
    const allMiddleware = [
      ...(this.config.middleware || []),
      ...middleware,
    ]

    // Add prefix if configured using normalized path join
    const fullPath = this.config.prefix ? joinPaths(this.config.prefix, path) : path
    const resolvedName = name
      ? (this.config.name ? `${this.config.name}.${name}` : name)
      : (this.config.name ? `${this.config.name}.${method.toLowerCase()}${path}` : undefined)

    this.routes.push({
      method: method.toUpperCase(),
      path: fullPath,
      handler,
      middleware: allMiddleware,
      name: resolvedName,
    })
  }

  /**
   * Get all routes in this domain group
   */
  getRoutes(): Array<{ method: string, path: string, handler: RouteHandler, middleware: MiddlewareHandler[], name?: string }> {
    return [...this.routes]
  }

  /**
   * Check if domain matches this group's pattern
   */
  matchesDomain(domain: string): Record<string, string> | null {
    return DomainMatcher.matchDomain(domain, this.pattern)
  }
}

/**
 * Subdomain router for managing domain-based routing
 */
export class SubdomainRouter {
  private domainGroups: DomainGroup[] = []
  private wildcardGroups: DomainGroup[] = [] // Fallbacks for unmatched domains

  /**
   * Create domain group with pattern
   */
  domain(pattern: string): DomainGroupBuilder {
    const domainPattern = DomainMatcher.parseDomainPattern(pattern)
    return new DomainGroupBuilder(this, domainPattern)
  }

  /**
   * Add domain group to router (avoids duplicate reference insertion and preserves multiple groups)
   */
  addDomainGroup(group: DomainGroup): void {
    if (group.pattern.pattern === '*') {
      if (!this.wildcardGroups.includes(group)) {
        this.wildcardGroups.push(group)
      }
    }
    else {
      if (!this.domainGroups.includes(group)) {
        this.domainGroups.push(group)
      }
    }
  }

  /**
   * Find ALL matching domain groups in registration order (specific/patterned first, then `*` wildcards)
   */
  findDomainGroups(domain: string): Array<{ group: DomainGroup, parameters: Record<string, string> }> {
    const matches: Array<{ group: DomainGroup, parameters: Record<string, string> }> = []

    for (const group of this.domainGroups) {
      const parameters = group.matchesDomain(domain)
      if (parameters !== null) {
        matches.push({ group, parameters })
      }
    }

    for (const group of this.wildcardGroups) {
      if (group.matchesDomain(domain) !== null) {
        matches.push({
          group,
          parameters: DomainMatcher.extractSubdomainInfo(domain).parameters,
        })
      }
    }

    return matches
  }

  /**
   * Find first matching domain group and extract parameters
   */
  findDomainGroup(domain: string): { group: DomainGroup, parameters: Record<string, string> } | null {
    const matches = this.findDomainGroups(domain)
    return matches.length > 0 ? matches[0]! : null
  }

  /**
   * Get all routes from all domain groups
   */
  getAllRoutes(): Array<{
    domainPattern: string
    domainParameters: Record<string, string>
    method: string
    path: string
    handler: RouteHandler
    middleware: MiddlewareHandler[]
    name?: string
  }> {
    const allRoutes: Array<{
      domainPattern: string
      domainParameters: Record<string, string>
      method: string
      path: string
      handler: RouteHandler
      middleware: MiddlewareHandler[]
      name?: string
    }> = []

    for (const group of [...this.domainGroups, ...this.wildcardGroups]) {
      const routes = group.getRoutes()
      for (const route of routes) {
        allRoutes.push({
          domainPattern: group.pattern.pattern,
          domainParameters: {},
          ...route,
        })
      }
    }

    return allRoutes
  }
}

/**
 * Domain group builder for fluent API
 */
export class DomainGroupBuilder {
  private group: DomainGroup

  constructor(
    private router: SubdomainRouter,
    private pattern: DomainPattern,
  ) {
    this.group = new DomainGroup(pattern, { domain: pattern.pattern })
  }

  /**
   * Set middleware for domain group
   */
  middleware(middleware: MiddlewareHandler[]): this {
    this.group.config.middleware = middleware
    return this
  }

  /**
   * Set prefix for all routes in group
   */
  prefix(prefix: string): this {
    this.group.config.prefix = prefix
    return this
  }

  /**
   * Set name prefix for routes in group
   */
  name(name: string): this {
    this.group.config.name = name
    return this
  }

  /**
   * Define routes within domain group
   */
  routes(callback: (builder: RouteGroupBuilder) => void): void {
    const routeBuilder = new RouteGroupBuilder(this.group)
    callback(routeBuilder)
    this.router.addDomainGroup(this.group)
  }

  /**
   * Add single route (shorthand)
   */
  get(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[]): void {
    this.group.addRoute('GET', path, handler, middleware)
    this.router.addDomainGroup(this.group)
  }

  post(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[]): void {
    this.group.addRoute('POST', path, handler, middleware)
    this.router.addDomainGroup(this.group)
  }

  put(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[]): void {
    this.group.addRoute('PUT', path, handler, middleware)
    this.router.addDomainGroup(this.group)
  }

  delete(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[]): void {
    this.group.addRoute('DELETE', path, handler, middleware)
    this.router.addDomainGroup(this.group)
  }

  patch(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[]): void {
    this.group.addRoute('PATCH', path, handler, middleware)
    this.router.addDomainGroup(this.group)
  }
}

/**
 * Route group builder for defining routes within domain groups
 */
export class RouteGroupBuilder {
  constructor(private group: DomainGroup) {}

  get(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    this.group.addRoute('GET', path, handler, middleware, name)
  }

  post(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    this.group.addRoute('POST', path, handler, middleware, name)
  }

  put(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    this.group.addRoute('PUT', path, handler, middleware, name)
  }

  delete(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    this.group.addRoute('DELETE', path, handler, middleware, name)
  }

  patch(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    this.group.addRoute('PATCH', path, handler, middleware, name)
  }

  options(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    this.group.addRoute('OPTIONS', path, handler, middleware, name)
  }

  head(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    this.group.addRoute('HEAD', path, handler, middleware, name)
  }

  any(path: string, handler: RouteHandler, middleware?: MiddlewareHandler[], name?: string): void {
    const methods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']
    for (const method of methods) {
      this.group.addRoute(method, path, handler, middleware, name)
    }
  }
}

/**
 * Create subdomain routing middleware
 */
export function createSubdomainMiddleware(subdomainRouter: SubdomainRouter) {
  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    const url = getParsedURL(req)
    const domain = url.hostname

    // Find matching domain group
    const match = subdomainRouter.findDomainGroup(domain)
    if (match) {
      // Add domain parameters to request
      const enhancedReq = req as EnhancedRequest & { domainParams?: Record<string, string> }
      enhancedReq.domainParams = match.parameters

      // Also add to regular params without overwriting existing route params
      if (!req.params) {
        req.params = {}
      }
      for (const [k, v] of Object.entries(match.parameters)) {
        if (!(k in req.params)) {
          req.params[k] = v
        }
      }

      // Add subdomain info
      const subdomainInfo = DomainMatcher.extractSubdomainInfo(domain)
      Reflect.set(enhancedReq, 'subdomainInfo', subdomainInfo)
    }

    return await next()
  }
}

/**
 * Utility functions for subdomain routing
 */
export const SubdomainUtils = {
  /**
   * Extract subdomain from request
   */
  getSubdomain: (req: EnhancedRequest): string | null => {
    const url = new URL(req.url)
    const info = DomainMatcher.extractSubdomainInfo(url.hostname)
    return info.subdomain || null
  },

  /**
   * Get domain parameters from request
   */
  getDomainParams: (req: EnhancedRequest): Record<string, string> => {
    return (req as any).domainParams || {}
  },

  /**
   * Check if request matches domain pattern
   */
  matchesDomain: (req: EnhancedRequest, pattern: string): boolean => {
    const url = new URL(req.url)
    const domainPattern = DomainMatcher.parseDomainPattern(pattern)
    return DomainMatcher.matchDomain(url.hostname, domainPattern) !== null
  },

  /**
   * Get full subdomain info from request
   */
  getSubdomainInfo: (req: EnhancedRequest): SubdomainRouteInfo | null => {
    return (req as any).subdomainInfo || null
  },
}

/**
 * Factory functions for common subdomain patterns
 */
export const SubdomainPatterns = {
  /**
   * Single subdomain pattern (e.g., api.example.com)
   */
  single: (subdomain: string, domain: string): string => `${subdomain}.${domain}`,

  /**
   * Wildcard subdomain pattern (e.g., {account}.example.com)
   */
  wildcard: (domain: string, paramName: string = 'subdomain'): string => `{${paramName}}.${domain}`,

  /**
   * Multi-level subdomain (e.g., {service}.{env}.example.com)
   */
  multiLevel: (domain: string, ...paramNames: string[]): string => {
    const params = paramNames.map(name => `{${name}}`).join('.')
    return `${params}.${domain}`
  },

  /**
   * API versioning pattern (e.g., v1.api.example.com)
   */
  apiVersion: (domain: string): string => `{version}.api.${domain}`,

  /**
   * Tenant pattern (e.g., {tenant}.app.example.com)
   */
  tenant: (domain: string): string => `{tenant}.app.${domain}`,

  /**
   * Environment pattern (e.g., {env}.example.com)
   */
  environment: (domain: string): string => `{env}.${domain}`,
}
