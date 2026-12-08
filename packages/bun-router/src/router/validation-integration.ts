/**
 * Router Validation Integration
 *
 * Integration layer for validation and macros with the router.
 * Provides RouteBuilder and ValidationFluentRouter for building routes with validation support.
 */

import type { EnhancedRequest, MiddlewareHandler, NextFunction, RouteHandler } from '../types'
import type { ValidationRules, ValidatorConfig } from '../validation/validator'
import { wrapResponse } from './handler-resolver'
import { RequestWithMacros } from '../request/macros'
import { ResponseWithMacros } from '../response/macros'
import { createValidationMiddleware } from '../validation/validator'

/**
 * Route builder with validation support
 */
export class RouteBuilder {
  private validationRules?: ValidationRules
  private validatorConfig?: ValidatorConfig
  private preValidationMiddleware: MiddlewareHandler[] = []

  constructor(
    private method: string,
    private path: string,
    private handler: RouteHandler,
  ) {}

  /**
   * Attach middleware that runs before validation (e.g. content negotiation)
   */
  beforeValidation(mw: MiddlewareHandler): this {
    this.preValidationMiddleware.push(mw)
    return this
  }

  /**
   * Add validation to the route
   */
  validate(rules: ValidationRules, config?: ValidatorConfig): this {
    this.validationRules = rules
    this.validatorConfig = config
    return this
  }

  /**
   * Build the route with middleware (macros -> pre-validation -> validation)
   */
  build(): { method: string, path: string, handler: RouteHandler, middleware?: MiddlewareHandler[] } {
    const middleware: MiddlewareHandler[] = []

    // Apply request macros FIRST so query/input/expectsJson helpers are available
    middleware.push(async (req: EnhancedRequest, next: NextFunction) => {
      RequestWithMacros.applyMacros(req)
      return await next()
    })

    for (const pre of this.preValidationMiddleware) {
      middleware.push(pre)
    }

    // Add validation middleware if rules are provided
    if (this.validationRules) {
      middleware.push(createValidationMiddleware(this.validationRules, this.validatorConfig))
    }

    return {
      method: this.method,
      path: this.path,
      handler: this.handler,
      middleware: middleware.length > 0 ? middleware : undefined,
    }
  }
}

/**
 * Minimal route collector with validation support.
 *
 * Renamed from `FluentRouter`: this module used to declare a third class
 * with that name. It was shadowed by the canonical `FluentRouter` exported
 * from `fluent-routing.ts` (explicit exports win over `export *`), so
 * `createFluentRouter()` silently returned a different class than the
 * public `FluentRouter` symbol. The distinct name removes the ambiguity.
 */
export class ValidationFluentRouter {
  private routes: Array<{
    method: string
    path: string
    handler: RouteHandler
    middleware?: MiddlewareHandler[]
  }> = []

  /**
   * Create GET route
   */
  get(path: string, handler: RouteHandler): RouteBuilder {
    return new RouteBuilder('GET', path, handler)
  }

  /**
   * Create POST route
   */
  post(path: string, handler: RouteHandler): RouteBuilder {
    return new RouteBuilder('POST', path, handler)
  }

  /**
   * Create PUT route
   */
  put(path: string, handler: RouteHandler): RouteBuilder {
    return new RouteBuilder('PUT', path, handler)
  }

  /**
   * Create PATCH route
   */
  patch(path: string, handler: RouteHandler): RouteBuilder {
    return new RouteBuilder('PATCH', path, handler)
  }

  /**
   * Create DELETE route
   */
  delete(path: string, handler: RouteHandler): RouteBuilder {
    return new RouteBuilder('DELETE', path, handler)
  }

  /**
   * Register a built route
   */
  register(routeBuilder: RouteBuilder): this {
    const route = routeBuilder.build()
    this.routes.push(route)
    return this
  }

  /**
   * Get all registered routes (defensive copy)
   */
  getRoutes(): Array<{
    method: string
    path: string
    handler: RouteHandler
    middleware?: MiddlewareHandler[]
  }> {
    return [...this.routes]
  }
}

/**
 * Router middleware factory for request/response enhancements
 */
