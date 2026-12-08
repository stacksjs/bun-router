/**
 * Development Tools - TypeScript Utilities
 *
 * TypeScript development utilities, type checking, and code generation
 */

import type { EnhancedRequest } from '../types'

const VALID_TS_IDENTIFIER = /^[A-Za-z_$][\w$]*$/

function findBalancedBraceEnd(str: string, startIndex: number): number {
  let depth = 0
  for (let i = startIndex; i < str.length; i++) {
    if (str[i] === '{')
      depth++
    else if (str[i] === '}') {
      depth--
      if (depth === 0)
        return i
    }
  }
  return -1
}

function formatTsPropertyKey(name: string): string {
  return VALID_TS_IDENTIFIER.test(name) ? name : JSON.stringify(name)
}

function sanitizeTsIdentifier(raw: string, fallback = 'Custom'): string {
  const parts = raw
    .replace(/[^A-Za-z0-9_$]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length === 0)
    return fallback
  const joined = parts
    .map(p => p.charAt(0).toUpperCase() + p.slice(1))
    .join('')
  return /^\d/.test(joined) ? `_${joined}` : joined
}

/**
 * Split top-level object literal members by ';', ',' or '\n', respecting nested `{}`, `[]`, `<>`, `()`.
 */
function splitTopLevelMembers(inner: string): string[] {
  const members: string[] = []
  let depthBrace = 0
  let depthBracket = 0
  let depthAngle = 0
  let depthParen = 0
  let quote: string | null = null
  let current = ''

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) {
      current += ch
      if (ch === '\\' && i + 1 < inner.length) {
        current += inner[++i]
      }
      else if (ch === quote) {
        quote = null
      }
      continue
    }

    if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
      continue
    }

    if (ch === '{')
      depthBrace++
    else if (ch === '}' && depthBrace > 0)
      depthBrace--
    else if (ch === '[')
      depthBracket++
    else if (ch === ']' && depthBracket > 0)
      depthBracket--
    else if (ch === '<')
      depthAngle++
    else if (ch === '>' && depthAngle > 0)
      depthAngle--
    else if (ch === '(')
      depthParen++
    else if (ch === ')' && depthParen > 0)
      depthParen--

    if (depthBrace === 0 && depthBracket === 0 && depthAngle === 0 && depthParen === 0 && (ch === ';' || ch === ',' || ch === '\n')) {
      const trimmed = current.trim()
      if (trimmed)
        members.push(trimmed)
      current = ''
      continue
    }

    current += ch
  }

  const tail = current.trim()
  if (tail)
    members.push(tail)

  return members
}

export interface TypeScriptConfig {
  strictMode?: boolean
  generateTypes?: boolean
  validateTypes?: boolean
  outputDir?: string
  includeComments?: boolean
  generateSchemas?: boolean
}

export interface RouteTypeInfo {
  method: string
  pattern: string
  requestType: string
  responseType: string
  paramsType: string
  queryType: string
  bodyType: string
  middlewareTypes: string[]
  handlerSignature: string
}

export interface TypeDefinition {
  name: string
  type: 'interface' | 'type' | 'enum' | 'class'
  definition: string
  imports: string[]
  exports: string[]
  documentation?: string
}

export interface ValidationSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'boolean'
  properties?: Record<string, ValidationSchema>
  items?: ValidationSchema
  required?: string[]
  pattern?: string
  minimum?: number
  maximum?: number
  enum?: any[]
}

/**
 * TypeScript utilities for development
 */
export class TypeScriptUtilities {
  private config: TypeScriptConfig
  private routeTypes = new Map<string, RouteTypeInfo>()
  private typeDefinitions = new Map<string, TypeDefinition>()

  constructor(config: TypeScriptConfig = {}) {
    this.config = {
      strictMode: true,
      generateTypes: true,
      validateTypes: true,
      outputDir: './types',
      includeComments: true,
      generateSchemas: true,
      ...config,
    }
  }

