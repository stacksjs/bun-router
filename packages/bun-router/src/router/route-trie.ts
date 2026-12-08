import type { HTTPMethod, Route } from '../types'
import { decodeParam } from '../utils/decode-param'

/**
 * Route segment types for the trie
 */
export type RouteSegmentType = 'static' | 'parameter' | 'wildcard' | 'optional'

export interface RouteSegment {
  type: RouteSegmentType
  value: string
  paramName?: string
  /** For mixed static/dynamic segments like `user-{id}` or `{a}-{b}` */
  paramNames?: string[]
  pattern?: RegExp
  optional?: boolean
}

export interface CompiledRoute {
  route: Route
  segments: RouteSegment[]
  paramNames: string[]
  priority: number
  staticScore: number
  dynamicScore: number
}

const EMPTY_COMPILED_ROUTES: CompiledRoute[] = []

/**
 * Trie node for efficient route matching
 */
export class TrieNode {
  children: Map<string, TrieNode> = new Map()
  paramChild: TrieNode | null = null
  wildcardChild: TrieNode | null = null
  routes: Map<HTTPMethod, CompiledRoute[]> = new Map()
  paramName: string | null = null
  pattern: RegExp | null = null
  isEndpoint: boolean = false

  /**
   * Add a route to this node (preserves sibling routes sharing a param position
   * with distinct constraints or names, ordered by descending priority then registration)
   */
  addRoute(method: HTTPMethod, compiledRoute: CompiledRoute): void {
    let list = this.routes.get(method)
    if (!list) {
      list = []
      this.routes.set(method, list)
    }
    // Replace exact duplicate route reference if re-added; otherwise preserve siblings
    const existingIdx = list.findIndex(r => r.route === compiledRoute.route)
    if (existingIdx !== -1) {
      list[existingIdx] = compiledRoute
    }
    else {
      list.push(compiledRoute)
      if (list.length > 1) {
        // Constrained routes first, keeping registration order among equal priorities
        list.sort((a, b) => b.priority - a.priority)
      }
    }
    this.isEndpoint = true
  }

  /**
   * Get highest-priority route for a specific HTTP method
   */
  getRoute(method: HTTPMethod): CompiledRoute | undefined {
    return this.routes.get(method)?.[0]
  }

  /**
   * Get all candidate routes for a specific HTTP method (zero allocation on miss)
   */
  getRoutes(method: HTTPMethod): CompiledRoute[] {
    return this.routes.get(method) ?? EMPTY_COMPILED_ROUTES
  }

  /**
   * Get all routes at this node
   */
  getAllRoutes(): CompiledRoute[] {
    const all: CompiledRoute[] = []
    for (const list of this.routes.values()) {
      all.push(...list)
    }
    return all
  }
}

/**
 * Route matching result with extracted parameters
 */
export interface RouteMatch {
  route: Route
  params: Record<string, string>
  score: number
}

/**
 * High-performance route trie for O(log n) route matching
 */
export class RouteTrie {
  private compiledRoutes: Map<string, CompiledRoute> = new Map()
  private methodTries: Map<HTTPMethod, TrieNode> = new Map()

  constructor() {
    // Method-specific tries are created lazily on addRoute so memory is not
    // duplicated across a second root trie or unused HTTP methods.
  }

  /**
   * Compile a route pattern into segments
   */
  compileRoute(route: Route): CompiledRoute {
    // Include constraints in the cache key if present
    let cacheKey = `${route.method}:${route.path}`
    if (route.constraints && !Array.isArray(route.constraints)) {
      const constraintsRecord = route.constraints as Record<string, string>
      const constraintKeys = Object.keys(constraintsRecord).sort()
      const constraintString = constraintKeys
        .map(key => `${key}:${constraintsRecord[key]}`)
        .join('|')
      cacheKey = `${route.method}:${route.path}#${constraintString}`
    }

    if (this.compiledRoutes.has(cacheKey)) {
      return this.compiledRoutes.get(cacheKey)!
    }

    const segments = this.parsePathSegments(route.path)
    const paramNames = segments
      .filter(seg => seg.type === 'parameter')
      .map(seg => seg.paramName!)

    // Apply constraints to segments if they exist
    if (route.constraints && !Array.isArray(route.constraints)) {
      const constraintsRecord = route.constraints as Record<string, string>
      for (const segment of segments) {
        if (segment.type === 'parameter' && segment.paramName
          && !segment.paramNames
          && constraintsRecord[segment.paramName]) {
          segment.pattern = new RegExp(`^(?:${constraintsRecord[segment.paramName]})$`)
        }
      }
    }

    const priority = this.calculateRoutePriority(segments)
    const staticScore = segments.filter(seg => seg.type === 'static').length
    const dynamicScore = segments.filter(seg => seg.type !== 'static').length

    const compiled: CompiledRoute = {
      route,
      segments,
      paramNames,
      priority,
      staticScore,
      dynamicScore,
    }

    this.compiledRoutes.set(cacheKey, compiled)
    return compiled
  }