export function createEnhancementMiddleware() {
  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    // Apply request macros
    RequestWithMacros.applyMacros(req)

    // Add start time for age calculation
    Reflect.set(req, 'startTime', Date.now())

    return await next()
  }
}

/**
 * Validation middleware factory with fluent API
 */
export class ValidationMiddlewareBuilder {
  private rules: ValidationRules = {}
  private config: ValidatorConfig = {}

  /**
   * Add validation rule for field
   */
  field(name: string, rules: string): this {
    this.rules[name] = rules
    return this
  }

  /**
   * Add multiple validation rules
   */
  fields(rules: ValidationRules): this {
    Object.assign(this.rules, rules)
    return this
  }

  /**
   * Set validator configuration
   */
  configure(config: ValidatorConfig): this {
    Object.assign(this.config, config)
    return this
  }

  /**
   * Stop on first validation failure
   */
  stopOnFirstFailure(): this {
    this.config.stopOnFirstFailure = true
    return this
  }

  /**
   * Set custom error messages
   */
  messages(messages: Record<string, string>): this {
    this.config.customMessages = { ...this.config.customMessages, ...messages }
    return this
  }

  /**
   * Set custom field attributes
   */
  attributes(attributes: Record<string, string>): this {
    this.config.customAttributes = { ...this.config.customAttributes, ...attributes }
    return this
  }

  /**
   * Build the validation middleware (clones rules & config so subsequent builder edits don't mutate it)
   */
  build(): MiddlewareHandler {
    return createValidationMiddleware(
      { ...this.rules },
      {
        ...this.config,
        ...(this.config.customMessages ? { customMessages: { ...this.config.customMessages } } : {}),
        ...(this.config.customAttributes ? { customAttributes: { ...this.config.customAttributes } } : {}),
      },
    )
  }
}

/**
 * Factory function to create validation middleware builder
 */
export function validate(): ValidationMiddlewareBuilder {
  return new ValidationMiddlewareBuilder()
}

/** Resource handlers configuration */
export interface ResourceHandlers {
  index?: RouteHandler
  show?: RouteHandler
  store?: RouteHandler
  update?: RouteHandler
  destroy?: RouteHandler
}

/** Resource validation configuration */
export interface ResourceValidation {
  store?: ValidationRules
  update?: ValidationRules
}

/**
 * Route helper functions
 */
export const RouteHelpers: {
  validated: (method: string, path: string, handler: RouteHandler, rules: ValidationRules, config?: ValidatorConfig) => RouteBuilder
  apiRoute: (method: string, path: string, handler: RouteHandler, rules?: ValidationRules) => RouteBuilder
  resourceRoute: (basePath: string, handlers: ResourceHandlers, validation?: ResourceValidation) => RouteBuilder[]
} = {
  /**
   * Create validated route
   */
  validated: (
    method: string,
    path: string,
    handler: RouteHandler,
    rules: ValidationRules,
    config?: ValidatorConfig,
  ): RouteBuilder => {
    const builder = new RouteBuilder(method, path, handler)
    return builder.validate(rules, config)
  },

  /**
   * Create API route with JSON validation
   */
  apiRoute: (
    method: string,
    path: string,
    handler: RouteHandler,
    rules?: ValidationRules,
  ): RouteBuilder => {
    const builder = new RouteBuilder(method, path, async (req): Promise<Response> => {
      return wrapResponse(await handler(req))
    })

    // Enforce JSON Accept header BEFORE validation runs (406 beats 422)
    builder.beforeValidation(async (req: EnhancedRequest, next: NextFunction) => {
      if (!req.expectsJson()) {
        return ResponseWithMacros.callMacro('error', 'API endpoint requires JSON Accept header', undefined, 406)
      }
      return await next()
    })

    if (rules) {
      builder.validate(rules)
    }

    return builder
  },

  /**
   * Create resource route with validation
   */
  resourceRoute: (
    basePath: string,
    handlers: ResourceHandlers,
    validation?: ResourceValidation,
  ): RouteBuilder[] => {
    const routes: RouteBuilder[] = []

    if (handlers.index) {
      routes.push(new RouteBuilder('GET', basePath, handlers.index))
    }

    if (handlers.show) {
      routes.push(new RouteBuilder('GET', `${basePath}/{id}`, handlers.show))
    }

    if (handlers.store) {
      const builder = new RouteBuilder('POST', basePath, handlers.store)
      if (validation?.store) {
        builder.validate(validation.store)
      }
      routes.push(builder)
    }

    if (handlers.update) {
      const builder = new RouteBuilder('PUT', `${basePath}/{id}`, handlers.update)
      if (validation?.update) {
        builder.validate(validation.update)
      }
      routes.push(builder)
    }

    if (handlers.destroy) {
      routes.push(new RouteBuilder('DELETE', `${basePath}/{id}`, handlers.destroy))
    }

    return routes
  },
}

