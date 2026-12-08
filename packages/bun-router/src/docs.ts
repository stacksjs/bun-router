import { dirname, join, resolve, sep } from 'node:path'
import fs from 'node:fs/promises'
import process from 'node:process'

interface DocsOptions {
  verbose?: boolean
  output?: string
  groupBy?: 'path' | 'method' | 'tag'
  includeExamples?: boolean
}

interface RouteDoc {
  path: string
  method: string
  description?: string
  params?: { [key: string]: string }
  query?: { [key: string]: string }
  body?: { [key: string]: string }
  responses?: { [key: string]: string }
  middleware?: string[]
  tags?: string[]
  examples?: {
    request?: string
    response?: string
  }[]
  deprecated?: boolean
  security?: string[]
}

function escapeMarkdownCell(value: string): string {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * Extracts route parameters from a path
 * @example "/users/{id}" -> { id: "string" }
 * @example "/users/:id" -> { id: "string" }
 */
export function extractRouteParams(path: string): { [key: string]: string } {
  const params: { [key: string]: string } = {}
  const braceMatches = path.match(/\{([^}]+)\}/g)

  if (braceMatches) {
    braceMatches.forEach((match) => {
      const param = match.slice(1, -1)
      const [rawName, type] = param.split(':')
      const name = rawName.replace(/\?$/, '')
      params[name] = type || 'string'
    })
  }

  const withoutBraces = path.replace(/\{[^}]+\}/g, '')
  const colonMatches = withoutBraces.matchAll(/(?:^|\/):([a-zA-Z_]\w*)/g)
  for (const match of colonMatches) {
    const name = match[1]
    if (!(name in params)) {
      params[name] = 'string'
    }
  }

  return params
}

/**
 * Linear-time JSDoc block parser (no super-linear regex backtracking).
 * Strips leading `*` markers, supports multi-line tags, and flushes standalone request examples.
 */
export function parseActionJSDoc(source: string): Partial<RouteDoc> {
  const startIdx = source.indexOf('/**')
  if (startIdx === -1)
    return {}
  const endIdx = source.indexOf('*/', startIdx + 3)
  if (endIdx === -1)
    return {}

  const rawLines = source.slice(startIdx + 3, endIdx).split(/\r?\n/)
  const lines = rawLines.map(line => line.replace(/^\s*\*\s?/, ''))

  let description = ''
  const params: { [key: string]: string } = {}
  const query: { [key: string]: string } = {}
  const body: { [key: string]: string } = {}
  const responses: { [key: string]: string } = {}
  const examples: { request?: string, response?: string }[] = []
  const tags: string[] = []
  const security: string[] = []
  let deprecated = false

  let currentExample: { request?: string, response?: string } = {}
  let i = 0

  const flushExample = (): void => {
    if (currentExample.request !== undefined || currentExample.response !== undefined) {
      examples.push(currentExample)
      currentExample = {}
    }
  }

  const collectContinuation = (initial: string): string => {
    const parts = [initial]
    while (i + 1 < lines.length && !lines[i + 1].trimStart().startsWith('@')) {
      i++
      parts.push(lines[i].trim())
    }
    return parts.filter(Boolean).join(' ').trim()
  }

  for (; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed.startsWith('@'))
      continue

    if (trimmed.startsWith('@deprecated')) {
      deprecated = true
      continue
    }

    if (trimmed.startsWith('@description')) {
      const rest = trimmed.slice('@description'.length).trim()
      description = collectContinuation(rest)
      continue
    }

    const tagMatch = /^@tags?\s+(.+)$/.exec(trimmed)
    if (tagMatch) {
      tags.push(...tagMatch[1].split(/\s*,\s*/).filter(Boolean))
      continue
    }

    const secMatch = /^@security\s+(.+)$/.exec(trimmed)
    if (secMatch) {
      security.push(secMatch[1].trim())
      continue
    }

    const paramMatch = /^@param\s+\{([^}]+)\}\s+([\w.]+)\s*(.*)$/.exec(trimmed)
    if (paramMatch) {
      const [, type, name, firstDesc] = paramMatch
      const cleanDesc = collectContinuation(firstDesc)
      const formatted = cleanDesc ? `${type} - ${cleanDesc}` : type
      if (name.startsWith('query.')) {
        query[name.slice(6)] = formatted
      }
      else if (name.startsWith('body.')) {
        body[name.slice(5)] = formatted
      }
      else {
        params[name] = formatted
      }
      continue
    }

    const respMatch = /^@response\s+\{(\d+)\}\s*(.*)$/.exec(trimmed)
    if (respMatch) {
      const [, code, firstDesc] = respMatch
      responses[code] = collectContinuation(firstDesc)
      continue
    }

    const exMatch = /^@example\s+(request|response)\b/.exec(trimmed)
    if (exMatch) {
      const exType = exMatch[1]
      // Advance to opening ``` fence
      let j = i + 1
      while (j < lines.length && lines[j].trim() === '') j++
      if (j < lines.length && lines[j].trim().startsWith('```')) {
        const blockLines: string[] = []
        j++
        while (j < lines.length && !lines[j].trim().startsWith('```')) {
          blockLines.push(lines[j])
          j++
        }
        i = j
        const content = blockLines.join('\n').trim()
        if (exType === 'request') {
          if (currentExample.request !== undefined) {
            flushExample()
          }
          currentExample.request = content
        }
        else {
          currentExample.response = content
          flushExample()
        }
      }
    }
  }

  flushExample()

  return {
    ...(description ? { description } : {}),
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...(Object.keys(query).length > 0 ? { query } : {}),
    ...(Object.keys(body).length > 0 ? { body } : {}),
    ...(Object.keys(responses).length > 0 ? { responses } : {}),
    ...(examples.length > 0 ? { examples } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(security.length > 0 ? { security } : {}),
    ...(deprecated ? { deprecated } : {}),
  }
}