  /**
   * Register route type information
   */
  registerRouteTypes(
    method: string,
    pattern: string,
    options: {
      requestType?: string
      responseType?: string
      paramsType?: string
      queryType?: string
      bodyType?: string
      middlewareTypes?: string[]
      handlerSignature?: string
    } = {},
  ): void {
    const routeKey = `${method.toUpperCase()}:${pattern}`

    const typeInfo: RouteTypeInfo = {
      method: method.toUpperCase(),
      pattern,
      requestType: options.requestType || 'EnhancedRequest',
      responseType: options.responseType || 'Response',
      paramsType: options.paramsType || this.inferParamsType(pattern),
      queryType: options.queryType || 'Record<string, string>',
      bodyType: options.bodyType || 'unknown',
      middlewareTypes: options.middlewareTypes || [],
      handlerSignature: options.handlerSignature || this.generateHandlerSignature(options),
    }

    this.routeTypes.set(routeKey, typeInfo)
  }

  /**
   * Generate TypeScript definitions for all routes
   */
  generateRouteTypes(): string {
    const routes = Array.from(this.routeTypes.values())
    const nameMap = this.assignUniqueRouteTypeNames(routes)
    let output = ''

    // Add imports
    output += this.generateImports()
    output += '\n\n'

    // Generate parameter types
    output += this.generateParamTypes(routes, nameMap)
    output += '\n\n'

    // Generate handler types
    output += this.generateHandlerTypes(routes, nameMap)
    output += '\n\n'

    // Generate route registry type
    output += this.generateRouteRegistryType(routes, nameMap)
    output += '\n\n'

    // Generate utility types
    output += this.generateUtilityTypes()

    return output
  }

  /**
   * Generate validation schemas from TypeScript types
   */
  generateValidationSchemas(): Record<string, ValidationSchema> {
    const schemas: Record<string, ValidationSchema> = {}

    this.routeTypes.forEach((typeInfo, routeKey) => {
      // Generate schema for request body
      if (typeInfo.bodyType && typeInfo.bodyType !== 'unknown') {
        schemas[`${routeKey}_body`] = this.typeToSchema(typeInfo.bodyType)
      }

      // Generate schema for query parameters
      if (typeInfo.queryType && typeInfo.queryType !== 'Record<string, string>') {
        schemas[`${routeKey}_query`] = this.typeToSchema(typeInfo.queryType)
      }

      // Generate schema for route parameters
      if (typeInfo.paramsType && typeInfo.paramsType !== 'Record<string, string>') {
        schemas[`${routeKey}_params`] = this.typeToSchema(typeInfo.paramsType)
      }
    })

    return schemas
  }

  /**
   * Generate OpenAPI schema from route types
   */
  generateOpenAPISchema(): any {
    const routes = Array.from(this.routeTypes.values())
    const openapi = {
      openapi: '3.0.0',
      info: {
        title: 'API Documentation',
        version: '1.0.0',
      },
      paths: {} as Record<string, any>,
      components: {
        schemas: {} as Record<string, any>,
      },
    }

    const usedOperationIds = new Map<string, number>()

    routes.forEach((route) => {
      const path = this.normalizeOpenAPIPath(route.pattern)
      const method = route.method.toLowerCase()

      if (!openapi.paths[path]) {
        openapi.paths[path] = {}
      }

      const baseOpId = `${method}${this.pathToOperationId(path)}`
      const seenCount = (usedOperationIds.get(baseOpId) ?? 0) + 1
      usedOperationIds.set(baseOpId, seenCount)
      const operationId = seenCount === 1 ? baseOpId : `${baseOpId}_${seenCount}`

      const operation: any = {
        summary: `${route.method} ${route.pattern}`,
        operationId,
        responses: {
          200: {
            description: 'Success',
            content: {
              'application/json': {
                schema: this.typeToOpenAPISchema(route.responseType),
              },
            },
          },
        },
      }

      // Add parameters
      const params = this.extractPathParameters(route.pattern)
      if (params.length > 0) {
        operation.parameters = params.map(param => ({
          name: param.name,
          in: 'path',
          required: true,
          schema: { type: param.type === 'number' ? 'integer' : 'string' },
        }))
      }

      // Add request body for POST/PUT/PATCH
      if (['post', 'put', 'patch'].includes(method) && route.bodyType !== 'unknown') {
        operation.requestBody = {
          required: true,
          content: {
            'application/json': {
              schema: this.typeToOpenAPISchema(route.bodyType),
            },
          },
        }
      }

      openapi.paths[path][method] = operation
    })

    return openapi
  }

