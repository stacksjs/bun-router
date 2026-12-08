import type {
  EnhancedRequest,
  ExtractRouteParams,
} from '../types'
import { modelRegistry } from './model-registry'

/**
 * Model binding middleware options
 */
export interface ModelBindingMiddlewareOptions {
  failOnError?: boolean
  attachToRequest?: boolean
  paramMapping?: Record<string, string>
}

/**
 * Simplified model binding configuration for middleware
 */
export interface ModelBindingRef {
  model: string
  parameter: string
  required?: boolean
  as?: string
}

const RESERVED_REQUEST_PROPS = new Set([
  'user',
  'headers',
  'url',
  'method',
  'params',
  'query',
  'cookies',
  'models',
  'modelErrors',
  'session',
  'body',
  '__proto__',
  'constructor',
  'prototype',
])

function attachBoundModel(req: EnhancedRequest, modelName: string, alias: string | undefined, value: unknown, attachToRequest: boolean): void {
  if (!req.models)
    req.models = {}
  req.models[modelName] = value
  if (alias && alias !== modelName)
    req.models[alias] = value

  if (attachToRequest) {
    const propertyName = alias || modelName
    // Never overwrite authenticated req.user or built-in Request properties
    if (!RESERVED_REQUEST_PROPS.has(propertyName)) {
      ;(req as any)[propertyName] = value
    }
  }
}

/**
 * Create model binding middleware
 */
