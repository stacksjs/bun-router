import type { ActionHandler, ActionHandlerClass, RouteHandler } from './types'
import { realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { decodeParam } from './utils/decode-param'

// Re-export query preservation utilities
export * from './utils/query-preservation'

/**
 * Normalizes a path by ensuring it starts with a forward slash and has no trailing slash
 * @param path The path to normalize
 */
export function normalizePath(path: string): string {
  // Zero-allocation fast path for already-normalized paths (most HTTP requests)
  const len = path.length
  if (len === 1 && path.charCodeAt(0) === 47) {
    return path
  }
  if (
    len > 1
    && path.charCodeAt(0) === 47
    && path.charCodeAt(len - 1) !== 47
    && !path.includes('//')
  ) {
    return path
  }

  // Replace double (or more) slashes with a single slash
  let normalizedPath = path.includes('//') ? path.replace(/\/+/g, '/') : path

  // Ensure there's a leading slash and no trailing slash (unless it's just /)
  if (normalizedPath.charCodeAt(0) !== 47) {
    normalizedPath = `/${normalizedPath}`
  }

  if (normalizedPath.length > 1 && normalizedPath.charCodeAt(normalizedPath.length - 1) === 47) {
    normalizedPath = normalizedPath.slice(0, -1)
  }

  return normalizedPath
}

/**
 * Converts a string path to an action path for dynamic imports
 * @param path The path to convert (e.g., 'Actions/Home/IndexAction')
 */
export function toActionPath(path: string): string {
  return path.replace(/\//g, '_').toLowerCase()
}

/**
 * Checks if a handler is a class constructor implementing ActionHandlerClass
 * @param handler The handler to check
 */
export function isActionClass(handler: ActionHandler): handler is new () => ActionHandlerClass {
  if (typeof handler !== 'function' && typeof handler !== 'object') {
    return false
  }

  // Check if it's a class constructor
  if (typeof handler === 'function' && handler.prototype) {
    const prototype = handler.prototype as unknown as { handle?: unknown }
    if (typeof prototype.handle === 'function') {
      return true
    }
  }

  // Check if it's an instance with a handle method
  if (typeof handler === 'object' && handler !== null && 'handle' in handler && typeof (handler as any).handle === 'function') {
    return true
  }

  return false
}

/**
 * Checks if a handler is a route handler function
 * @param handler The handler to check
 */
export function isRouteHandler(handler: ActionHandler): handler is RouteHandler {
  return typeof handler === 'function' && !isActionClass(handler)
}

/**
 * Extracts named parameters from a path pattern
 * @param pattern The path pattern (e.g., '/users/{id}/posts/{postId}')
 */
export function extractParamNames(pattern: string): string[] {
  const matches = pattern.match(/\{([^}]+)\}/g)
  return matches ? matches.map(m => m.slice(1, -1).replace('?', '')) : []
}

/**
 * Creates a regex pattern from a path pattern
 * @param pattern The path pattern
 */
export function createPathRegex(pattern: string): RegExp {
  const regexPattern = pattern.replace(/\{([^}]+)\}/g, '([^/]+)')
  return new RegExp(`^${regexPattern}$`)
}

/**
 * Per-pattern matching data. A route's pattern never changes, so the
 * segment split, param-name extraction, and optional-param count are derived
 * once and cached — turning `matchPath` from "regex + split on every request"
 * into a tight array walk. Only the incoming `path` is processed per call.
 */
interface CompiledSegment {
  isParam: boolean
  paramName: string
  isOptional: boolean
  literal: string
}

interface CompiledPattern {
  isWildcard: boolean
  wildcardBase: string
  segments: CompiledSegment[]
  optionalCount: number
}

const PARAM_SEGMENT_RE = /\{([^}:]+)(?::[^}]+)?(\?)?\}/
const OPTIONAL_SEGMENT_RE = /\{[^}]+\?\}/

