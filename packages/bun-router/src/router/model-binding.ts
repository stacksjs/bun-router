import type {
  EnhancedRequest,
  MiddlewareHandler,
  NextFunction,
} from '../types'
import type { Router } from './router'
import { ModelNotFoundError } from '../model-binding'
import { ModelRegistry } from '../model-binding/model-registry'

const routerRegistries = new WeakMap<Router, ModelRegistry>()

const HARD_RESERVED_REQUEST_PROPS = new Set([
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

function getRouterModelRegistry(router: Router): ModelRegistry {
  let registry = routerRegistries.get(router)
  if (!registry) {
    registry = new ModelRegistry()
    routerRegistries.set(router, registry)
  }
  return registry
}

/**
 * Model binding extension for Router class
 */
export function registerModelBinding(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Per-router ModelRegistry (isolated per Router instance to prevent cross-router pollution).
     */
    modelRegistry: {
      get(this: Router): ModelRegistry {
        return getRouterModelRegistry(this)
      },
      set(this: Router, registry: ModelRegistry): void {
        routerRegistries.set(this, registry)
      },
      configurable: true,
    },

    /**
     * Laravel-style Route::model() - Explicit binding
     * Explicitly bind a route parameter to a model
     */
    model: {
      value<T>(
        this: Router,
        key: string,
        modelClass: string | ((_value: string) => Promise<T | null>),
        callback?: (model: T | null) => Response | null,
      ): Router {
        if (typeof modelClass === 'string') {
          this.modelRegistry.register(key, {
            resolver: async (params: Record<string, string>) => {
              console.warn(`Model class ${modelClass} not implemented`)
              return { id: params[key], modelClass }
            },
            errorHandling: callback
              ? {
                  notFound: (_params: Record<string, string>) => callback(null) || new Response('Not Found', { status: 404 }),
                }
              : undefined,
          })
        }
        else {
          this.modelRegistry.register(key, {
            resolver: async (params: Record<string, string>) => {
              const value = params[key]
              if (!value)
                return null
              return modelClass(value)
            },
            errorHandling: callback
              ? {
                  notFound: (_params: Record<string, string>) => callback(null) || new Response('Not Found', { status: 404 }),
                }
              : undefined,
          })
        }
        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Laravel-style implicit binding middleware
     * Automatically resolves models based on route parameters
     */
    implicitBinding: {
      value(this: Router): MiddlewareHandler {
        return async (req: EnhancedRequest, next: NextFunction): Promise<Response> => {
          if (!req.params) {
            const result = await next()
            return result || new Response('Not Found', { status: 404 })
          }

          for (const [paramName] of Object.entries(req.params)) {
            if (this.modelRegistry.has(paramName)) {
              try {
                const result = await this.modelRegistry.resolve(paramName, req.params, req)

                if (result.model === null) {
                  if (result.status === 500) {
                    return new Response(JSON.stringify({
                      error: 'Internal Server Error',
                      message: result.error || 'Model resolution failed',
                    }), {
                      status: 500,
                      headers: { 'Content-Type': 'application/json' },
                    })
                  }
                  // Respect ALL error statuses (401, 403, 404, 422, etc.) instead of falling through
                  return this.modelRegistry.createErrorResponse(paramName, result, req.params)
                }
                else {
                  if (!req.models) {
                    req.models = {}
                  }
                  req.models[paramName] = result.model

                  // Never overwrite reserved Request properties or an already-authenticated req.user
                  const isProtectedAuthUser = paramName === 'user' && (req as any).user !== undefined
                  if (!HARD_RESERVED_REQUEST_PROPS.has(paramName) && !isProtectedAuthUser) {
                    Reflect.set(req, paramName, result.model)
                  }
                }
              }
              catch (error) {
                return new Response(JSON.stringify({
                  error: 'Internal Server Error',
                  message: error instanceof Error ? error.message : 'Model resolution failed',
                }), {
                  status: 500,
                  headers: { 'Content-Type': 'application/json' },
                })
              }
            }
          }

          const result = await next()
          return result || new Response('Not Found', { status: 404 })
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Laravel-style missing() method for customizing 404 / model-not-found responses.
     * Triggers on null responses, HTTP 404 responses, or ModelNotFoundError / 404 exceptions;
     * rethrows all non-404 errors (e.g. 500, 401, 422) instead of masking them as 404.
     */
    missing: {
      value(
        this: Router,
        callback: (req: EnhancedRequest) => Response,
      ): MiddlewareHandler {
        return async (req: EnhancedRequest, next: NextFunction): Promise<Response> => {
          try {
            const result = await next()
            if (!result || result.status === 404) {
              return callback(req)
            }
            return result
          }
          catch (error) {
            const isNotFound = error instanceof ModelNotFoundError
              || (error !== null && typeof error === 'object' && (error as { statusCode?: number }).statusCode === 404)
            if (isNotFound) {
              return callback(req)
            }
            throw error
          }
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Laravel-style scoped bindings
     * Verifies that resolved child models belong to their resolved parent model.
     * Supports ORM prototype getters and fails closed (404) if the declared parent FK is missing.
     */
    scopedBindings: {
      value(this: Router, bindings: Record<string, string>): MiddlewareHandler {
        return async (req: EnhancedRequest, next: NextFunction): Promise<Response> => {
          if (!req.params) {
            const result = await next()
            return result || new Response('Not Found', { status: 404 })
          }

          const hasPropertyOnObject = (obj: object, prop: string): boolean => {
            return prop in obj && !Object.hasOwn(Object.prototype, prop)
          }

          for (const [childParam, parentParam] of Object.entries(bindings)) {
            if (!req.params[childParam] || !req.params[parentParam]) {
              continue
            }

            const child = req.models?.[childParam] ?? (req as any)[childParam]
            const parent = req.models?.[parentParam] ?? (req as any)[parentParam]

            if (!child || !parent || typeof child !== 'object' || typeof parent !== 'object') {
              return new Response(JSON.stringify({
                error: 'Not Found',
                message: `${childParam} or ${parentParam} could not be resolved`,
              }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              })
            }

            const parentId = parent.id
            if (parentId === undefined || parentId === null) {
              return new Response(JSON.stringify({
                error: 'Not Found',
                message: `${parentParam} is missing an identifier`,
              }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              })
            }

            const camelFk = `${parentParam}Id`
            const snakeFk = `${parentParam}_id`
            const hasCamel = hasPropertyOnObject(child, camelFk)
            const hasSnake = hasPropertyOnObject(child, snakeFk)

            // Fail closed: declared parent relationship MUST have a matching FK on child
            const childFk = hasCamel ? child[camelFk] : (hasSnake ? child[snakeFk] : undefined)
            if (childFk === undefined || childFk === null || String(childFk) !== String(parentId)) {
              return new Response(JSON.stringify({
                error: 'Not Found',
                message: `${childParam} does not belong to ${parentParam}`,
              }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              })
            }
          }

          const result = await next()
          return result || new Response('Not Found', { status: 404 })
        }
      },
      writable: true,
      configurable: true,
    },

    /**
     * Clear model cache
     */
    clearModelCache: {
      value(modelName?: string): Router {
        if (modelName) {
          this.modelRegistry.clearCache(modelName)
        }
        else {
          this.modelRegistry.clearAllCache()
        }
        return this
      },
      writable: true,
      configurable: true,
    },

    /**
     * Get model registry statistics
     */
    getModelStats: {
      value() {
        return this.modelRegistry.getCacheStats()
      },
      writable: true,
      configurable: true,
    },
  })
}