  /**
   * Validate request against TypeScript types
   */
  validateRequest(req: EnhancedRequest, routeKey: string): {
    valid: boolean
    errors: string[]
    warnings: string[]
  } {
    const typeInfo = this.routeTypes.get(routeKey)
    if (!typeInfo) {
      return { valid: false, errors: ['Route type information not found'], warnings: [] }
    }

    const errors: string[] = []
    const warnings: string[] = []

    // Validate parameters
    if (typeInfo.paramsType !== 'Record<string, string>') {
      const paramErrors = this.validateParams(req, typeInfo.paramsType)
      errors.push(...paramErrors)
    }

    // Validate query parameters
    if (typeInfo.queryType !== 'Record<string, string>') {
      const queryErrors = this.validateQuery(req, typeInfo.queryType)
      errors.push(...queryErrors)
    }

    // Validate request body
    if (typeInfo.bodyType !== 'unknown') {
      const bodyErrors = this.validateBody(req, typeInfo.bodyType)
      errors.push(...bodyErrors)
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    }
  }

  /**
   * Generate type-safe route builder
   */
  generateRouteBuilder(): string {
    const routes = Array.from(this.routeTypes.values())

    let output = `/**
 * Type-safe route builder
 * Generated automatically from route definitions
 */

import type { EnhancedRequest } from '@stacksjs/bun-router'

export class TypeSafeRouteBuilder {
`

    const nameMap = this.assignUniqueRouteTypeNames(routes)
    routes.forEach((route) => {
      const uniqueBase = nameMap.get(route) || this.pathToTypeName(route.pattern)
      const methodName = `${route.method.toLowerCase()}${uniqueBase}`

      output += `  /**
   * ${route.method} ${route.pattern}
   */
  ${methodName}(
    handler: (req: ${route.requestType} & { params: ${route.paramsType} }) => Promise<${route.responseType}>
  ): void {
    // Implementation would register the route with proper typing
  }

`
    })

    output += '}\n'
    return output
  }

  /**
   * Generate middleware type definitions
   */
  generateMiddlewareTypes(): string {
    const middlewareTypes = new Set<string>()

    this.routeTypes.forEach((route) => {
      route.middlewareTypes.forEach(type => middlewareTypes.add(type))
    })

    let output = `/**
 * Middleware type definitions
 */

import type { EnhancedRequest } from '@stacksjs/bun-router'

export type MiddlewareFunction<T = any> = (
  req: EnhancedRequest,
  next: () => Promise<Response>
) => Promise<Response>

export type MiddlewareWithConfig<T> = (config: T) => MiddlewareFunction

`

    const emittedNames = new Set<string>()
    middlewareTypes.forEach((type) => {
      const sanitized = sanitizeTsIdentifier(type, 'Custom')
      const baseName = sanitized.endsWith('Middleware') ? sanitized : `${sanitized}Middleware`
      let finalName = baseName
      let suffix = 2
      while (emittedNames.has(finalName)) {
        finalName = `${baseName}_${suffix++}`
      }
      emittedNames.add(finalName)
      output += `export type ${finalName} = MiddlewareFunction\n`
    })

    return output
  }

  /**
   * Get route type information
   */
  getRouteTypes(): RouteTypeInfo[] {
    return Array.from(this.routeTypes.values())
  }

  /**
   * Get type definition
   */
  getTypeDefinition(name: string): TypeDefinition | undefined {
    return this.typeDefinitions.get(name)
  }

  /**
   * Register custom type definition
   */
  registerTypeDefinition(definition: TypeDefinition): void {
    this.typeDefinitions.set(definition.name, definition)
  }

