import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { chalk } from './colors'

const VALID_OPENAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace'])
const ALL_OPENAPI_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head']

/**
 * Normalize Bun Router path syntax (:id, {id:[0-9]{1,5}}, {id?}) to valid OpenAPI 3.0 `{id}` templates.
 * Handles nested quantifier braces like `{id:[0-9]{1,5}}` and preserves Google-style RPC verbs like `/users:export`.
 */
export function normalizeOpenAPIPath(routePath: string): string {
  // 1. Balanced-brace pass for `{name}`, `{name?}`, `{name:[0-9]{1,5}}`
  let result = ''
  let i = 0
  while (i < routePath.length) {
    if (routePath[i] === '{') {
      let depth = 1
      let j = i + 1
      while (j < routePath.length && depth > 0) {
        if (routePath[j] === '{')
          depth++
        else if (routePath[j] === '}')
          depth--
        j++
      }
      if (depth === 0) {
        const inner = routePath.slice(i + 1, j - 1)
        const colonIdx = inner.indexOf(':')
        const rawName = (colonIdx !== -1 ? inner.slice(0, colonIdx) : inner).replace(/\?$/, '').trim()
        result += rawName ? `{${rawName}}` : routePath.slice(i, j)
        i = j
        continue
      }
    }
    result += routePath[i]
    i++
  }

  // 2. Only convert `:param` when preceded by start-of-string or `/` (preserves `/users:export`)
  return result.replace(/(^|\/):([a-zA-Z_]\w*)(?:\?)?(?=\/|$)/g, '$1{$2}')
}

const KNOWN_SECURITY_SCHEMES: Record<string, any> = {
  BearerAuth: {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
  },
  ApiKeyAuth: {
    type: 'apiKey',
    in: 'header',
    name: 'X-API-Key',
  },
  BasicAuth: {
    type: 'http',
    scheme: 'basic',
  },
}

/**
 * Options for the openapi command
 */
export interface OpenAPIOptions {
  output?: string
  title?: string
  version?: string
  apiVersion?: string
  description?: string
  basePath?: string
  servers?: string
  tags?: boolean
  security?: boolean
}

/**
 * Build OpenAPI 3.0.3 document from an array of route definitions (pure helper for CLI & tests)
 */
export function buildOpenAPIDocument(routes: any[], options: OpenAPIOptions = {}): any {
  const apiRoutes = routes.filter((route: any) => {
    return route.type === 'api' || String(route.path || '').startsWith('/api')
  })

  const openapi: any = {
    openapi: '3.0.3',
    info: {
      title: options.title || 'API Documentation',
      version: options.apiVersion || (typeof options.version === 'string' ? options.version : '1.0.0'),
      description: options.description || 'Generated API documentation',
    },
    servers: generateServers(options),
    paths: {},
    components: {
      schemas: {},
      securitySchemes: {},
    },
    tags: [],
  }

  const uniqueTags = new Set<string>()
  const usedOperationIds = new Set<string>()

  const makeUniqueOperationId = (base: string): string => {
    let candidate = base
    let suffix = 2
    while (usedOperationIds.has(candidate)) {
      candidate = `${base}_${suffix++}`
    }
    usedOperationIds.add(candidate)
    return candidate
  }

  for (const route of apiRoutes) {
    const normalizedPath = normalizeOpenAPIPath(route.path)
    const pathItem: any = openapi.paths[normalizedPath] || {}

    const rawMethod = String(route.method || 'get').toLowerCase()
    const methods = (rawMethod === 'any' || rawMethod === 'all')
      ? ALL_OPENAPI_METHODS
      : VALID_OPENAPI_METHODS.has(rawMethod)
        ? [rawMethod]
        : []

    if (methods.length === 0)
      continue

    let tag = ''
    if (options.tags !== false) {
      tag = route.tag || extractTagFromPath(normalizedPath)
      uniqueTags.add(tag)
    }

    for (const method of methods) {
      const baseOpId = route.name && methods.length === 1
        ? route.name
        : generateOperationId(method, normalizedPath)

      const securityItems = (options.security !== false && route.middleware)
        ? extractSecurityFromMiddleware(route.middleware)
        : []

      const operation: any = {
        summary: route.summary || `${method.toUpperCase()} ${normalizedPath}`,
        description: route.description || '',
        operationId: makeUniqueOperationId(baseOpId),
        parameters: generateParameters({ ...route, path: normalizedPath, originalPath: route.path }),
        responses: generateResponses(route, securityItems.length > 0),
      }

      if (tag) {
        operation.tags = [tag]
      }

      if (['post', 'put', 'patch'].includes(method)) {
        operation.requestBody = generateRequestBody(route)
      }

      if (securityItems.length > 0) {
        operation.security = securityItems
        for (const item of securityItems) {
          for (const schemeName of Object.keys(item)) {
            if (!openapi.components.securitySchemes[schemeName]) {
              openapi.components.securitySchemes[schemeName] = KNOWN_SECURITY_SCHEMES[schemeName] || {
                type: 'http',
                scheme: 'bearer',
              }
            }
          }
        }
      }

      pathItem[method] = operation
    }

    openapi.paths[normalizedPath] = pathItem
  }

  if (options.tags !== false) {
    openapi.tags = Array.from(uniqueTags).map(tag => ({
      name: tag,
      description: `Operations related to ${tag}`,
    }))
  }

  return openapi
}

