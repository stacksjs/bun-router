import fs from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export interface DocsOptions {
  verbose?: boolean
  output?: string
  groupBy?: 'path' | 'method' | 'tag'
  includeExamples?: boolean
}

export interface RouteDoc {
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

function slugifyAnchor(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section'
}

function makeCodeFence(content: string): string {
  let maxRun = 0
  let current = 0
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '`') {
      current++
      if (current > maxRun)
        maxRun = current
    }
    else {
      current = 0
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1))
}

/**
 * Extracts route parameters from a path (supporting nested braces like `{id:[0-9]{1,5}}` and `:id`)
 */
export function extractRouteParams(routePath: string): { [key: string]: string } {
  const params: { [key: string]: string } = {}

  let withoutBraces = ''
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
        const rawName = colonIdx !== -1 ? inner.slice(0, colonIdx) : inner
        const type = colonIdx !== -1 ? inner.slice(colonIdx + 1) : 'string'
        const name = rawName.replace(/^\*/, '').replace(/\?$/, '').trim()
        if (name) {
          params[name] = type || 'string'
        }
        i = j
        continue
      }
    }
    withoutBraces += routePath[i]
    i++
  }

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
 * Pick the JSDoc block most relevant to the exported action handler (skipping file headers/licenses).
 */
function selectHandlerJSDocBlock(source: string): string | null {
  const blocks: Array<{ start: number, end: number, content: string }> = []
  let searchFrom = 0
  while (searchFrom < source.length) {
    const startIdx = source.indexOf('/**', searchFrom)
    if (startIdx === -1)
      break
    const endIdx = source.indexOf('*/', startIdx + 3)
    if (endIdx === -1)
      break
    blocks.push({ start: startIdx, end: endIdx + 2, content: source.slice(startIdx + 3, endIdx) })
    searchFrom = endIdx + 2
  }

  if (blocks.length === 0)
    return null

  // Prefer the JSDoc block immediately preceding an `export` declaration
  for (const block of blocks) {
    const after = source.slice(block.end).trimStart()
    if (/^export\s+(?:default|async\s+function|function|const|class)\b/.test(after)) {
      return block.content
    }
  }

  // Fallback to first block containing `@` API tags, or the very first block
  const withTags = blocks.find(b => /@(?:description|param|response|example|tags?|security|deprecated)\b/.test(b.content))
  return (withTags ?? blocks[0])!.content
}

/**
 * Linear-time JSDoc block parser (no super-linear regex backtracking).
 * Skips file-header license comments when a handler JSDoc exists, preserves untagged leading
 * descriptions, strips leading `*` markers, supports multi-line tags, and flushes examples.
 */