const MAX_PATTERN_CACHE = 4096
const compiledPatternCache = new Map<string, CompiledPattern>()
// Cached compiled constraint regexes; `null` marks an invalid pattern so we
// don't re-attempt construction on every request.
const constraintRegexCache = new Map<string, RegExp | null>()

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_PATTERN_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined)
      map.delete(oldest)
  }
  map.set(key, value)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
}

function compilePattern(pattern: string): CompiledPattern {
  const cached = compiledPatternCache.get(pattern)
  if (cached)
    return cached

  const isWildcard = pattern.endsWith('/*') || pattern === '*'
  const normalizedPattern = normalizePath(pattern)
  let optionalCount = 0
  const segments: CompiledSegment[] = normalizedPattern
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      const isOptional = OPTIONAL_SEGMENT_RE.test(seg)
      if (isOptional)
        optionalCount++
      const paramMatch = seg.match(PARAM_SEGMENT_RE)
      return {
        isParam: !!paramMatch,
        paramName: paramMatch ? paramMatch[1].replace('?', '') : '',
        isOptional,
        literal: seg,
      }
    })

  const compiled: CompiledPattern = {
    isWildcard,
    wildcardBase: pattern === '*' ? '' : (pattern.endsWith('/*') ? normalizePath(pattern.slice(0, -2)) : ''),
    segments,
    optionalCount,
  }
  setBounded(compiledPatternCache, pattern, compiled)
  return compiled
}

function getConstraintRegex(constraint: string): RegExp | null {
  const cached = constraintRegexCache.get(constraint)
  if (cached !== undefined)
    return cached
  let regex: RegExp | null
  try {
    // Wrap in non-capturing group so alternation like `a|b` binds inside `^...$`
    regex = new RegExp(`^(?:${constraint})$`)
  }
  catch {
    regex = null
  }
  setBounded(constraintRegexCache, constraint, regex)
  return regex
}

/**
 * Matches a path against a pattern and extracts parameters
 * @param pattern The path pattern (e.g., '/users/{id}')
 * @param path The actual path (e.g., '/users/123')
 * @param params Output parameter object that will contain extracted parameters
 * @param constraints Optional constraints for route parameters
 * @returns Boolean indicating whether the path matches the pattern
 */
export function matchPath(
  pattern: string,
  path: string,
  params: Record<string, string>,
  constraints?: Record<string, string>,
): boolean {
  const compiled = compilePattern(pattern)
  const normalizedPath = normalizePath(path)

  // Wildcard patterns require a segment boundary (`/`), so `/api/*` matches
  // `/api` and `/api/users` but NEVER `/apiv2/users` or `/api-keys`.
  if (compiled.isWildcard) {
    const base = compiled.wildcardBase
    if (base === '' || base === '/') {
      const rest = normalizedPath.startsWith('/') ? normalizedPath.slice(1) : normalizedPath
      params.wildcard = rest ? rest.split('/').map(decodeParam).join('/') : ''
      return true
    }
    if (normalizedPath === base) {
      params.wildcard = ''
      return true
    }
    if (normalizedPath.startsWith(`${base}/`)) {
      const rest = normalizedPath.slice(base.length + 1)
      params.wildcard = rest.split('/').map(decodeParam).join('/')
      return true
    }
    return false
  }

  const patternSegments = compiled.segments
  const pathSegments = normalizedPath.split('/').filter(Boolean)

  // Quick check - if segments don't match (accounting for optional params) then no match
  if (pathSegments.length < patternSegments.length - compiled.optionalCount
    || pathSegments.length > patternSegments.length) {
    return false
  }

  // Fast linear match when there are no middle optional segments, otherwise
  // recursive backtracking supports `/a/{v?}/b` matching `/a/b`
  const matchFrom = (pi: number, si: number): boolean => {
    if (pi === patternSegments.length) {
      return si === pathSegments.length
    }
    const seg = patternSegments[pi]

    if (si < pathSegments.length) {
      const pathSegment = pathSegments[si]
      if (seg.isParam) {
        const decodedSegment = decodeParam(pathSegment)
        let valid = true
        if (constraints && constraints[seg.paramName]) {
          const regex = getConstraintRegex(constraints[seg.paramName])
          if (regex) {
            valid = regex.test(decodedSegment)
          }
          else {
            console.warn(`Invalid constraint regex for parameter ${seg.paramName}: ${constraints[seg.paramName]}`)
          }
        }
        if (valid) {
          const prev = params[seg.paramName]
          params[seg.paramName] = decodedSegment
          if (matchFrom(pi + 1, si + 1)) {
            return true
          }
          if (prev === undefined)
            delete params[seg.paramName]
          else
            params[seg.paramName] = prev
        }
      }
      else if (seg.literal === pathSegment) {
        if (matchFrom(pi + 1, si + 1)) {
          return true
        }
      }
    }

    if (seg.isOptional) {
      return matchFrom(pi + 1, si)
    }

    return false
  }

  return matchFrom(0, 0)
}