export function createModelBindingMiddleware(
  bindings: ModelBindingRef[],
  options: ModelBindingMiddlewareOptions = {},
) {
  const {
    failOnError = true,
    attachToRequest = true,
    paramMapping = {},
  } = options

  return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
    const models: Record<string, any> = { ...(req.models || {}) }
    const errors: Record<string, string> = {}

    // Resolve all model bindings
    for (const binding of bindings) {
      const paramName = paramMapping[binding.model] || binding.parameter
      const paramValue = req.params?.[paramName]

      if (!paramValue && binding.required !== false) {
        const error = `Required parameter '${paramName}' for model '${binding.model}' not found`
        errors[binding.model] = error

        if (failOnError) {
          return new Response(
            JSON.stringify({
              error,
              status: 400,
              message: 'Missing required parameter',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }
        continue
      }

      if (!paramValue) {
        continue // Skip optional parameters that are not provided
      }

      const params = { [paramName]: paramValue, ...req.params }
      const result = await modelRegistry.resolve(binding.model, params, req)

      if (result.model === null) {
        errors[binding.model] = result.error || 'Model not found'

        if (failOnError) {
          return modelRegistry.createErrorResponse(binding.model, result, params)
        }
        continue
      }

      models[binding.model] = result.model
      if (binding.as && binding.as !== binding.model) {
        models[binding.as] = result.model
      }

      attachBoundModel(req, binding.model, binding.as, result.model, attachToRequest)
    }

    // Add models and errors to request context
    req.models = models
    req.modelErrors = errors

    return next()
  }
}

/**
 * Single model binding middleware
 */
export function bindModel(
  modelName: string,
  parameterName: string,
  options: {
    required?: boolean
    as?: string
    failOnError?: boolean
  } = {},
): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
  const {
    required = true,
    as,
    failOnError = true,
  } = options

  return createModelBindingMiddleware(
    [
      {
        model: modelName,
        parameter: parameterName,
        required,
        as,
      },
    ],
    { failOnError, attachToRequest: true },
  )
}

/**
 * Route parameter model binding decorator (supports both TC39 stage-3 and legacy experimental decorators).
 */
export function withModelBinding<TPath extends string>(
  bindings: ModelBindingRef[],
): any {
  // Hoist middleware creation once at decoration time instead of per request
  const middleware = createModelBindingMiddleware(bindings, {
    failOnError: true,
    attachToRequest: true,
  })

  return function (
    targetOrMethod: any,
    propertyKeyOrContext: any,
    descriptor?: PropertyDescriptor,
  ): any {
    // TC39 stage-3 method decorator: (originalMethod, context)
    if (typeof targetOrMethod === 'function' && descriptor === undefined) {
      const originalMethod = targetOrMethod
      return async function (
        this: any,
        req: EnhancedRequest & { params: ExtractRouteParams<TPath> },
        ...args: any[]
      ) {
        return await middleware(req, () => Promise.resolve(originalMethod.call(this, req, ...args)))
      }
    }

    // Legacy experimental method decorator: (target, propertyKey, descriptor)
    if (!descriptor) {
      descriptor = Object.getOwnPropertyDescriptor(targetOrMethod, propertyKeyOrContext)
    }
    const originalMethod = descriptor?.value
    if (!descriptor || typeof originalMethod !== 'function') {
      throw new TypeError('@withModelBinding can only decorate methods')
    }

    descriptor.value = async function (
      req: EnhancedRequest & { params: ExtractRouteParams<TPath> },
      ...args: any[]
    ) {
      // Delegate directly into middleware's `next` so custom 302 redirects,
      // headers, and non-200 responses from either error handlers or the
      // decorated method are preserved intact.
      return await middleware(req, () => Promise.resolve(originalMethod.call(this, req, ...args)))
    }

    return descriptor
  }
}

/**
 * Model binding utilities for middleware
 */
export const ModelBindingUtils = {
  /**
   * Create middleware for a specific model type
   */
  forModel<T>(
    modelName: string,
    paramName: string,
    options: {
      validator?: (model: T) => boolean | Promise<boolean>
      transformer?: (model: T) => T | Promise<T>
      cache?: boolean
    } = {},
  ) {
    return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
      const paramValue = req.params?.[paramName]
      if (!paramValue) {
        return new Response('Missing required parameter', { status: 400 })
      }

      const result = await modelRegistry.resolve<T>(
        modelName,
        { [paramName]: paramValue, ...req.params },
        req,
      )

      if (result.model === null) {
        return modelRegistry.createErrorResponse(modelName, result, req.params || {})
      }

      let model: T = result.model as T

      // Apply custom validation
      if (options.validator && !(await options.validator(model))) {
        return new Response('Model validation failed', { status: 422 })
      }

      // Apply custom transformation
      if (options.transformer) {
        model = await options.transformer(model)
      }

      // Attach safely (never clobbering req.user or built-in Request properties)
      attachBoundModel(req, modelName, undefined, model, true)

      return next()
    }
  },

  /**
   * Create middleware that binds multiple models
   */
  multiple(bindings: Array<{ model: string, param: string, required?: boolean }>): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
    return createModelBindingMiddleware(
      bindings.map(binding => ({
        model: binding.model,
        parameter: binding.param,
        required: binding.required ?? true,
      })),
    )
  },

  /**
   * Create middleware that validates model ownership (fails closed on missing owner field)
   */
  requireOwnership<T extends { userId?: string | number }>(
    modelName: string,
    userIdField: string = 'userId',
  ) {
    return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
      const model = (req.models?.[modelName] ?? (!RESERVED_REQUEST_PROPS.has(modelName) ? (req as any)[modelName] : undefined)) as T | undefined
      if (!model) {
        return new Response(`Model '${modelName}' not found in request`, { status: 500 })
      }

      const userId = req.user?.id
      if (userId === undefined || userId === null || userId === '') {
        return new Response('Authentication required', { status: 401 })
      }

      const modelUserId = (model as any)?.[userIdField]
      if (modelUserId === undefined || modelUserId === null || String(modelUserId) !== String(userId)) {
        return new Response('Access denied', { status: 403 })
      }

      return next()
    }
  },

  /**
   * Create middleware that caches resolved models with a bounded TTL cache.
   * Re-runs any validator configured on `modelRegistry` on every cache hit.
   */
  withCache(
    modelName: string,
    paramName: string,
    options: {
      ttl?: number
      maxEntries?: number
      keyGenerator?: (params: Record<string, string>) => string
    } = {},
  ) {
    const ttl = options.ttl ?? 60_000
    const maxEntries = options.maxEntries ?? 500
    const localCache = new Map<string, { model: any, expiresAt: number }>()

    return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
      const paramValue = req.params?.[paramName]
      if (!paramValue) {
        return new Response('Missing required parameter', { status: 400 })
      }

      const params = { [paramName]: paramValue, ...req.params }
      const cacheKey = options.keyGenerator
        ? options.keyGenerator(params)
        : `${modelName}:${paramName}=${encodeURIComponent(paramValue)}`

      const now = Date.now()
      const cached = localCache.get(cacheKey)
      if (cached && now < cached.expiresAt) {
        const config = modelRegistry.get(modelName)
        if (config?.validator) {
          const validationResult = await config.validator(cached.model, params, req)
          if (!validationResult.valid) {
            return modelRegistry.createErrorResponse(modelName, {
              model: null,
              error: validationResult.error || 'Model validation failed',
              status: validationResult.status || 422,
            }, params)
          }
        }
        const finalModel = config?.transformer
          ? await config.transformer(cached.model, params, req)
          : cached.model
        attachBoundModel(req, modelName, undefined, finalModel, true)
        return next()
      }
      if (cached) {
        localCache.delete(cacheKey)
      }

      // Resolve raw model when possible so cached entry retains fields for validator
      const config = modelRegistry.get(modelName)
      if (config) {
        let rawModel: any
        try {
          rawModel = await config.resolver(params, req)
        }
        catch (error) {
          return modelRegistry.createErrorResponse(modelName, {
            model: null,
            error: error instanceof Error ? error.message : 'Model resolution failed',
            status: 500,
          }, params)
        }

        if (rawModel === null || rawModel === undefined) {
          return modelRegistry.createErrorResponse(modelName, {
            model: null,
            error: `${modelName} not found`,
            status: 404,
          }, params)
        }

        if (localCache.size >= maxEntries && !localCache.has(cacheKey)) {
          const oldest = localCache.keys().next().value
          if (oldest !== undefined)
            localCache.delete(oldest)
        }
        localCache.set(cacheKey, { model: rawModel, expiresAt: now + ttl })

        if (config.validator) {
          const validationResult = await config.validator(rawModel, params, req)
          if (!validationResult.valid) {
            return modelRegistry.createErrorResponse(modelName, {
              model: null,
              error: validationResult.error || 'Model validation failed',
              status: validationResult.status || 422,
            }, params)
          }
        }

        const finalModel = config.transformer
          ? await config.transformer(rawModel, params, req)
          : rawModel
        attachBoundModel(req, modelName, undefined, finalModel, true)
        return next()
      }

      const result = await modelRegistry.resolve(modelName, params, req)
      if (result.model === null) {
        return modelRegistry.createErrorResponse(modelName, result, req.params || {})
      }

      attachBoundModel(req, modelName, undefined, result.model, true)
      return next()
    }
  },

  /**
   * Create middleware that handles optional model binding
   */
  optional(modelName: string, paramName: string) {
    return async (req: EnhancedRequest, next: () => Promise<Response>): Promise<Response> => {
      const paramValue = req.params?.[paramName]
      if (!paramValue) {
        attachBoundModel(req, modelName, undefined, null, true)
        return next()
      }

      const result = await modelRegistry.resolve(
        modelName,
        { [paramName]: paramValue, ...req.params },
        req,
      )

      // For optional bindings, we don't fail on resolution errors
      attachBoundModel(req, modelName, undefined, result.model || null, true)

      return next()
    }
  },
}