  /**
   * Clear all type information
   */
  clear(): void {
    this.routeTypes.clear()
    this.typeDefinitions.clear()
  }

  /**
   * Infer parameter types from route pattern
   */
  private inferParamsType(pattern: string): string {
    const params = this.extractPathParameters(pattern)

    if (params.length === 0) {
      return 'Record<string, never>'
    }

    const properties = params.map((param) => {
      const type = param.type === 'number' ? 'number' : 'string'
      const key = formatTsPropertyKey(param.name)
      const opt = param.optional ? '?' : ''
      return `  ${key}${opt}: ${type}`
    }).join('\n')

    return `{\n${properties}\n}`
  }

  /**
   * Extract path parameters from pattern (supports balanced `{id:[0-9]{1,5}}`, `{id?}`, `:id`, `:id?`)
   */
  private extractPathParameters(pattern: string): Array<{ name: string, type: string, optional: boolean }> {
    const params: Array<{ name: string, type: string, optional: boolean }> = []
    let i = 0

    while (i < pattern.length) {
      if (pattern[i] === '{') {
        const end = findBalancedBraceEnd(pattern, i)
        if (end !== -1) {
          const paramDef = pattern.slice(i + 1, end)
          const colonIdx = paramDef.indexOf(':')
          const rawName = (colonIdx === -1 ? paramDef : paramDef.slice(0, colonIdx)).trim()
          const constraint = colonIdx === -1 ? undefined : paramDef.slice(colonIdx + 1).trim()
          const optional = rawName.endsWith('?')
          const name = optional ? rawName.slice(0, -1).trim() : rawName

          if (name) {
            params.push({
              name,
              type: this.inferParamType(constraint),
              optional,
            })
          }
          i = end + 1
          continue
        }
      }
      else if (pattern[i] === ':' && (i === 0 || pattern[i - 1] === '/')) {
        let j = i + 1
        while (j < pattern.length && /[a-zA-Z0-9_-]/.test(pattern[j])) {
          j++
        }
        const name = pattern.slice(i + 1, j)
        const optional = pattern[j] === '?'
        if (name) {
          params.push({
            name,
            type: 'string',
            optional,
          })
          i = optional ? j + 1 : j
          continue
        }
      }
      i++
    }

    return params
  }

  /**
   * Normalize a route pattern to OpenAPI `{param}` syntax.
   */
  private normalizeOpenAPIPath(pattern: string): string {
    let result = ''
    let i = 0
    while (i < pattern.length) {
      if (pattern[i] === '{') {
        const end = findBalancedBraceEnd(pattern, i)
        if (end !== -1) {
          const inner = pattern.slice(i + 1, end)
          const colonIdx = inner.indexOf(':')
          const rawName = (colonIdx === -1 ? inner : inner.slice(0, colonIdx)).trim()
          const name = rawName.endsWith('?') ? rawName.slice(0, -1).trim() : rawName
          result += `{${name}}`
          i = end + 1
          continue
        }
      }
      else if (pattern[i] === ':' && (i === 0 || pattern[i - 1] === '/')) {
        let j = i + 1
        while (j < pattern.length && /[a-zA-Z0-9_-]/.test(pattern[j])) {
          j++
        }
        if (j > i + 1) {
          const name = pattern.slice(i + 1, j)
          const optional = pattern[j] === '?'
          result += `{${name}}`
          i = optional ? j + 1 : j
          continue
        }
      }
      result += pattern[i]
      i++
    }
    return result
  }

  /**
   * Infer parameter type from constraint
   */
  private inferParamType(constraint?: string): string {
    if (!constraint)
      return 'string'

    if (constraint.includes('number') || constraint.includes('int') || constraint.includes('\\d') || constraint.includes('[0-9]'))
      return 'number'
    if (constraint.includes('uuid'))
      return 'string'
    if (constraint.includes('slug'))
      return 'string'

    return 'string'
  }