/**
 * Joins path segments ensuring proper formatting
 * @param segments Path segments to join
 */
export function joinPaths(...segments: string[]): string {
  return normalizePath(segments.join('/'))
}

/**
 * Validates a route path format
 * @param path The path to validate
 */
export function validatePath(path: string): boolean {
  // Path must start with a slash
  if (!path.startsWith('/')) {
    return false
  }

  // Check for balanced curly braces
  const stack: string[] = []
  for (const char of path) {
    if (char === '{') {
      stack.push(char)
    }
    else if (char === '}') {
      if (stack.length === 0 || stack.pop() !== '{') {
        return false
      }
    }
  }

  return stack.length === 0
}

/**
 * Check if a file exists at the given path
 * @param path The file path to check
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    const file = Bun.file(path)
    return await file.exists()
  }
  catch {
    return false
  }
}

/**
 * Resolve a view name to an actual file path safely contained within `viewsPath`
 * @param viewName The view name (without extension)
 * @param viewsPath The base path for views
 * @param extensions File extensions to try
 */
export async function resolveViewPath(
  viewName: string,
  viewsPath: string,
  extensions: string[],
): Promise<string | null> {
  if (!viewName || viewName.includes('\0')) {
    return null
  }

  const baseDir = resolve(viewsPath)
  let realBaseDir: string | null = null
  const getRealBase = async (): Promise<string> => {
    if (realBaseDir === null) {
      try {
        realBaseDir = await realpath(baseDir)
      }
      catch {
        realBaseDir = baseDir
      }
    }
    return realBaseDir
  }

  const resolveContained = async (candidate: string): Promise<string | null> => {
    const target = resolve(baseDir, candidate)
    if (target !== baseDir && !target.startsWith(baseDir + sep)) {
      return null
    }
    if (!(await fileExists(target))) {
      return null
    }
    // Verify symlink targets stay inside viewsPath
    try {
      const realBase = await getRealBase()
      const realTarget = await realpath(target)
      if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) {
        return null
      }
      return target
    }
    catch {
      return null
    }
  }

  // If viewName already contains an extension, try it directly
  if (extensions.some(ext => viewName.endsWith(ext))) {
    return await resolveContained(viewName)
  }

  // Try each extension
  for (const ext of extensions) {
    const fullPath = await resolveContained(`${viewName}${ext}`)
    if (fullPath) {
      return fullPath
    }
  }

  return null
}

/**
 * Basic HTML template processing - escapes {{ varName }} by default (use {{{ raw }}} for unescaped HTML).
 * Uses single-pass interpolation and opaque placeholders so user data containing `{{...}}`
 * or `$&` can never trigger second-pass template injection or replacement-pattern corruption.
 * @param template The HTML template string
 * @param data The data to inject into the template
 */