/**
 * Generate OpenAPI specification for API routes
 */
export async function generateOpenAPISpec(options: OpenAPIOptions): Promise<void> {
  try {
    // Try to load router instance from the application (cache-busted)
    const routesFile = `${process.cwd()}/routes/index.ts`
    const { router } = await import(`${pathToFileURL(routesFile).href}?t=${Date.now()}`)

    if (!router) {
      console.error(chalk.red(`Could not find router instance in ${routesFile}.`))
      process.exit(1)
    }

    const routes = (router as any).routes || []

    if (routes.length === 0) {
      console.log(chalk.yellow('No routes defined. Creating empty OpenAPI specification.'))
    }

    const openapi = buildOpenAPIDocument(routes, options)

    // Write the OpenAPI spec to the output file (ensure parent directory exists)
    const outputPath = options.output || 'openapi.json'
    await fs.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true })
    await fs.writeFile(outputPath, JSON.stringify(openapi, null, 2))
    console.log(chalk.green(`✨ OpenAPI specification generated at ${outputPath}`))
    console.log(chalk.blue(`Import this file into Postman, Swagger UI, or other API tools to explore your API.`))
  }
  catch (error: any) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      console.error(chalk.red(`Routes file not found at ${process.cwd()}/routes/index.ts`))
      console.error(chalk.yellow('Make sure your routes are defined and exported as "router" in routes/index.ts'))
    }
    else {
      console.error(chalk.red(`Error generating OpenAPI specification: ${error.message}`))
    }
    throw error
  }
}

/**
 * Generate server objects for OpenAPI spec
 */
function generateServers(options: OpenAPIOptions): any[] {
  const servers = []

  // Add servers from options (filter out empty segments from trailing commas)
  if (options.servers) {
    const serverUrls = options.servers.split(',').map((url: string) => url.trim()).filter(Boolean)
    for (const url of serverUrls) {
      servers.push({
        url,
        description: `Server ${servers.length + 1}`,
      })
    }
  }

  // If no servers provided, add default
  if (servers.length === 0) {
    servers.push({
      url: options.basePath || '/',
      description: 'Default server',
    })
  }

  return servers
}

/**
 * Extract tag from route path
 */
function extractTagFromPath(path: string): string {
  // Extract first meaningful segment from path
  const segments = path.split('/').filter(Boolean)
  if (segments.length > 0) {
    // If first segment is 'api', use second segment
    if (segments[0].toLowerCase() === 'api' && segments.length > 1) {
      return segments[1]
    }
    return segments[0]
  }
  return 'default'
}

/**
 * Generate a camelCase operation ID from method and path
 */
function generateOperationId(method: string, path: string): string {
  const pathWithoutParams = path.replace(/\{([^}]+)\}/g, '_$1')
  const segments = pathWithoutParams.split('/').filter(Boolean)

  if (segments.length === 0) {
    return method.toLowerCase()
  }

  let operationId = method.toLowerCase()

  for (const segment of segments) {
    operationId += segment.charAt(0).toUpperCase() + segment.slice(1)
  }

  return operationId
}

