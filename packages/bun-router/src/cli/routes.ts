import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { chalk } from './colors'

function isVendorRoute(route: any): boolean {
  if (route.vendor === true || route.isVendor === true)
    return true
  const p = String(route.path || '')
  return p.startsWith('/_vendor') || p.startsWith('/vendor') || p.startsWith('/__')
}

/**
 * Options for the route:list command
 */
export interface RouteListOptions {
  verbose?: boolean
  extraVerbose?: boolean
  path?: string
  exceptVendor?: boolean
  onlyVendor?: boolean
}

/**
 * Options for the route:types command
 */
export interface GenerateRouteTypesOptions {
  output?: string
  watch?: boolean
}

/**
 * Display all registered routes in a formatted table
 */
export async function displayRoutes(options: RouteListOptions): Promise<void> {
  try {
    // Try to load router instance from the application (cache-busted)
    const routesFile = `${process.cwd()}/routes/index.ts`
    const { router } = await import(`${pathToFileURL(routesFile).href}?t=${Date.now()}`)

    if (!router) {
      console.error(chalk.red(`Could not find router instance in ${routesFile}.`))
      process.exit(1)
    }

    // Get routes from router
    const routes = (router as any).routes || []

    if (routes.length === 0) {
      console.log(chalk.yellow('No routes defined.'))
      return
    }

    // Filter routes based on options
    let filteredRoutes = routes

    if (options.path) {
      filteredRoutes = filteredRoutes.filter((route: any) =>
        route.path.startsWith(options.path),
      )
    }

    if (options.exceptVendor) {
      filteredRoutes = filteredRoutes.filter((route: any) => !isVendorRoute(route))
    }

    if (options.onlyVendor) {
      filteredRoutes = filteredRoutes.filter((route: any) => isVendorRoute(route))
    }

    const formatConstraints = (constraints: unknown): string => {
      return JSON.stringify(constraints, (_k, v) => (v instanceof RegExp ? v.toString() : v))
    }

    const rows = filteredRoutes.map((route: any) => {
      let handler: string
      if (typeof route.handler === 'string') {
        handler = route.handler
      }
      else if (typeof route.handler === 'function') {
        handler = route.handler.name ? `${route.handler.name}()` : 'Anonymous Function'
      }
      else {
        handler = 'Class Handler'
      }
      return {
        route,
        method: String(route.method || ''),
        path: String(route.path || ''),
        name: String(route.name || ''),
        handler,
      }
    })

    // Dynamic column widths based on actual content (no hard 23-char URI truncation!)
    const methodW = Math.max(8, ...rows.map((r: any) => r.method.length))
    const pathW = Math.min(80, Math.max(12, ...rows.map((r: any) => r.path.length)))
    const nameW = Math.min(40, Math.max(8, ...rows.map((r: any) => r.name.length)))
    const handlerW = Math.min(40, Math.max(10, ...rows.map((r: any) => r.handler.length)))

    const sep = `+${'-'.repeat(methodW + 2)}+${'-'.repeat(pathW + 2)}+${'-'.repeat(nameW + 2)}+${'-'.repeat(handlerW + 2)}+`

    console.log(chalk.bold('\nRoutes:'))
    console.log(chalk.dim(sep))
    console.log(
      chalk.dim('| ') + chalk.bold(padString('Method', methodW))
      + chalk.dim(' | ') + chalk.bold(padString('URI', pathW))
      + chalk.dim(' | ') + chalk.bold(padString('Name', nameW))
      + chalk.dim(' | ') + chalk.bold(padString('Handler', handlerW))
      + chalk.dim(' |'),
    )
    console.log(chalk.dim(sep))

    rows.forEach((row: any) => {
      const { route, method, name, handler } = row
      const uri = row.path
      console.log(
        chalk.dim('| ') + getMethodColor(method)(padString(method, methodW))
        + chalk.dim(' | ') + chalk.green(padString(uri, pathW))
        + chalk.dim(' | ') + chalk.yellow(padString(name, nameW))
        + chalk.dim(' | ') + chalk.blue(padString(handler, handlerW))
        + chalk.dim(' |'),
      )

      if ((options.verbose || options.extraVerbose) && route.middleware && route.middleware.length > 0) {
        const mwNames = route.middleware
          .map((m: any) => typeof m === 'string' ? m : (m?.name || m?.constructor?.name || 'Anonymous'))
          .join(', ')
        console.log(chalk.dim(`| ${' '.repeat(methodW)} | Middleware: ${mwNames}`))
      }

      if (options.extraVerbose) {
        const meta = [
          route.domain ? `Domain: ${route.domain}` : null,
          route.type ? `Type: ${route.type}` : null,
          route.constraints ? `Constraints: ${formatConstraints(route.constraints)}` : null,
        ].filter(Boolean)
        if (meta.length > 0) {
          console.log(chalk.dim(`| ${' '.repeat(methodW)} | ${meta.join(' | ')}`))
        }
      }
    })

    console.log(chalk.dim(sep))
    console.log(`\nShowing ${filteredRoutes.length} routes`)
  }
  catch (error: any) {
    console.error(chalk.red(`Error: ${error.message}`))
    console.error(chalk.yellow(`Make sure your routes are defined in ${process.cwd()}/routes/index.ts and export a 'router' instance.`))
    throw error
  }
}