  /**
   * Generate handler signature
   */
  private generateHandlerSignature(options: any): string {
    const requestType = options.requestType || 'EnhancedRequest'
    const responseType = options.responseType || 'Response'
    const paramsType = options.paramsType || 'Record<string, string>'

    // pickier mis-parses the embedded `req:` token in this template literal
    // as a real unused function parameter — disable on the next line so a
    // pre-existing rule false positive doesn't block CI.
    // eslint-disable-next-line pickier/no-unused-vars
    return `(req: ${requestType} & { params: ${paramsType} }) => Promise<${responseType}>`
  }

  /**
   * Generate imports section
   */
  private generateImports(): string {
    return `import type { EnhancedRequest } from '@stacksjs/bun-router'

// Generated route types`
  }

  /**
   * Assign collision-free PascalCase base names for each route (e.g. `/users/{id}` vs `/users/id`).
   */
  private assignUniqueRouteTypeNames(routes: RouteTypeInfo[]): Map<RouteTypeInfo, string> {
    const map = new Map<RouteTypeInfo, string>()
    const usedPerMethod = new Map<string, number>()

    for (const route of routes) {
      const base = this.pathToTypeName(route.pattern)
      const dedupeKey = `${route.method}:${base}`
      const count = (usedPerMethod.get(dedupeKey) ?? 0) + 1
      usedPerMethod.set(dedupeKey, count)
      map.set(route, count === 1 ? base : `${base}_${count}`)
    }

    return map
  }

  /**
   * Generate parameter types
   */
  private generateParamTypes(routes: RouteTypeInfo[], nameMap: Map<RouteTypeInfo, string>): string {
    let output = '// Route parameter types\n'

    routes.forEach((route) => {
      if (route.paramsType.startsWith('{')) {
        const base = nameMap.get(route) || this.pathToTypeName(route.pattern)
        const typeName = `${route.method}${base}Params`
        output += `export interface ${typeName} ${route.paramsType}\n\n`
      }
    })

    return output
  }

  /**
   * Generate handler types
   */
  private generateHandlerTypes(routes: RouteTypeInfo[], nameMap: Map<RouteTypeInfo, string>): string {
    let output = '// Route handler types\n'

    routes.forEach((route) => {
      const base = nameMap.get(route) || this.pathToTypeName(route.pattern)
      const handlerName = `${route.method}${base}Handler`
      output += `export type ${handlerName} = ${route.handlerSignature}\n\n`
    })

    return output
  }

  /**
   * Generate route registry type
   */
  private generateRouteRegistryType(routes: RouteTypeInfo[], nameMap: Map<RouteTypeInfo, string>): string {
    let output = '// Route registry type\nexport interface RouteRegistry {\n'

    routes.forEach((route) => {
      const key = JSON.stringify(`${route.method} ${route.pattern}`)
      const base = nameMap.get(route) || this.pathToTypeName(route.pattern)
      const handlerType = `${route.method}${base}Handler`
      output += `  ${key}: ${handlerType}\n`
    })

    output += '}\n'
    return output
  }

  /**
   * Generate utility types
   */
  private generateUtilityTypes(): string {
    return `// Utility types
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD'

export type RoutePattern = keyof RouteRegistry

export type HandlerForRoute<T extends RoutePattern> = RouteRegistry[T]

export type ExtractParams<T extends string> =
  T extends \`\${string}{\${infer Param}}\${infer Rest}\`
    ? { [K in Param]: string } & ExtractParams<Rest>
    : {}

export type TypedRequest<T extends RoutePattern> = EnhancedRequest & {
  params: ExtractParams<T>
}
`
  }