export function parseActionJSDoc(source: string): Partial<RouteDoc> {
  const blockContent = selectHandlerJSDocBlock(source)
  if (blockContent === null)
    return {}

  const rawLines = blockContent.split(/\r?\n/)
  const lines = rawLines.map(line => line.replace(/^\s*\*\s?/, ''))

  let description = ''
  const leadingDescription: string[] = []
  let seenTag = false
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
    if (!trimmed.startsWith('@')) {
      if (!seenTag && trimmed) {
        leadingDescription.push(trimmed)
      }
      continue
    }

    seenTag = true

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

  const finalDescription = description || leadingDescription.join(' ').trim()

  return {
    ...(finalDescription ? { description: finalDescription } : {}),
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
 * Attempts to load JSDoc comments from an action handler file (with realpath symlink containment)
 */
async function loadActionDocs(handlerPath: string): Promise<Partial<RouteDoc>> {
  try {
    const actionsRoot = resolve(process.cwd(), 'src/actions')
    let rootReal: string
    try {
      rootReal = await fs.realpath(actionsRoot)
    }
    catch {
      return {}
    }

    const normalized = handlerPath.replace(/\.ts$/, '')
    const candidates = [
      resolve(rootReal, `${normalized}.ts`),
      resolve(rootReal, `${normalized.replace(/\//g, '_').toLowerCase()}.ts`),
    ]

    for (const candidate of candidates) {
      if (!candidate.startsWith(rootReal + sep)) {
        continue
      }
      let candidateReal: string
      try {
        candidateReal = await fs.realpath(candidate)
      }
      catch {
        continue
      }
      if (!candidateReal.startsWith(rootReal + sep)) {
        continue
      }
      const source = await fs.readFile(candidateReal, 'utf-8')
      return parseActionJSDoc(source)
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
 * Generates valid Markdown documentation for routes (valid JSON fences, dynamic fence length, slugified ToC)
 */
export function generateMarkdown(routes: RouteDoc[], options: DocsOptions = {}): string {
  let markdown = '# API Reference\n\n'
  markdown += '## Table of Contents\n\n'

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

  const sortedGroups = Object.entries(groupedRoutes).sort(([a], [b]) => a.localeCompare(b))

  for (const [group] of sortedGroups) {
    const label = group.charAt(0).toUpperCase() + group.slice(1)
    markdown += `- [${label}](#${slugifyAnchor(label)})\n`
  }
  markdown += '\n'

  for (const [group, groupRoutes] of sortedGroups) {
    const label = group.charAt(0).toUpperCase() + group.slice(1)
    markdown += `## ${label}\n\n`

    for (const route of groupRoutes) {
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
            const fence = makeCodeFence(example.request)
            markdown += `Request:\n\n${fence}json\n${example.request}\n${fence}\n\n`
          }
          if (example.response) {
            const fence = makeCodeFence(example.response)
            markdown += `Response:\n\n${fence}json\n${example.response}\n${fence}\n\n`
          }
        })
      }

      markdown += '---\n\n'
    }
  }

  return markdown
}

function getMethodColor(method: string): string {
  const colors: Record<string, string> = {
    GET: '32CD32',
    POST: '4169E1',
    PUT: 'FF8C00',
    PATCH: 'BA55D3',
    DELETE: 'DC143C',
    OPTIONS: '808080',
    HEAD: '808080',
  }
  return colors[method] || '808080'
}

function extractRouteDefinitionsFromModule(mod: any): any[] {
  const candidate = mod?.router ?? mod?.default
  if (!candidate)
    return []
  if (Array.isArray(candidate))
    return candidate
  // Standard `Router` instance with `.routes` array (and optional `.domains`)
  if (Array.isArray(candidate.routes)) {
    const list = [...candidate.routes]
    if (candidate.domains && typeof candidate.domains === 'object') {
      for (const domainRoutes of Object.values(candidate.domains)) {
        if (Array.isArray(domainRoutes)) {
          list.push(...domainRoutes)
        }
      }
    }
    return list
  }
  if (typeof candidate.path === 'string' && typeof candidate.method === 'string') {
    return [candidate]
  }
  return []
}

async function importRouteFileIfExists(filePath: string, verbose: boolean): Promise<any[]> {
  try {
    await fs.access(filePath)
  }
  catch (err: any) {
    if (err?.code === 'ENOENT') {
      if (verbose) {
        console.warn(`Route file not found: ${filePath}`)
      }
      return []
    }
    throw err
  }

  // Rethrow real syntax/runtime errors from existing route files instead of silently swallowing them
  const mod = await import(`${pathToFileURL(filePath).href}?t=${Date.now()}`)
  return extractRouteDefinitionsFromModule(mod)
}

/**
 * Generates API documentation from route definitions (`routes/index.ts`, `routes/api.ts`, `routes/web.ts`).
 * Supports both `Router` instances and plain route definition arrays.
 */
export async function generateApiDocs(options: DocsOptions = {}): Promise<void> {
  const {
    output = 'api-reference.md',
    verbose = false,
    groupBy = 'path',
    includeExamples = true,
  } = options

  try {
    const candidateFiles = [
      join(process.cwd(), 'routes/index.ts'),
      join(process.cwd(), 'routes/api.ts'),
      join(process.cwd(), 'routes/web.ts'),
    ]

    const routes: RouteDoc[] = []
    const seenKeys = new Set<string>()

    for (const filePath of candidateFiles) {
      const routeDefs = await importRouteFileIfExists(filePath, verbose)
      for (const route of routeDefs) {
        if (!route || typeof route.path !== 'string' || typeof route.method !== 'string')
          continue

        const dedupKey = `${route.method}:${route.path}`
        if (seenKeys.has(dedupKey))
          continue
        seenKeys.add(dedupKey)

        const routeDoc: RouteDoc = {
          path: route.path,
          method: route.method,
          middleware: Array.isArray(route.middleware)
            ? route.middleware.map((m: any) =>
                typeof m === 'string' ? m : (m?.name || m?.constructor?.name || 'function'),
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

    const markdown = generateMarkdown(routes, { groupBy, includeExamples })
    await fs.mkdir(dirname(resolve(output)), { recursive: true })
    await Bun.write(output, markdown)
  }
  catch (error) {
    throw new Error(`Failed to generate API documentation: ${error instanceof Error ? error.message : String(error)}`)
  }
}