/**
 * Model binding middleware factory
 */
export class ModelBindingFactory {
  /**
   * Create binding for user model (stored on req.models.user and req.targetUser so req.user is never clobbered)
   */
  static user(paramName: string = 'id', as: string = 'targetUser'): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
    return bindModel('user', paramName, { as, required: true })
  }

  /**
   * Create binding for post model
   */
  static post(paramName: string = 'postId', as: string = 'post'): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
    return bindModel('post', paramName, { as, required: true })
  }

  /**
   * Create binding for category model
   */
  static category(paramName: string = 'categoryId', as: string = 'category'): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
    return bindModel('category', paramName, { as, required: true })
  }

  /**
   * Create binding for any resource with ownership validation
   */
  static ownedResource(
    modelName: string,
    paramName: string,
    userIdField: string = 'userId',
  ): Array<(req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response>> {
    return [
      bindModel(modelName, paramName),
      ModelBindingUtils.requireOwnership(modelName, userIdField),
    ] as const
  }

  /**
   * Create nested resource bindings (e.g., user -> posts)
   */
  static nested(
    parentModel: string,
    parentParam: string,
    childModel: string,
    childParam: string,
  ): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
    return createModelBindingMiddleware([
      {
        model: parentModel,
        parameter: parentParam,
        required: true,
      },
      {
        model: childModel,
        parameter: childParam,
        required: true,
      },
    ])
  }
}

/**
 * Type-safe model binding helpers
 */
export const TypedModelBinding = {
  /**
   * Create a typed model binding that preserves route parameter types
   */
  create<TPath extends string>(
    bindings: Array<{
      model: string
      param: keyof ExtractRouteParams<TPath>
      required?: boolean
      as?: string
    }>,
  ): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
    return createModelBindingMiddleware(
      bindings.map(binding => ({
        model: binding.model,
        parameter: String(binding.param),
        required: binding.required ?? true,
        as: binding.as,
      })),
    )
  },

  /**
   * Create a single typed model binding
   */
  single<TPath extends string>(
    modelName: string,
    param: keyof ExtractRouteParams<TPath>,
    options: {
      required?: boolean
      as?: string
    } = {},
  ): (req: EnhancedRequest, next: () => Promise<Response>) => Promise<Response> {
    return bindModel(modelName, String(param), options)
  },
}
