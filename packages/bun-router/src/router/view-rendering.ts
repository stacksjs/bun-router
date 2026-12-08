import type { ActionHandler, EnhancedRequest, RouterConfig } from '../types'
import type { Router } from './router'
import { join } from 'node:path'
import { processHtmlTemplate, resolveViewPath, injectQueryPreservationScript } from '../utils'

/**
 * View rendering extension for Router class
 */
export function registerViewRendering(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Render a view with data
     */
    renderView: {
      async value(
        view: string,
        data: Record<string, any> = {},
        options: { layout?: string } = {},
      ): Promise<string> {
        const viewsConfig = this.config.views || {
          viewsPath: 'resources/views',
          extensions: ['.html', '.stx'],
          cache: Bun.env.NODE_ENV === 'production',
          engine: 'auto',
        }
        const viewsPath = viewsConfig.viewsPath || 'resources/views'
        const extensions = viewsConfig.extensions && viewsConfig.extensions.length > 0
          ? viewsConfig.extensions
          : ['.html', '.stx']

        // Explicit `{ layout: '' }` disables `defaultLayout`
        const layoutName = options.layout !== undefined ? options.layout : viewsConfig.defaultLayout

        // Check cache first if enabled (keyed by viewsPath, view, and resolved layout)
        const cacheKey = `${viewsPath}\0${view}\0${layoutName || ''}`
        if (viewsConfig.cache && this.templateCache.has(cacheKey)) {
          return this.processTemplate(this.templateCache.get(cacheKey)!, data, viewsConfig)
        }

        // Resolve the view path
        const viewPath = await resolveViewPath(view, viewsPath, extensions)
        if (!viewPath) {
          throw new Error(`View '${view}' not found`)
        }

        // Read the view file
        let viewContent = await Bun.file(viewPath).text()

        // Apply layout confined strictly inside `<viewsPath>/layouts`
        if (layoutName) {
          const layoutPath = await resolveViewPath(
            layoutName,
            join(viewsPath, 'layouts'),
            extensions,
          )

          if (!layoutPath) {
            throw new Error(`Layout '${layoutName}' not found`)
          }

          const layoutContent = await Bun.file(layoutPath).text()
          // Use callback replacer so `$&`, `$'`, `$1` in viewContent are inserted verbatim
          viewContent = layoutContent.replace(/\{\{\s*content\s*\}\}/g, () => viewContent)
        }

        // Cache the template with bounded eviction if caching is enabled
        if (viewsConfig.cache) {
          if (this.templateCache.size >= 500 && !this.templateCache.has(cacheKey)) {
            const oldestKey = this.templateCache.keys().next().value
            if (oldestKey !== undefined)
              this.templateCache.delete(oldestKey)
          }
          this.templateCache.set(cacheKey, viewContent)
        }

        // Process the template with data
        return this.processTemplate(viewContent, data, viewsConfig)
      },
      writable: true,
      configurable: true,
    },

    /**
     * Process a template with data
     */
    processTemplate: {
      async value(
        template: string,
        data: Record<string, any>,
        viewConfig: RouterConfig['views'],
      ): Promise<string> {
        // Choose template engine based on configuration
        const engine = viewConfig?.engine || 'auto'

        if (engine === 'custom' && viewConfig?.customRenderer) {
          return viewConfig.customRenderer(template, data, {})
        }

        // Default to simple template processing
        let processedTemplate = processHtmlTemplate(template, data)

        // Apply minification if configured — preserve <pre>, <textarea>, <script>, <style>, <code>
        if (viewConfig?.minify?.enabled) {
          try {
            const minifyOptions = viewConfig.minify.options || {
              removeComments: true,
              collapseWhitespace: true,
              minifyJS: false,
              minifyCSS: false,
            }

            // Per-render unguessable nonce prevents user data from colliding with
            // preserve placeholders and injecting raw <script>/<style> markup.
            const nonce = crypto.randomUUID().replace(/-/g, '')
            const preserved: string[] = []
            let html = processedTemplate.replace(
              /<(pre|textarea|script|style|code)\b[^>]*>[\s\S]*?<\/\1>/gi,
              (match) => {
                const token = `\0BUN_P_${nonce}_${preserved.length}\0`
                preserved.push(match)
                return token
              },
            )

            if (minifyOptions.removeComments !== false) {
              html = html.replace(/<!--[\s\S]*?-->/g, '')
            }
            if (minifyOptions.collapseWhitespace !== false) {
              // Collapse runs of whitespace while preserving inter-tag spaces between inline elements
              html = html
                .replace(/\s+/g, ' ')
                .replace(/>\s+(?=<\/?(?:html|head|body|meta|title|link|div|section|article|header|footer|nav|main|aside|p|ul|ol|li|table|thead|tbody|tr|td|th|h[1-6]|form|fieldset|br|hr)\b)/gi, '>')
                .trim()
            }

            const restoreRegex = new RegExp(`\\0BUN_P_${nonce}_(\\d+)\\0`, 'g')
            processedTemplate = html.replace(
              restoreRegex,
              (_m, idx) => preserved[Number(idx)] ?? '',
            )
          }
          catch (err) {
            console.error('Error minifying HTML:', err)
          }
        }

        return processedTemplate
      },
      writable: true,
      configurable: true,
    },

    /**
     * Register a view route
     */
    view: {
      value(
        path: string,
        viewOrData: string | Record<string, any>,
        dataOrOptions: Record<string, any> | { layout?: string, status?: number, headers?: Record<string, string> } = {},
        optionsOrType: { layout?: string, status?: number, headers?: Record<string, string> } | 'web' | 'api' = {},
        typeOrName: 'web' | 'api' | string = 'web',
        name?: string,
      ): Router {
        let view: string
        let data: Record<string, any> = {}
        let options: { layout?: string, status?: number, headers?: Record<string, string> } = {}
        let type: 'web' | 'api' = 'web'
        let routeName: string | undefined

        const isViewOptionsObject = (obj: unknown): obj is { layout?: string, status?: number, headers?: Record<string, string> } => {
          if (!obj || typeof obj !== 'object' || Array.isArray(obj))
            return false
          const keys = Object.keys(obj)
          if (keys.length === 0)
            return false
          for (const key of keys) {
            const val = (obj as Record<string, unknown>)[key]
            if (key === 'layout') {
              if (typeof val !== 'string')
                return false
            }
            else if (key === 'status') {
              if (typeof val !== 'number' || !Number.isInteger(val) || val < 100 || val > 599)
                return false
            }
            else if (key === 'headers') {
              if (!val || typeof val !== 'object' || Array.isArray(val))
                return false
            }
            else {
              return false
            }
          }
          return true
        }

        // Parse the flexible parameters
        if (typeof viewOrData === 'string') {
          view = viewOrData

          const hasExplicitOptionsArg = typeof optionsOrType === 'object' && optionsOrType !== null && Object.keys(optionsOrType).length > 0

          if (typeof dataOrOptions === 'object' && dataOrOptions !== null && !Array.isArray(dataOrOptions)) {
            if (!hasExplicitOptionsArg && isViewOptionsObject(dataOrOptions)) {
              options = dataOrOptions
            }
            else {
              data = dataOrOptions
            }
          }

          if (typeof optionsOrType === 'object' && optionsOrType !== null) {
            options = { ...options, ...optionsOrType }
          }
          else if (typeof optionsOrType === 'string') {
            if (optionsOrType === 'web' || optionsOrType === 'api') {
              type = optionsOrType
            }
            else {
              routeName = optionsOrType
            }
          }

          if (typeof typeOrName === 'string') {
            if (typeOrName === 'web' || typeOrName === 'api') {
              type = typeOrName
            }
            else {
              routeName = typeOrName
            }
          }

          if (name) {
            routeName = name
          }
        }
        else {
          // viewOrData is actually data
          data = viewOrData

          if (typeof dataOrOptions === 'string') {
            view = dataOrOptions
          }
          else {
            throw new TypeError('View name must be a string')
          }

          if (typeof optionsOrType === 'object' && optionsOrType !== null) {
            options = optionsOrType
          }
          else if (typeof optionsOrType === 'string') {
            if (optionsOrType === 'web' || optionsOrType === 'api') {
              type = optionsOrType
            }
            else {
              routeName = optionsOrType
              type = 'web'
            }
          }

          if (typeof typeOrName === 'string') {
            if (typeOrName === 'web' || typeOrName === 'api') {
              type = typeOrName
            }
            else {
              routeName = typeOrName
            }
          }

          if (name) {
            routeName = name
          }
        }

        // Create the route handler
        const handler: ActionHandler = async (_req: EnhancedRequest) => {
          let renderedView = await this.renderView(view, data, {
            layout: options.layout,
          })

          // Inject query preservation script if configured
          const queryPreservationConfig = this.config?.queryPreservation
          if (queryPreservationConfig?.enabled !== false && queryPreservationConfig?.preserve?.length) {
            renderedView = injectQueryPreservationScript(renderedView, queryPreservationConfig)
          }

          const headers = new Headers()
          headers.set('Content-Type', 'text/html; charset=utf-8')

          // Add custom headers if provided
          if (options.headers) {
            for (const [key, value] of Object.entries(options.headers)) {
              headers.set(key, value)
            }
          }

          return new Response(renderedView, {
            status: options.status || 200,
            headers,
          })
        }

        // Register the route
        this.get(path, handler, type, routeName)

        return this
      },
      writable: true,
      configurable: true,
    },
  })
}