  /**
   * Convert path to valid PascalCase type name (handles `/` as `Root` and leading digits)
   */
  private pathToTypeName(path: string): string {
    const parts = path
      .replace(/[{}]/g, '')
      .replace(/[^a-z0-9]/gi, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .split('_')
      .filter(Boolean)

    if (parts.length === 0) {
      return 'Root'
    }

    const name = parts
      .map(part => part.charAt(0).toUpperCase() + part.slice(1))
      .join('')

    return /^\d/.test(name) ? `Route${name}` : name
  }

  /**
   * Convert path to method name
   */
  private pathToMethodName(path: string): string {
    const typeName = this.pathToTypeName(path)
    return typeName.charAt(0).toLowerCase() + typeName.slice(1)
  }

  /**
   * Convert path to operation ID
   */
  private pathToOperationId(path: string): string {
    return this.pathToTypeName(path)
  }

  /**
   * Convert TypeScript type expression to ValidationSchema (supports nested object literals, arrays, primitives)
   */
  private typeToSchema(rawType: string): ValidationSchema {
    const type = rawType.trim()

    // Object literal type: { id: number; user: { name: string; age: number }; 'user-id'?: string }
    if (type.startsWith('{') && type.endsWith('}')) {
      const inner = type.slice(1, -1).trim()
      const properties: Record<string, ValidationSchema> = {}
      const required: string[] = []

      if (inner.length > 0) {
        const entries = splitTopLevelMembers(inner)
        for (const entry of entries) {
          const match = /^(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$-]*))(\?)?\s*:\s*([\s\S]+)$/.exec(entry)
          if (match) {
            const propName = match[1] ?? match[2] ?? match[3]
            const optionalMark = match[4]
            const propType = match[5].trim()
            properties[propName] = this.typeToSchema(propType)
            if (!optionalMark) {
              required.push(propName)
            }
          }
        }
      }

      return {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
      }
    }

    // Array shorthand: T[] or Array<T>
    if (type.endsWith('[]')) {
      return { type: 'array', items: this.typeToSchema(type.slice(0, -2)) }
    }
    const arrayMatch = /^Array<([\s\S]+)>$/.exec(type)
    if (arrayMatch) {
      return { type: 'array', items: this.typeToSchema(arrayMatch[1]) }
    }

    // Exact primitives
    if (type === 'string') {
      return { type: 'string' }
    }
    if (type === 'number' || type === 'bigint') {
      return { type: 'number' }
    }
    if (type === 'boolean') {
      return { type: 'boolean' }
    }