/**
 * Fluent router factory
 */
export function createFluentRouter(): ValidationFluentRouter {
  return new ValidationFluentRouter()
}

/**
 * Middleware composition helpers
 */
export const MiddlewareHelpers = {
  /**
   * Compose multiple middleware into one (guards against duplicate next() calls)
   */
  compose: (...middleware: MiddlewareHandler[]): MiddlewareHandler => {
    return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
      let lastIndex = -1

      const dispatch = async (index: number): Promise<Response | null> => {
        if (index <= lastIndex) {
          throw new Error('next() called multiple times')
        }
        lastIndex = index
        if (index >= middleware.length) {
          return await next()
        }

        const currentMiddleware = middleware[index]!
        return await currentMiddleware(req, () => dispatch(index + 1))
      }

      return await dispatch(0)
    }
  },

  /**
   * Create conditional middleware (supports sync and async predicates)
   */
  when: (
    condition: (req: EnhancedRequest) => boolean | Promise<boolean>,
    middleware: MiddlewareHandler,
  ): MiddlewareHandler => {
    return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
      if (await condition(req)) {
        return await middleware(req, next)
      }
      return await next()
    }
  },

  /**
   * Create middleware that runs unless condition is met (supports sync and async predicates)
   */
  unless: (
    condition: (req: EnhancedRequest) => boolean | Promise<boolean>,
    middleware: MiddlewareHandler,
  ): MiddlewareHandler => {
    return MiddlewareHelpers.when(async req => !(await condition(req)), middleware)
  },

  /**
   * Create middleware group
   */
  group: (middleware: MiddlewareHandler[]): MiddlewareHandler => {
    return MiddlewareHelpers.compose(...middleware)
  },
}

/** Enhancement middleware type */
export type EnhancementMiddleware = (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response>

/**
 * Request/Response enhancement presets
 */
export const EnhancementPresets: {
  api: () => EnhancementMiddleware[]
  web: () => EnhancementMiddleware[]
  validation: (rules: ValidationRules, config?: ValidatorConfig) => EnhancementMiddleware[]
} = {
  /**
   * API preset with JSON validation and response macros
   */
  api: (): EnhancementMiddleware[] => [
    createEnhancementMiddleware(),
    async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
      const startTime = (req as any).startTime ?? Date.now()
      try {
        const response = await next()

        // Add API headers with real elapsed response time
        const headers = new Headers(response.headers)
        headers.set('X-API-Version', '1.0')
        headers.set('X-Response-Time', `${Math.max(0, Date.now() - startTime)}ms`)

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      }
      catch (error) {
        // Preserve structured RouterException / HTTP errors (e.g. 422 ValidationException)
        if (error && typeof (error as { toResponse?: unknown }).toResponse === 'function') {
          return (error as { toResponse: () => Response }).toResponse()
        }
        console.error(error)
        return ResponseWithMacros.callMacro('error', 'Internal server error', undefined, 500)
      }
    },
  ],

  /**
   * Web preset with request enhancements (preserves existing req.session!)
   */
  web: (): EnhancementMiddleware[] => [
    createEnhancementMiddleware(),
    async (_req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
      return await next()
    },
  ],

  /**
   * Validation preset with comprehensive validation
   */
  validation: (rules: ValidationRules, config?: ValidatorConfig): EnhancementMiddleware[] => [
    createEnhancementMiddleware(),
    createValidationMiddleware(rules, config) as EnhancementMiddleware,
  ],
}