/**
 * Generate TypeScript types for route names
 */
export async function generateRouteTypes(outputPath: string): Promise<void> {
  try {
    // Try to load router instance from the application (cache-busted for watch mode)
    const routesFile = `${process.cwd()}/routes/index.ts`
    const { router } = await import(`${pathToFileURL(routesFile).href}?t=${Date.now()}`)

    if (!router) {
      console.error(chalk.red(`Could not find router instance in ${routesFile}.`))
      process.exit(1)
    }

    // Get routes from router
    const routes = (router as any).routes || []

    if (routes.length === 0) {
      console.log(chalk.yellow('No routes defined. Creating empty types file.'))
    }

    // Collect named routes or generate names for unnamed routes
    const routeNames = routes.map((route: any) => {
      // If route has a name, use it
      if (route.name)
        return route.name

      // Otherwise generate a name based on method and path
      const methodLower = route.method.toLowerCase()
      const pathFormatted = route.path
        .replace(/^\//, '') // Remove leading slash
        .replace(/\//g, '.') // Replace other slashes with dots
        .replace(/\{([^}]+)\}/g, ':$1') // Replace {param} with :param

      return pathFormatted ? `${methodLower}.${pathFormatted}` : methodLower
    })

    // Remove duplicates
    const uniqueRouteNames: string[] = [...new Set<string>(routeNames)]

    // Generate type definition (JSON.stringify escapes all quotes/newlines safely)
    const typeContent = `/**
 * This file is auto-generated.
 * DO NOT EDIT THIS FILE DIRECTLY.
 * To update, run 'bun router route:types'
 */

/**
 * String literal type for all available route names
 */
export type RouteName = ${uniqueRouteNames.length > 0
  ? uniqueRouteNames.map(name => JSON.stringify(name)).join(' | ')
  : 'never'}

/**
 * Object type with route names as keys and string (for path generation) as values
 */
export interface RouteNameMap {
${uniqueRouteNames.map(name => `  ${JSON.stringify(name)}: string`).join('\n')}
}

/**
 * Type-safe function to generate a URL for a named route
 */
export type RouteFunction = <T extends RouteName>(name: T, params?: Record<string, string>) => string

/**
 * Validate that a string is a valid route name
 */
export function isValidRouteName(name: string): name is RouteName {
  return [${uniqueRouteNames.map(name => JSON.stringify(name)).join(', ')}].includes(name)
}
`

    // Write to file (ensure parent directory exists)
    await fs.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true })
    await fs.writeFile(outputPath, typeContent)
    console.log(chalk.green(`✨ Route types generated at ${outputPath}`))
  }
  catch (error: any) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      console.error(chalk.red(`Routes file not found at ${process.cwd()}/routes/index.ts`))
      console.error(chalk.yellow('Make sure your routes are defined and exported as "router" in routes/index.ts'))
    }
    else {
      console.error(chalk.red(`Error generating route types: ${error.message}`))
    }
    throw error
  }
}

/**
 * Watch for changes in the routes directory and regenerate types
 */
export async function watchRoutesDirectory(outputPath: string, signal?: AbortSignal): Promise<void> {
  const routesPath = path.join(process.cwd(), 'routes')
  const resolvedOutput = path.resolve(outputPath)

  try {
    await fs.access(routesPath)
  }
  catch {
    console.error(chalk.red(`Routes directory not found at ${routesPath}`))
    process.exit(1)
  }

  await generateRouteTypes(outputPath)
  console.log(chalk.blue(`Watching for changes in ${routesPath}...`))

  let timeoutId: ReturnType<typeof setTimeout> | null = null
  try {
    const watcher = fs.watch(routesPath, { recursive: true, signal })
    for await (const event of watcher) {
      if (event.filename && path.resolve(routesPath, event.filename) === resolvedOutput) {
        continue
      }
      if (timeoutId) {
        clearTimeout(timeoutId)
      }

      timeoutId = setTimeout(async () => {
        console.log(chalk.yellow(`Changes detected in routes directory. Regenerating types...`))
        try {
          await generateRouteTypes(outputPath)
        }
        catch (error: any) {
          console.error(chalk.red(`Error regenerating types: ${error.message}`))
        }
        timeoutId = null
      }, 500)
    }
  }
  catch (err: any) {
    if (err?.name !== 'AbortError')
      throw err
  }
  finally {
    if (timeoutId)
      clearTimeout(timeoutId)
  }
}

/**
 * Pad a string to a specific length
 */
function padString(str: string, length: number): string {
  return (str + ' '.repeat(length)).substring(0, length)
}

/**
 * Get the appropriate color for an HTTP method
 */
function getMethodColor(method: string) {
  switch (method.toUpperCase()) {
    case 'GET':
      return chalk.cyan
    case 'POST':
      return chalk.green
    case 'PUT':
      return chalk.yellow
    case 'PATCH':
      return chalk.yellow
    case 'DELETE':
      return chalk.red
    case 'OPTIONS':
      return chalk.gray
    default:
      return chalk.white
  }
}