/**
 * Attempts to load JSDoc comments from an action handler file (with canonical path containment)
 */
async function loadActionDocs(handlerPath: string): Promise<Partial<RouteDoc>> {
  try {
    const actionsRoot = resolve(process.cwd(), 'src/actions')
    const normalized = handlerPath.replace(/\.ts$/, '')
    const candidates = [
      resolve(actionsRoot, `${normalized}.ts`),
      resolve(actionsRoot, `${normalized.replace(/\//g, '_').toLowerCase()}.ts`),
    ]

    for (const candidate of candidates) {
      if (!candidate.startsWith(actionsRoot + sep)) {
        continue
      }
      const file = Bun.file(candidate)
      if (await file.exists()) {
        const source = await file.text()
        return parseActionJSDoc(source)
      }
    }

    return {}
  }
  catch (error) {
    if (error instanceof Error) {
      console.warn(`Failed to load docs for ${handlerPath}:`, error.message)
    }
    return {}
  }
}

/**
 * Generates markdown documentation for routes
 */
function generateMarkdown(routes: RouteDoc[], options: DocsOptions): string {
  let markdown = '# API Reference\n\n'

  // Add table of contents
  markdown += '## Table of Contents\n\n'

  // Group routes based on option
  const groupedRoutes = routes.reduce((groups: { [key: string]: RouteDoc[] }, route) => {
    let key: string
    switch (options.groupBy) {
      case 'method':
        key = route.method
        break
      case 'tag':
        if (route.tags?.length) {
          route.tags.forEach((tag) => {
            if (!groups[tag])
              groups[tag] = []
            groups[tag].push(route)
          })
          return groups
        }
        key = 'untagged'
        break
      default: // 'path'
        key = route.path.split('/')[1] || 'root'
    }
    if (!groups[key])
      groups[key] = []
    groups[key].push(route)
    return groups
  }, {})

  // Add ToC entries
  for (const group of Object.keys(groupedRoutes).sort()) {
    markdown += `- [${group.charAt(0).toUpperCase() + group.slice(1)}](#${group.toLowerCase()})\n`
  }
  markdown += '\n'

  // Generate markdown for each group
  for (const [group, routes] of Object.entries(groupedRoutes).sort()) {
    markdown += `## ${group.charAt(0).toUpperCase() + group.slice(1)}\n\n`

    for (const route of routes) {
      const methodBadge = `![${route.method}](https://img.shields.io/badge/-${route.method}-${getMethodColor(route.method)})`
      markdown += `### ${methodBadge} ${route.path}\n\n`

      if (route.deprecated) {
        markdown += '> ⚠️ **Deprecated**\n\n'
      }

      if (route.description) {
        markdown += `${route.description}\n\n`
      }

      if (route.security?.length) {
        markdown += '**Security:**\n\n'
        for (const scheme of route.security) {
          markdown += `- ${scheme}\n`
        }
        markdown += '\n'
      }

      if (route.middleware?.length) {
        markdown += '**Middleware:**\n\n'
        for (const mw of route.middleware) {
          markdown += `- ${mw}\n`
        }
        markdown += '\n'
      }

      if (Object.keys(route.params || {}).length) {
        markdown += '**URL Parameters:**\n\n'
        markdown += '| Parameter | Description |\n'
        markdown += '|-----------|-------------|\n'
        for (const [name, desc] of Object.entries(route.params!)) {
          markdown += `| ${escapeMarkdownCell(name)} | ${escapeMarkdownCell(desc)} |\n`
        }
        markdown += '\n'
      }

      if (Object.keys(route.query || {}).length) {
        markdown += '**Query Parameters:**\n\n'
        markdown += '| Parameter | Description |\n'
        markdown += '|-----------|-------------|\n'
        for (const [name, desc] of Object.entries(route.query!)) {
          markdown += `| ${escapeMarkdownCell(name)} | ${escapeMarkdownCell(desc)} |\n`
        }
        markdown += '\n'
      }

      if (Object.keys(route.body || {}).length) {
        markdown += '**Request Body:**\n\n'
        markdown += '| Field | Description |\n'
        markdown += '|-------|-------------|\n'
        for (const [name, desc] of Object.entries(route.body!)) {
          markdown += `| ${escapeMarkdownCell(name)} | ${escapeMarkdownCell(desc)} |\n`
        }
        markdown += '\n'
      }

      if (Object.keys(route.responses || {}).length) {
        markdown += '**Responses:**\n\n'
        markdown += '| Status | Description |\n'
        markdown += '|--------|-------------|\n'
        for (const [code, desc] of Object.entries(route.responses!)) {
          markdown += `| ${escapeMarkdownCell(code)} | ${escapeMarkdownCell(desc)} |\n`
        }
        markdown += '\n'
      }

      if (options.includeExamples && route.examples?.length) {
        markdown += '**Examples:**\n\n'
        route.examples.forEach((example, index) => {
          if (index > 0)
            markdown += '\n'
          if (example.request) {
            markdown += `\`\`\`json\n# Request\n${example.request}\n\`\`\`\n\n`
          }
          if (example.response) {
            markdown += `\`\`\`json\n# Response\n${example.response}\n\`\`\`\n\n`
          }
        })
      }

      markdown += '---\n\n'
    }
  }

  return markdown
}

