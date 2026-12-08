import type { ActionHandler, MiddlewareHandler, MiddlewareReference, RouteGroup } from '../types'
import type { Router } from './router'
import { joinPaths } from '../utils'
import { middlewareGroups } from './middleware-groups'

function settleGroupCallback<T>(
  router: Router,
  result: unknown,
  restore: () => void,
): T {
  if (result instanceof Promise) {
    return result.then(
      () => {
        restore()
        return router
      },
      (error: unknown) => {
        restore()
        throw error
      },
    ) as unknown as T
  }
  restore()
  return router as unknown as T
}

function normalizeGroupMiddleware(
  input: MiddlewareReference | MiddlewareHandler | (MiddlewareReference | MiddlewareHandler)[],
): (MiddlewareReference | MiddlewareHandler)[] {
  const list = Array.isArray(input) ? input : [input]
  return middlewareGroups.resolveAll(list)
}

/**
 * Route grouping and organization extension for Router class
 */
export function registerGroupOrganization(RouterClass: typeof Router): void {
  Object.defineProperties(RouterClass.prototype, {
    /**
     * Create a route group with shared attributes
     */
    group: {
      value(options: RouteGroup, callback: () => void | Promise<void>): Router {
        // Save the current group if there is one
        const previousGroup = this.currentGroup

        // Clone middleware array so inner `router.middleware()` never mutates the outer group
        const newGroup: RouteGroup = {
          ...previousGroup,
          ...(previousGroup?.middleware ? { middleware: [...previousGroup.middleware] } : {}),
        }

        // Handle prefix nesting
        if (options.prefix && previousGroup?.prefix) {
          newGroup.prefix = joinPaths(previousGroup.prefix, options.prefix)
        }
        else if (options.prefix) {
          newGroup.prefix = options.prefix
        }

        // Merge middleware (accepts string group name, single middleware, or array)
        if (options.middleware) {
          const expanded = normalizeGroupMiddleware(options.middleware as any)
          newGroup.middleware = [
            ...(newGroup.middleware || []),
            ...expanded,
          ]
        }

        // Set the new group
        this.currentGroup = newGroup

        let result: unknown
        try {
          result = callback() as unknown
        }
        catch (error) {
          this.currentGroup = previousGroup
          throw error
        }

        return settleGroupCallback<Router>(this, result, () => {
          this.currentGroup = previousGroup
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Create a route group with a name prefix
     */
    name: {
      value(prefix: string, callback: () => void | Promise<void>): Router {
        const previousGroup = this.currentGroup
        const prevPrefix = (previousGroup as any)?.namePrefix as string | undefined
        const combinedPrefix = prevPrefix ? `${prevPrefix}.${prefix}` : prefix

        const newGroup: RouteGroup & { namePrefix?: string } = {
          ...(previousGroup || {}),
          ...(previousGroup?.middleware ? { middleware: [...previousGroup.middleware] } : {}),
          namePrefix: combinedPrefix,
        }
        this.currentGroup = newGroup

        let result: unknown
        try {
          result = callback() as unknown
        }
        catch (error) {
          this.currentGroup = previousGroup
          throw error
        }

        return settleGroupCallback<Router>(this, result, () => {
          this.currentGroup = previousGroup
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Create a route group with a controller
     */
    controller: {
      value(controller: string | (new () => any), callback: () => void | Promise<void>): Router {
        const previousGroup = this.currentGroup
        const newGroup: RouteGroup = {
          ...(previousGroup || {}),
          ...(previousGroup?.middleware ? { middleware: [...previousGroup.middleware] } : {}),
          controller,
        }
        this.currentGroup = newGroup

        let result: unknown
        try {
          result = callback() as unknown
        }
        catch (error) {
          this.currentGroup = previousGroup
          throw error
        }

        return settleGroupCallback<Router>(this, result, () => {
          this.currentGroup = previousGroup
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Create a route group with a domain
     */
    domain: {
      value(domain: string, callback: () => void | Promise<void>): Router {
        const previousDomain = this.currentDomain
        this.currentDomain = domain

        let result: unknown
        try {
          result = callback() as unknown
        }
        catch (error) {
          this.currentDomain = previousDomain
          throw error
        }

        return settleGroupCallback<Router>(this, result, () => {
          this.currentDomain = previousDomain
        })
      },
      writable: true,
      configurable: true,
    },

    /**
     * Create a route group with a prefix
     */
    prefix: {
      value(prefix: string, callback: () => void | Promise<void>): Router {
        return this.group({ prefix }, callback)
      },
      writable: true,
      configurable: true,
    },

    /**
     * Create RESTful resource routes.
     * Collects all registered routes into `_lastRegisteredRoutes` so chained
     * `.middleware()` / `.whereNumber('id')` applies to EVERY route in the resource.
     */
    resource: {
      value(
        name: string,
        handler: string | { [key: string]: ActionHandler },
        type: 'api' | 'web' = 'api',
      ): Router {
        // Normalize leading/trailing slashes
        const cleanName = name.replace(/^\/+|\/+$/g, '')
        const pluralName = cleanName.endsWith('s') ? cleanName : `${cleanName}s`
        const singularName = cleanName.endsWith('s') && cleanName.length > 1 ? cleanName.slice(0, -1) : cleanName

        // Define the routes to create (PUT + PATCH for update)
        const routes = [
          { name: 'index', method: 'GET', path: `/${pluralName}`, action: 'index' },
          { name: 'create', method: 'GET', path: `/${pluralName}/create`, action: 'create' },
          { name: 'store', method: 'POST', path: `/${pluralName}`, action: 'store' },
          { name: 'show', method: 'GET', path: `/${pluralName}/{id}`, action: 'show' },
          { name: 'edit', method: 'GET', path: `/${pluralName}/{id}/edit`, action: 'edit' },
          { name: 'update', method: 'PUT', path: `/${pluralName}/{id}`, action: 'update' },
          { name: 'update', method: 'PATCH', path: `/${pluralName}/{id}`, action: 'update' },
          { name: 'destroy', method: 'DELETE', path: `/${pluralName}/{id}`, action: 'destroy' },
        ]

        const prevCollecting = this._collectingMultiRoutes
        this._collectingMultiRoutes = true
        this._lastRegisteredRoutes = []
        try {
          this.name(singularName, () => {
            for (const route of routes) {
              let routeHandler: ActionHandler

              if (typeof handler === 'string') {
                routeHandler = `${handler}${route.action.charAt(0).toUpperCase() + route.action.slice(1)}Action` as any
              }
              else {
                if (handler[route.action]) {
                  routeHandler = handler[route.action]
                }
                else {
                  continue
                }
              }

              switch (route.method) {
                case 'GET':
                  this.get(route.path, routeHandler, type, route.name)
                  break
                case 'POST':
                  this.post(route.path, routeHandler, type, route.name)
                  break
                case 'PUT':
                  this.put(route.path, routeHandler, type, route.name)
                  break
                case 'PATCH':
                  this.patch(route.path, routeHandler, type, route.name)
                  break
                case 'DELETE':
                  this.delete(route.path, routeHandler, type, route.name)
                  break
              }
            }
          })
        }
        finally {
          this._collectingMultiRoutes = prevCollecting
        }

        return this
      },
      writable: true,
      configurable: true,
    },
  })
}
