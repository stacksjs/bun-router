import type { ActionHandler, EnhancedRequest, HTTPMethod, MiddlewareHandler, MiddlewareReference, ResponseStatus, Route, TypedRouteHandler, WebSocketConfig } from '../types'
import type { KnownRouteName } from '../types/registry'
import type { RequiresParams, UrlParams } from '../url'
import { registerApiRoutes } from './api-routes'
import { registerFileBasedRouting } from './file-based-routing'
import { registerFileStreaming } from './file-streaming'
import { registerGroupOrganization } from './group-organization'
import { registerHttpMethods, registerRedirectMethods } from './http-methods'
import { registerMiddlewareHandling } from './middleware'
import { registerModelBinding } from './model-binding'
import { registerOptimizedRouteMatching } from './optimized-route-matching'
import { registerRouteBuilding } from './route-building'
import { registerRouteMatching } from './route-matching'
import { Router } from './router'
import { registerServerHandling } from './server'
import { registerViewRendering } from './view-rendering'
import { registerWebSocketHandling } from './websocket'
import '../types'

// Register the complete Router prototype once. The package root builds on this
// initializer with fluent and standalone helpers, while the runtime entry can
// import the serving surface without evaluating those unrelated modules.
registerHttpMethods(Router)
registerRedirectMethods(Router)
registerRouteMatching(Router)
registerOptimizedRouteMatching(Router)
registerMiddlewareHandling(Router)
registerViewRendering(Router)
registerWebSocketHandling(Router)
registerFileStreaming(Router)
registerGroupOrganization(Router)
registerServerHandling(Router)
registerRouteBuilding(Router)
registerModelBinding(Router)
registerFileBasedRouting(Router)
registerApiRoutes(Router)

export { Router }
export { applyRequestEnhancements } from './router'

declare module './router' {
  interface Router {
    stream: (
      callback: () => Generator<string | Uint8Array, void, unknown> | AsyncGenerator<string | Uint8Array, void, unknown>,
      status?: number,
      headers?: Record<string, string>
    ) => Response

    streamJson: <T>(
      data: Record<string, Iterable<T> | AsyncIterable<T>>,
      status?: number,
      headers?: Record<string, string>
    ) => Response

    eventStream: (
      callback: () => Generator<{ data: unknown, event?: string, id?: string, retry?: number }, void, unknown> | AsyncGenerator<{ data: unknown, event?: string, id?: string, retry?: number }, void, unknown>,
      headers?: Record<string, string>
    ) => Response

    streamDownload: (
      callback: () => Generator<string | Uint8Array, void, unknown> | AsyncGenerator<string | Uint8Array, void, unknown>,
      filename: string,
      headers?: Record<string, string>
    ) => Response

    streamFile: (
      filePath: string,
      request: Request | EnhancedRequest,
      options?: {
        contentType?: string
        enableRanges?: boolean
        chunkSize?: number
        root?: string
      }
    ) => Promise<Response>

    streamFileWithRanges: (
      filePath: string,
      req: Request | EnhancedRequest,
      options?: {
        contentType?: string
        chunkSize?: number
        root?: string
      },
    ) => Promise<Response>

    streamResponse: (
      generator: () => AsyncGenerator<string | Uint8Array, void, unknown>,
      options?: { headers?: Record<string, string>, status?: number }
    ) => Response

    transformStream: (
      transformer: (chunk: string | Uint8Array) => string | Uint8Array | Promise<string | Uint8Array>,
      options?: { headers?: Record<string, string>, status?: number }
    ) => (req: Request) => Response

    model: <T>(
      key: string,
      modelClass: string | ((_value: string) => Promise<T | null>),
      callback?: (model: T | null) => Response | null
    ) => Router

    implicitBinding: () => MiddlewareHandler
    missing: (callback: (req: EnhancedRequest) => Response | Promise<Response>) => MiddlewareHandler
    scopedBindings: (bindings: Record<string, string>) => MiddlewareHandler
    clearModelCache: (modelName?: string) => Router

    getModelStats: () => {
      totalEntries: number
      validEntries: number
      expiredEntries: number
      models: number
    }

    readonly modelRegistry: {
      has: (name: string) => boolean
      register: <_T>(name: string, config: any) => void
      resolve: <_T>(modelName: string, params: Record<string, string>, req?: any) => Promise<any>
      createErrorResponse: (modelName: string, result: any, params: Record<string, string>) => Response
      clearCache: (modelName: string, params?: Record<string, string>) => void
      clearAllCache: () => void
      getCacheStats: () => any
    }