/**
 * Get badge color for HTTP method
 */
function getMethodColor(method: string): string {
  const colors: Record<string, string> = {
    GET: '32CD32', // green
    POST: '4169E1', // blue
    PUT: 'FF8C00', // orange
    PATCH: 'BA55D3', // purple
    DELETE: 'DC143C', // red
    OPTIONS: '808080', // gray
    HEAD: '808080', // gray
  }
  return colors[method] || '808080'
}

/**
 * Generates API documentation from route definitions
 */
export async function generateApiDocs(options: DocsOptions = {}): Promise<void> {
  const {
    output = 'api-reference.md',
    verbose = false,
    groupBy = 'path',
    includeExamples = true,
  } = options

  try {
    // Load API routes
    const apiPath = join(process.cwd(), 'routes/api.ts')
    const webPath = join(process.cwd(), 'routes/web.ts')

    const routes: RouteDoc[] = []

    // Process API routes
    try {
      const apiRoutes = await import(apiPath)
      if (apiRoutes.default) {
        const routeDefs = Array.isArray(apiRoutes.default) ? apiRoutes.default : [apiRoutes.default]
        for (const route of routeDefs) {
          const routeDoc: RouteDoc = {
            path: route.path,
            method: route.method,
            middleware: Array.isArray(route.middleware)
              ? route.middleware.map((m: string | ((_request: Request) => Promise<Request | Response>)) =>
                  typeof m === 'string' ? m : 'function',
                )
              : undefined,
            params: extractRouteParams(route.path),
          }

          if (typeof route.handler === 'string') {
            const actionDocs = await loadActionDocs(route.handler)
            const mergedParams = { ...routeDoc.params, ...actionDocs.params }
            Object.assign(routeDoc, actionDocs, { params: mergedParams })
          }

          routes.push(routeDoc)
        }
      }
    }
    catch {
      if (verbose) {
        console.warn('No API routes found')
      }
    }

    // Process web routes
    try {
      const webRoutes = await import(webPath)
      if (webRoutes.default) {
        const routeDefs = Array.isArray(webRoutes.default) ? webRoutes.default : [webRoutes.default]
        for (const route of routeDefs) {
          const routeDoc: RouteDoc = {
            path: route.path,
            method: route.method,
            middleware: Array.isArray(route.middleware)
              ? route.middleware.map((m: string | ((_request: Request) => Promise<Request | Response>)) =>
                  typeof m === 'string' ? m : 'function',
                )
              : undefined,
            params: extractRouteParams(route.path),
          }

          if (typeof route.handler === 'string') {
            const actionDocs = await loadActionDocs(route.handler)
            const mergedParams = { ...routeDoc.params, ...actionDocs.params }
            Object.assign(routeDoc, actionDocs, { params: mergedParams })
          }

          routes.push(routeDoc)
        }
      }
    }
    catch {
      if (verbose) {
        console.warn('No web routes found')
      }
    }

    // Generate and write markdown (ensure parent directory exists)
    const markdown = generateMarkdown(routes, { groupBy, includeExamples })
    await fs.mkdir(dirname(resolve(output)), { recursive: true })
    await Bun.write(output, markdown)
  }
  catch (error) {
    throw new Error(`Failed to generate API documentation: ${error instanceof Error ? error.message : String(error)}`)
  }
}