  /**
   * Parse path into segments
   */
  private parsePathSegments(path: string): RouteSegment[] {
    const segments: RouteSegment[] = []
    const parts = path.split('/').filter(part => part.length > 0)

    for (const part of parts) {
      if (part === '*') {
        segments.push({
          type: 'wildcard',
          value: '*',
        })
      }
      // A named catch-all, `{name}*`, is what file-based routing emits for
      // `[...name]`. Without this it fell through to the mixed
      // static/dynamic branch below, which builds a pattern tested against
      // one already-split segment — so it matched `/files/a` and declined
      // `/files/a/b`, which is the shape no catch-all should ever have.
      else if (/^\{[^{}/]+\}\*$/.test(part)) {
        segments.push({
          type: 'wildcard',
          value: part,
          paramName: part.slice(1, part.indexOf('}')),
        })
      }
      else if (part.startsWith('{') && part.endsWith('}') && this.isSingleBalancedParam(part)) {
        const paramPart = part.slice(1, -1)
        const colonIdx = paramPart.indexOf(':')
        const rawName = colonIdx === -1 ? paramPart : paramPart.slice(0, colonIdx)
        const pattern = colonIdx === -1 ? undefined : paramPart.slice(colonIdx + 1)
        const optional = rawName.endsWith('?')
        const paramName = optional ? rawName.slice(0, -1) : rawName

        segments.push({
          type: 'parameter',
          value: part,
          paramName,
          pattern: pattern ? new RegExp(`^(?:${pattern})$`) : undefined,
          optional,
        })
      }
      else if (part.includes('{')) {
        // Mixed static/dynamic segment like "user-{id}" or "{a}-{b}"
        // Escape static literal chunks and capture each parameter group
        const paramNames: string[] = []
        let regexStr = ''
        let lastIndex = 0
        const re = /\{([^}:]+)(?::([^}]+))?\}/g
        for (const m of part.matchAll(re)) {
          const idx = m.index ?? 0
          if (idx > lastIndex) {
            regexStr += part.slice(lastIndex, idx).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          }
          paramNames.push(m[1].replace(/\?$/, ''))
          regexStr += m[2] ? `(${m[2]})` : '([^/]+)'
          lastIndex = idx + m[0].length
        }
        if (lastIndex < part.length) {
          regexStr += part.slice(lastIndex).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        }

        segments.push({
          type: 'parameter',
          value: part,
          paramName: paramNames[0],
          paramNames,
          pattern: new RegExp(`^${regexStr}$`),
        })
      }
      else {
        segments.push({
          type: 'static',
          value: part,
        })
      }
    }

    return segments
  }

  private isSingleBalancedParam(part: string): boolean {
    let depth = 0
    for (let i = 0; i < part.length; i++) {
      const ch = part.charCodeAt(i)
      if (ch === 123) { // '{'
        depth++
      }
      else if (ch === 125) { // '}'
        depth--
        if (depth === 0 && i < part.length - 1) {
          return false
        }
      }
    }
    return depth === 0
  }

  /**
   * Calculate route priority (higher = more specific)
   */
  private calculateRoutePriority(segments: RouteSegment[]): number {
    let priority = 0

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]
      const positionWeight = segments.length - i // Earlier segments have higher weight

      switch (segment.type) {
        case 'static':
          priority += positionWeight * 1000
          break
        case 'parameter':
          if (segment.pattern) {
            priority += positionWeight * 100 // Constrained params have higher priority
          }
          else {
            priority += positionWeight * 10
          }
          break
        case 'wildcard':
          priority += positionWeight * 1 // Wildcards have lowest priority
          break
      }
    }

    return priority
  }

  /**
   * Add a route to the trie
   */
  addRoute(route: Route): void {
    const compiled = this.compileRoute(route)
    const method = route.method as HTTPMethod
    let methodTrie = this.methodTries.get(method)
    if (!methodTrie) {
      methodTrie = new TrieNode()
      this.methodTries.set(method, methodTrie)
    }
    this.insertRoute(methodTrie, compiled, 0)
  }

  /**
   * Insert compiled route into trie
   */
  private insertRoute(node: TrieNode, compiled: CompiledRoute, segmentIndex: number): void {
    if (segmentIndex >= compiled.segments.length) {
      node.addRoute(compiled.route.method as HTTPMethod, compiled)
      return
    }

    const segment = compiled.segments[segmentIndex]

    switch (segment.type) {
      case 'static':
        if (!node.children.has(segment.value)) {
          node.children.set(segment.value, new TrieNode())
        }
        this.insertRoute(node.children.get(segment.value)!, compiled, segmentIndex + 1)
        break

      case 'parameter':
        // If optional, also register the branch skipping this segment
        if (segment.optional) {
          this.insertRoute(node, compiled, segmentIndex + 1)
        }
        // One node for every route with a parameter here, whatever each
        // calls it or constrains it to. Its name and constraint are the
        // route's own, applied once a route is matched (`paramsFor`).
        if (!node.paramChild)
          node.paramChild = new TrieNode()
        this.insertRoute(node.paramChild, compiled, segmentIndex + 1)
        break

      case 'wildcard':
        if (!node.wildcardChild) {
          node.wildcardChild = new TrieNode()
          node.wildcardChild.paramName = segment.paramName ?? null
        }
        this.insertRoute(node.wildcardChild, compiled, segmentIndex + 1)
        break
    }
  }

  /**
   * Match a path against the trie using zero-allocation index walking
   * (avoids `.split('/').filter(...)` array creation on every request).
   */
  match(path: string, method: HTTPMethod): RouteMatch | null {
    const methodTrie = this.methodTries.get(method)
    if (!methodTrie) {
      return null
    }
    return this.matchAt(methodTrie, path, 0, path.length, null, method)
  }

  /**
   * A matched route's params: each value the walk captured, by position,
   * under the name the route itself gives that position, and only if it
   * meets the route's own constraint there. Null when one does not, so the
   * walk backs up and tries the other branches.
   */
  private paramsFor(compiled: CompiledRoute, captures: string[] | null, restPath?: string): Record<string, string> | null {
    if (compiled.dynamicScore === 0) {
      return {}
    }

    const params: Record<string, string> = {}
    const capLen = captures ? captures.length : 0
    let capture = 0
    for (let s = 0; s < compiled.segments.length; s++) {
      const segment = compiled.segments[s]
      if (segment.type === 'parameter') {
        if (capture >= capLen) {
          if (segment.optional)
            continue
          return null
        }
        const value = captures![capture++]
        if (segment.paramNames && segment.pattern) {
          const match = segment.pattern.exec(value)
          if (!match)
            return null
          for (let i = 0; i < segment.paramNames.length; i++) {
            params[segment.paramNames[i]] = match[i + 1] ?? ''
          }
        }
        else {
          if (segment.pattern && !segment.pattern.test(value))
            return null
          if (segment.paramName)
            params[segment.paramName] = value
        }
      }
      else if (segment.type === 'wildcard' && restPath !== undefined) {
        // Per segment, then joined: decoding the joined string would let an
        // encoded `/` inside one segment become a separator between two.
        const decoded = restPath.includes('%')
          ? restPath.split('/').filter(Boolean).map(decodeParam).join('/')
          : restPath.replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
        params[segment.paramName ?? 'wildcard'] = decoded
      }
    }
    return params
  }

  /**
   * Zero-allocation recursive path segment walker.
   * Walks `path` via indexOf('/') and allocates `captures` lazily only on param branches.
   */
  private matchAt(
    node: TrieNode,
    path: string,
    pos: number,
    len: number,
    captures: string[] | null,
    method: HTTPMethod,
  ): RouteMatch | null {
    // Advance past any leading or consecutive '/'
    while (pos < len && path.charCodeAt(pos) === 47) {
      pos++
    }

    // Reached end of path: evaluate candidate routes at this endpoint
    if (pos >= len) {
      if (node.isEndpoint) {
        const candidates = node.routes.get(method)
        if (candidates) {
          for (let i = 0; i < candidates.length; i++) {
            const compiled = candidates[i]
            const params = this.paramsFor(compiled, captures)
            if (params) {
              return {
                route: compiled.route,
                params,
                score: compiled.priority,
              }
            }
          }
        }
      }
      return null
    }

    const slashIdx = path.indexOf('/', pos)
    const segEnd = slashIdx === -1 ? len : slashIdx
    const segment = path.slice(pos, segEnd)
    const nextPos = slashIdx === -1 ? len : slashIdx + 1

    // Try static match first (highest priority)
    if (node.children.size > 0) {
      const staticChild = node.children.get(segment)
      if (staticChild) {
        const match = this.matchAt(staticChild, path, nextPos, len, captures, method)
        if (match)
          return match
      }
    }

    // Try parameter match (decoded BEFORE any constraint runs)
    if (node.paramChild) {
      const nextCaptures = captures ?? []
      nextCaptures.push(decodeParam(segment))
      const match = this.matchAt(node.paramChild, path, nextPos, len, nextCaptures, method)
      if (match)
        return match
      nextCaptures.pop()
    }

    // Try wildcard match (lowest priority) — consumes remaining path from `pos`
    if (node.wildcardChild) {
      const candidates = node.wildcardChild.routes.get(method)
      if (candidates) {
        const restPath = path.slice(pos)
        for (let i = 0; i < candidates.length; i++) {
          const compiled = candidates[i]
          const params = this.paramsFor(compiled, captures, restPath)
          if (params) {
            return {
              route: compiled.route,
              params,
              score: compiled.priority,
            }
          }
        }
      }
    }

    return null
  }

  /**
   * Get all routes for debugging
   */
  getAllRoutes(): CompiledRoute[] {
    return Array.from(this.compiledRoutes.values())
  }

  /**
   * Remove a route from the trie
   */
  removeRoute(route: Route): void {
    // Generate the cache key for this route
    let cacheKey = `${route.method}:${route.path}`
    if (route.constraints && !Array.isArray(route.constraints)) {
      const constraintsRecord = route.constraints as Record<string, string>
      const constraintKeys = Object.keys(constraintsRecord).sort()
      const constraintString = constraintKeys
        .map(key => `${key}:${constraintsRecord[key]}`)
        .join('|')
      cacheKey = `${route.method}:${route.path}#${constraintString}`
    }

    // Remove from compiled routes cache
    this.compiledRoutes.delete(cacheKey)

    // We don't actually need to remove nodes from the trie structure
    // since we'll be adding the updated route back immediately
    // This is a performance optimization to avoid complex trie node removal
  }

  /**
   * Clear the trie
   */
  clear(): void {
    this.compiledRoutes.clear()
    this.methodTries.clear()
  }

  /**
   * Get trie statistics for debugging
   */
  getStats(): {
    totalRoutes: number
    totalNodes: number
    averageDepth: number
    methodDistribution: Record<string, number>
  } {
    let totalNodes = 0
    for (const root of this.methodTries.values()) {
      totalNodes += this.countNodes(root)
    }

    const stats = {
      totalRoutes: this.compiledRoutes.size,
      totalNodes,
      averageDepth: 0,
      methodDistribution: {} as Record<string, number>,
    }

    let totalDepth = 0
    for (const compiled of this.compiledRoutes.values()) {
      const method = compiled.route.method
      stats.methodDistribution[method] = (stats.methodDistribution[method] || 0) + 1
      totalDepth += compiled.segments.length
    }
    stats.averageDepth = this.compiledRoutes.size > 0 ? totalDepth / this.compiledRoutes.size : 0

    return stats
  }

  /**
   * Count total nodes in trie
   */
  private countNodes(node: TrieNode): number {
    let count = 1

    for (const child of node.children.values()) {
      count += this.countNodes(child)
    }

    if (node.paramChild) {
      count += this.countNodes(node.paramChild)
    }

    if (node.wildcardChild) {
      count += this.countNodes(node.wildcardChild)
    }

    return count
  }
}