    matchRoute(path: string, method: string, domain?: string): { route: Route, params: Record<string, string> } | undefined
    getAllowedMethods(path: string, domain?: string): string[]
    clearRouteCache: () => void
    getCacheStats: () => any
    getRouteStats: () => any
    warmRouteCache: (commonPaths: Array<{ path: string, method: string }>) => void
    getRoutesByMethod: () => any
    getRouteConflicts: () => any
    rebuildRouteCompiler: () => void
    optimizeRoutes: (usageStats?: Record<string, number>) => void
    addRouteToCompiler: (route: Route) => void
    initializeRouteCompiler: () => void

    health: () => Router
    renderView: (view: string, data?: Record<string, unknown>, options?: { layout?: string }) => Promise<string>
    view: (path: string, view: string, data?: Record<string, unknown>, options?: { layout?: string, status?: ResponseStatus, headers?: Record<string, string> }) => Router
    withoutNativeDispatch: () => Router

    where: ((_param: string, _pattern: string | RegExp) => Router) & ((constraints: Record<string, string | RegExp>) => Router)
    whereNumber: (param: string) => Router
    whereAlpha: (param: string) => Router
    whereAlphaNumeric: (param: string) => Router
    whereUuid: (param: string) => Router
    whereIn: (param: string, values: string[]) => Router
    domain: {
      (domain: string, callback: () => Promise<void>): Promise<Router>
      (domain: string, callback: () => void): Router
    }

    resource: (name: string, handlers: string | {
      index?: ActionHandler
      show?: ActionHandler
      store?: ActionHandler
      update?: ActionHandler
      destroy?: ActionHandler
      create?: ActionHandler
      edit?: ActionHandler
    }, type?: 'api' | 'web') => Router

    head: {
      <TPath extends string>(path: TPath, handler: TypedRouteHandler<TPath>, type?: 'api' | 'web', name?: string, middleware?: (MiddlewareReference | MiddlewareHandler)[]): Router
      <TPath extends string>(path: TPath, handler: ActionHandler<TPath>, type?: 'api' | 'web', name?: string, middleware?: (MiddlewareReference | MiddlewareHandler)[]): Router
    }
    onError(handler: (error: Error, req?: EnhancedRequest) => Response | Promise<Response>): Router
    onNotFound(handler: (req: EnhancedRequest) => Response | Promise<Response>): Router
    onMethodNotAllowed(handler: (req: EnhancedRequest, allowed: string[]) => Response | Promise<Response>): Router
    mount(prefix: string, subRouter: Router): Router
    redirect(url: string, status?: 301 | 302 | 303 | 307 | 308): Response
    permanentRedirect(url: string): Response
    redirectRoute(from: string, to: string, status?: 301 | 302 | 303 | 307 | 308): Router
    permanentRedirectRoute(from: string, to: string): Router
    fallback(handler: ActionHandler): Router
    route<TName extends KnownRouteName>(
      name: TName,
      ...rest: RequiresParams<TName> extends true ? [params: UrlParams<TName>] : [params?: UrlParams<TName>]
    ): string
    name: {
      (prefix: string, callback: () => Promise<void>): Promise<Router>
      (prefix: string, callback: () => void): Router
    }
    prefix: {
      (prefix: string, callback: () => Promise<void>): Promise<Router>
      (prefix: string, callback: () => void): Router
    }
    pattern(name: string, pattern: string): Router
    controller: {
      (controller: string | (new (...args: never[]) => object), callback: () => Promise<void>): Promise<Router>
      (controller: string | (new (...args: never[]) => object), callback: () => void): Router
    }
    websocket(config: WebSocketConfig): Router
    publish(topic: string, data: string | ArrayBuffer | Uint8Array, compress?: boolean): number
    subscriberCount(topic: string): number
    upgrade<T = Record<string, unknown>>(request: Request, options?: { headers?: Record<string, string>, data?: T }): boolean
    reload(): Promise<void>
    routesFrom(dir: string): Router
    disableApiRoutes(): Router
    disableFileRouting(): Router
    buildBunServeRoutes(): Record<string, any>
    stop(options?: boolean | { closeActiveConnections?: boolean, drainTimeoutMs?: number, onShutdown?: () => void | Promise<void> }): Promise<void>
  }
}