/**
 * Generate OpenAPI parameters from route path
 */
function generateParameters(route: any): any[] {
  const parameters = []

  // Path parameters
  const pathParams = route.path.match(/\{([^}]+)\}/g)
  if (pathParams) {
    for (const param of pathParams) {
      const paramName = param.slice(1, -1)
      parameters.push({
        name: paramName,
        in: 'path',
        required: true,
        schema: {
          type: 'string',
        },
        description: `Path parameter: ${paramName}`,
      })
    }
  }

  // Add query parameters if defined in the route
  if (route.params && route.params.query) {
    for (const [name, schema] of Object.entries(route.params.query)) {
      parameters.push({
        name,
        in: 'query',
        schema: mapSchemaType(schema as any),
        required: (schema as any).required === true,
        description: (schema as any).description || `Query parameter: ${name}`,
      })
    }
  }

  return parameters
}

/**
 * Map schema type to OpenAPI schema
 */
function mapSchemaType(schema: any): any {
  if (!schema || typeof schema !== 'object') {
    return { type: 'string' }
  }

  const openApiSchema: any = {}

  if (schema.type) {
    openApiSchema.type = schema.type
  }

  if (schema.format) {
    openApiSchema.format = schema.format
  }

  if (schema.enum) {
    openApiSchema.enum = schema.enum
  }

  if (schema.default !== undefined) {
    openApiSchema.default = schema.default
  }

  return openApiSchema
}

/**
 * Generate responses object for OpenAPI
 */
function generateResponses(route: any, hasSecurity: boolean = false): any {
  const responses: any = {
    200: {
      description: 'Successful response',
      content: {
        'application/json': {
          schema: {},
        },
      },
    },
  }

  responses['400'] = {
    description: 'Bad request',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            error: { type: 'string' },
          },
        },
      },
    },
  }

  // Only emit 401 Unauthorized on routes that actually require authentication
  if (hasSecurity) {
    responses['401'] = {
      description: 'Unauthorized',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    }
  }

  responses['404'] = {
    description: 'Not found',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            error: { type: 'string' },
          },
        },
      },
    },
  }

  responses['500'] = {
    description: 'Server error',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            error: { type: 'string' },
          },
        },
      },
    },
  }

  // Add custom responses from route if available
  if (route.responses) {
    for (const [status, response] of Object.entries(route.responses)) {
      responses[status] = {
        description: (response as any).description || `Response with status ${status}`,
        content: {
          'application/json': {
            schema: (response as any).schema || {},
          },
        },
      }
    }
  }

  return responses
}

/**
 * Generate request body object for OpenAPI
 */
function generateRequestBody(route: any): any {
  // Default empty request body
  const requestBody: any = {
    required: true,
    content: {
      'application/json': {
        schema: {
          type: 'object',
        },
      },
    },
  }

  // Add schema from route if available
  if (route.params && route.params.body) {
    requestBody.content['application/json'].schema = route.params.body
  }

  return requestBody
}

/**
 * Extract security requirements from middleware
 */
function extractSecurityFromMiddleware(middleware: any[]): any[] {
  const securityItems: any[] = []
  const seen = new Set<string>()

  const addScheme = (schemeName: string): void => {
    if (!seen.has(schemeName)) {
      seen.add(schemeName)
      securityItems.push({ [schemeName]: [] })
    }
  }

  for (const mw of middleware) {
    const rawName = typeof mw === 'string'
      ? mw
      : (typeof mw === 'function' ? mw.name : mw?.constructor?.name)
    if (!rawName)
      continue

    const lower = rawName.toLowerCase()
    if (lower.includes('auth') || lower.includes('jwt') || lower.includes('bearer') || lower.includes('apikey')) {
      if (lower.includes('jwt') || lower.includes('bearer')) {
        addScheme('BearerAuth')
      }
      else if (lower.includes('apikey') || lower.includes('api_key')) {
        addScheme('ApiKeyAuth')
      }
      else if (lower.includes('basic')) {
        addScheme('BasicAuth')
      }
      else {
        addScheme(rawName === 'Auth' ? 'BearerAuth' : rawName)
      }
    }
  }

  return securityItems
}