export function processHtmlTemplate(template: string, data: Record<string, unknown>): string {
  // Collect rendered loop segments behind unique sentinel tokens so top-level
  // variable interpolation cannot re-evaluate `{{...}}` emitted from user data
  const protectedOutputs: string[] = []
  const sentinelPrefix = `\u0000__BR_TPL_${Math.random().toString(36).slice(2)}_`
  const protect = (rendered: string): string => {
    const idx = protectedOutputs.length
    protectedOutputs.push(rendered)
    return `${sentinelPrefix}${idx}__\u0000`
  }

  // Process conditionals and loops first
  let result = processConditionals(template, data)
  result = processLoops(result, data, protect)

  // Single-pass variable interpolation: matches {{{ raw }}} OR {{ escaped }} in one scan
  // so raw output containing `{{...}}` is NEVER re-scanned by the escaped pass!
  result = result.replace(/\{\{\{([^}]+)\}\}\}|\{\{([^#/{][^}]*)\}\}/g, (match, rawKey, escKey) => {
    if (rawKey !== undefined) {
      const value = getNestedValue(data, rawKey.trim())
      return value !== undefined ? String(value) : match
    }
    const value = getNestedValue(data, escKey.trim())
    return value !== undefined ? escapeHtml(String(value)) : match
  })

  // Restore protected loop outputs using a callback replacer (immune to `$&` / `$1` sequences)
  if (protectedOutputs.length > 0) {
    const escapedPrefix = sentinelPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    result = result.replace(new RegExp(`${escapedPrefix}(\\d+)__\u0000`, 'g'), (_m, idxStr) => {
      return protectedOutputs[Number(idxStr)] ?? ''
    })
  }

  return result
}

/**
 * Process conditional statements in templates
 */
function processConditionals(template: string, data: Record<string, unknown>): string {
  // Match {{#if condition}} content {{/if}} or {{#if condition}} content {{else}} alternative {{/if}}
  return template.replace(
    /\{\{#if ([^}]+)\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}/g,
    (_match, condition, content, alternative = '') => {
      const conditionTrimmed = condition.trim()
      const value = getNestedValue(data, conditionTrimmed)
      // Explicitly check for falsy values (false, undefined, null, 0, "")
      return value ? content : alternative
    },
  )
}

/**
 * Process loop statements in templates using single-pass replacement (immune to
 * second-pass injection and `$&` substitution artifacts)
 */
function processLoops(
  template: string,
  data: Record<string, unknown>,
  protect: (rendered: string) => string,
): string {
  // Match {{#each items}} content {{/each}}
  return template.replace(
    /\{\{#each ([^}]+)\}\}([\s\S]*?)\{\{\/each\}\}/g,
    (_match, arrayKey, content) => {
      const array = getNestedValue(data, arrayKey.trim())
      if (!Array.isArray(array))
        return ''

      const rendered = array.map((item, index) => {
        return content.replace(
          /\{\{\{this\}\}\}|\{\{@index\}\}|\{\{this\}\}|\{\{this\.([^}]+)\}\}/g,
          (token: string, prop?: string) => {
            if (token === '{{@index}}')
              return String(index)
            if (token === '{{{this}}}')
              return String(item)
            if (token === '{{this}}')
              return escapeHtml(String(item))
            if (prop !== undefined) {
              if (!item || typeof item !== 'object')
                return ''
              const value = getNestedValue(item as Record<string, unknown>, prop.trim())
              return value !== undefined ? escapeHtml(String(value)) : ''
            }
            return token
          },
        )
      }).join('')

      return protect(rendered)
    },
  )
}

/**
 * Get a nested own-property value from an object using dot notation
 * @param obj The object to extract value from
 * @param path The path to the value (e.g., 'user.profile.name')
 */
function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  if (!path.includes('.')) {
    if (path === '__proto__' || path === 'constructor' || path === 'prototype') {
      return undefined
    }
    return Object.hasOwn(obj, path) ? obj[path] : undefined
  }
  const parts = path.split('.')
  let current: unknown = obj
  for (let i = 0; i < parts.length; i++) {
    const curr = parts[i]
    if (curr === '__proto__' || curr === 'constructor' || curr === 'prototype') {
      return undefined
    }
    if (current && typeof current === 'object' && Object.hasOwn(current, curr)) {
      current = (current as Record<string, unknown>)[curr]
    }
    else {
      return undefined
    }
  }
  return current
}