    return { type: 'object' }
  }

  /**
   * Convert TypeScript type to OpenAPI schema
   */
  private typeToOpenAPISchema(type: string): any {
    return this.typeToSchema(type)
  }

  private validateValueAgainstSchema(
    value: unknown,
    schema: ValidationSchema,
    fieldPath: string,
    coerceStrings: boolean,
  ): string[] {
    const errors: string[] = []

    if (schema.type === 'number') {
      const isNum = (typeof value === 'number' && Number.isFinite(value))
        || (coerceStrings && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
      if (!isNum) {
        errors.push(`Invalid ${fieldPath}: expected finite number`)
      }
      return errors
    }

    if (schema.type === 'boolean') {
      const isBool = typeof value === 'boolean'
        || (coerceStrings && (value === 'true' || value === 'false'))
      if (!isBool) {
        errors.push(`Invalid ${fieldPath}: expected boolean`)
      }
      return errors
    }

    if (schema.type === 'string') {
      if (typeof value !== 'string') {
        errors.push(`Invalid ${fieldPath}: expected string`)
      }
      return errors
    }

    if (schema.type === 'array') {
      if (!Array.isArray(value)) {
        errors.push(`Invalid ${fieldPath}: expected array`)
        return errors
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          errors.push(...this.validateValueAgainstSchema(value[i], schema.items, `${fieldPath}[${i}]`, coerceStrings))
        }
      }
      return errors
    }

    if (schema.type === 'object') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`Invalid ${fieldPath}: expected object`)
        return errors
      }
      if (!schema.properties) {
        return errors
      }

      const obj = value as Record<string, unknown>
      for (const reqKey of schema.required ?? []) {
        const val = Object.hasOwn(obj, reqKey) ? obj[reqKey] : undefined
        if (val === undefined || val === null || val === '') {
          errors.push(`Missing required ${fieldPath} field: ${reqKey}`)
        }
      }

      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(obj, key))
          continue
        const val = obj[key]
        if (val === undefined)
          continue
        errors.push(...this.validateValueAgainstSchema(val, propSchema, `${fieldPath} field "${key}"`, coerceStrings))
      }
    }

    return errors
  }

  private validateAgainstSchema(
    data: Record<string, any> | undefined,
    expectedType: string,
    location: string,
    coerceStrings = false,
  ): string[] {
    const schema = this.typeToSchema(expectedType)
    if (schema.type !== 'object' || !schema.properties) {
      if (data === undefined)
        return []
      return this.validateValueAgainstSchema(data, schema, location, coerceStrings)
    }

    const obj = data && typeof data === 'object' ? data : {}
    return this.validateValueAgainstSchema(obj, schema, location, coerceStrings)
  }

  /**
   * Validate request parameters
   */
  private validateParams(req: EnhancedRequest, expectedType: string): string[] {
    return this.validateAgainstSchema((req as any).params, expectedType, 'param', true)
  }

  /**
   * Validate query parameters
   */
  private validateQuery(req: EnhancedRequest, expectedType: string): string[] {
    let queryObj: Record<string, string> = {}
    try {
      queryObj = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams.entries())
    }
    catch {
      queryObj = (req as any).query || {}
    }
    return this.validateAgainstSchema(queryObj, expectedType, 'query', true)
  }

  /**
   * Validate request body (rejects unparsed ReadableStream bodies instead of silently passing)
   */
  private validateBody(req: EnhancedRequest, expectedType: string): string[] {
    if ((req as any).jsonBody !== undefined) {
      return this.validateAgainstSchema((req as any).jsonBody, expectedType, 'body', false)
    }

    if (req.body instanceof ReadableStream) {
      return ['Request body has not been parsed (received ReadableStream); parse JSON body before validating']
    }

    if (req.body && typeof req.body === 'object') {
      return this.validateAgainstSchema(req.body as Record<string, any>, expectedType, 'body', false)
    }

    const schema = this.typeToSchema(expectedType)
    if (schema.required && schema.required.length > 0) {
      return this.validateAgainstSchema({}, expectedType, 'body', false)
    }

    return []
  }
}

/**
 * Global TypeScript utilities instance
 */
let globalTsUtils: TypeScriptUtilities | null = null

/**
 * Initialize global TypeScript utilities
 */
export function initializeTypeScriptUtilities(config?: TypeScriptConfig): TypeScriptUtilities {
  globalTsUtils = new TypeScriptUtilities(config)
  return globalTsUtils
}

/**
 * Get global TypeScript utilities
 */
export function getTypeScriptUtilities(): TypeScriptUtilities | null {
  return globalTsUtils
}

/**
 * TypeScript development helpers
 */
export const TypeScriptHelpers = {
  /**
   * Generate types for current routes
   */
  generateTypes: (): string => {
    const tsUtils = getTypeScriptUtilities()
    if (!tsUtils) {
      throw new Error('TypeScript utilities not initialized')
    }
    return tsUtils.generateRouteTypes()
  },

  /**
   * Generate validation schemas
   */
  generateSchemas: (): Record<string, ValidationSchema> => {
    const tsUtils = getTypeScriptUtilities()
    if (!tsUtils) {
      throw new Error('TypeScript utilities not initialized')
    }
    return tsUtils.generateValidationSchemas()
  },

  /**
   * Generate OpenAPI documentation
   */
  generateOpenAPI: (): any => {
    const tsUtils = getTypeScriptUtilities()
    if (!tsUtils) {
      throw new Error('TypeScript utilities not initialized')
    }
    return tsUtils.generateOpenAPISchema()
  },

  /**
   * Validate request types
   */
  validateRequest: (req: EnhancedRequest, routeKey: string): { valid: boolean, errors: string[], warnings: string[] } => {
    const tsUtils = getTypeScriptUtilities()
    if (!tsUtils) {
      return { valid: true, errors: [], warnings: ['TypeScript utilities not initialized'] }
    }
    return tsUtils.validateRequest(req, routeKey)
  },
}
