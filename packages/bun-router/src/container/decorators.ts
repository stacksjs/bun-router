/* eslint-disable ts/no-unsafe-function-type */
/**
 * Modern Dependency Injection Decorators
 */

import type { ResolutionContext } from './container'
import {
  Container,
  INJECT_METADATA_KEY,
  INJECTABLE_METADATA_KEY,
  OPTIONAL_METADATA_KEY,
  TAGGED_METADATA_KEY,
} from './container'

// The injection metadata keys MUST be the container's own symbols — this
// module previously declared its own `Symbol('inject')` etc., so metadata
// written by `@Inject` was invisible to `Container.getConstructorDependencies`
// (which reads with the container's symbols) and constructor injection
// silently resolved nothing. Re-exported for backward compatibility.
export { INJECT_METADATA_KEY, INJECTABLE_METADATA_KEY, OPTIONAL_METADATA_KEY, TAGGED_METADATA_KEY }

// Decorator-specific metadata keys
export const CONTROLLER_METADATA_KEY: unique symbol = Symbol('controller')
export const ROUTE_METADATA_KEY: unique symbol = Symbol('route')
export const MIDDLEWARE_METADATA_KEY: unique symbol = Symbol('middleware')
export const METHOD_MIDDLEWARE_METADATA_KEY: unique symbol = Symbol('methodMiddleware')
export const PARAM_METADATA_KEY: unique symbol = Symbol('param')

// Decorator metadata interfaces
export interface InjectableMetadata {
  token?: string | symbol
  scope?: 'singleton' | 'transient' | 'scoped' | 'request'
  tags?: string[]
}

export interface InjectMetadata {
  token: string | symbol | Function
  optional?: boolean
  tags?: string[]
  when?: (context: ResolutionContext) => boolean
}

export interface ControllerMetadata {
  prefix?: string
  middleware?: Function[]
  tags?: string[]
}

export interface RouteMetadata {
  method: string
  path: string
  middleware?: Function[]
  tags?: string[]
}

export interface ParamMetadata {
  type: 'param' | 'query' | 'body' | 'header' | 'cookie'
  key?: string
  token?: string | symbol | Function
  optional?: boolean
  transform?: (value: any) => any
  validate?: (value: any) => boolean
}

/**
 * Injectable decorator - marks a class as injectable
 */
export function Injectable(metadata: InjectableMetadata = {}): ClassDecorator {
  return (target: any) => {
    // Store metadata directly on the class
    target[INJECTABLE_METADATA_KEY] = metadata
    return target
  }
}

/**
 * Inject decorator - specifies dependency injection for constructor parameters
 */
export function Inject(token: string | symbol | Function, options?: {
  optional?: boolean
  tags?: string[]
  when?: (context: ResolutionContext) => boolean
}): ParameterDecorator {
  return function (target: any, _propertyKey: string | symbol | undefined, parameterIndex: number) {
    // For constructor parameter decorators, target is the prototype
    // We need to store metadata on the class constructor, not the prototype
    const classConstructor = target.constructor === Function ? target : target.constructor

    if (!classConstructor[INJECT_METADATA_KEY]) {
      classConstructor[INJECT_METADATA_KEY] = []
    }
    const metadata: InjectMetadata = {
      token,
      optional: options?.optional,
      tags: options?.tags,
      when: options?.when,
    }
    classConstructor[INJECT_METADATA_KEY][parameterIndex] = metadata
  }
}

/**
 * Optional decorator - marks a dependency as optional
 */
export function Optional(): ParameterDecorator {
  return (target: any, _propertyKey: string | symbol | undefined, parameterIndex: number) => {
    const classConstructor = target.constructor === Function ? target : target.constructor
    if (!classConstructor[OPTIONAL_METADATA_KEY]) {
      classConstructor[OPTIONAL_METADATA_KEY] = []
    }
    classConstructor[OPTIONAL_METADATA_KEY][parameterIndex] = true
  }
}

/**
 * Tagged decorator - injects services with specific tags
 */
export function Tagged(tag: string): ParameterDecorator {
  return function (target: any, _propertyKey: string | symbol | undefined, parameterIndex: number) {
    const classConstructor = target.constructor === Function ? target : target.constructor
    if (!classConstructor[TAGGED_METADATA_KEY]) {
      classConstructor[TAGGED_METADATA_KEY] = []
    }
    classConstructor[TAGGED_METADATA_KEY][parameterIndex] = tag
  }
}

/**
 * Controller decorator - marks a class as a controller
 */
export function Controller(prefix?: string, options?: {
  middleware?: Function[]
  tags?: string[]
}): ClassDecorator {
  return function (target: any) {
    const metadata: ControllerMetadata = {
      prefix: prefix || '',
      middleware: options?.middleware || [],
      tags: options?.tags || [],
    }
    target[CONTROLLER_METADATA_KEY] = metadata
    return target
  }
}

/**
 * HTTP method decorators
 */
export function Get(path: string = '', options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return createRouteDecorator('GET', path, options)
}

export function Post(path: string = '', options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return createRouteDecorator('POST', path, options)
}

export function Put(path: string = '', options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return createRouteDecorator('PUT', path, options)
}

export function Delete(path: string = '', options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return createRouteDecorator('DELETE', path, options)
}

export function Patch(path: string = '', options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return createRouteDecorator('PATCH', path, options)
}

export function Options(path: string = '', options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return createRouteDecorator('OPTIONS', path, options)
}

export function Head(path: string = '', options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return createRouteDecorator('HEAD', path, options)
}

function createRouteDecorator(method: string, path: string, options?: { middleware?: Function[], tags?: string[] }): MethodDecorator {
  return function (target: any, propertyKey: string | symbol, descriptor: PropertyDescriptor) {
    if (!target.constructor[ROUTE_METADATA_KEY]) {
      target.constructor[ROUTE_METADATA_KEY] = []
    }

    const metadata: RouteMetadata = {
      method,
      path,
      middleware: options?.middleware || [],
      tags: options?.tags || [],
    }

    target.constructor[ROUTE_METADATA_KEY].push({
      ...metadata,
      propertyKey,
      handler: descriptor.value,
    })

    return descriptor
  }
}

/**
 * UseMiddleware decorator - applies middleware to a class or method.
 * Stacking multiple `@UseMiddleware(...)` decorators preserves all middleware in declaration order.
 */
export function UseMiddleware(...middleware: Function[]): ClassDecorator & MethodDecorator {
  return function (target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor) {
    if (propertyKey && descriptor) {
      // Method decorator — merge with existing stacked method middleware (decorators evaluate bottom-up)
      if (!target.constructor[METHOD_MIDDLEWARE_METADATA_KEY]) {
        target.constructor[METHOD_MIDDLEWARE_METADATA_KEY] = new Map()
      }
      const existing: Function[] = target.constructor[METHOD_MIDDLEWARE_METADATA_KEY].get(propertyKey) ?? []
      target.constructor[METHOD_MIDDLEWARE_METADATA_KEY].set(propertyKey, [...middleware, ...existing])
    }
    else {
      // Class decorator — merge with existing stacked class middleware
      const existing: Function[] = Array.isArray(target[MIDDLEWARE_METADATA_KEY]) ? target[MIDDLEWARE_METADATA_KEY] : []
      target[MIDDLEWARE_METADATA_KEY] = [...middleware, ...existing]
    }
    return descriptor || target
  }
}

/**
 * Parameter decorators for route handlers
 */
export function Param(key?: string): ParameterDecorator {
  return createParamDecorator('param', key)
}

export function Query(key?: string): ParameterDecorator {
  return createParamDecorator('query', key)
}

export function Body(): ParameterDecorator {
  return createParamDecorator('body')
}

export function Header(key?: string): ParameterDecorator {
  return createParamDecorator('header', key)
}

export function Cookie(key?: string): ParameterDecorator {
  return createParamDecorator('cookie', key)
}

export function InjectParam(token: string | symbol | Function): ParameterDecorator {
  return createParamDecorator('param', undefined, token)
}

function createParamDecorator(
  type: 'param' | 'query' | 'body' | 'header' | 'cookie',
  key?: string,
  token?: string | symbol | Function,
): ParameterDecorator {
  return function (target: any, propertyKey: string | symbol | undefined, parameterIndex: number) {
    if (!target.constructor[PARAM_METADATA_KEY]) {
      target.constructor[PARAM_METADATA_KEY] = new Map()
    }

    if (!target.constructor[PARAM_METADATA_KEY].has(propertyKey)) {
      target.constructor[PARAM_METADATA_KEY].set(propertyKey, [])
    }

    const metadata: ParamMetadata = {
      type,
      key,
      token,
    }

    target.constructor[PARAM_METADATA_KEY].get(propertyKey)[parameterIndex] = metadata
  }
}

/**
 * Metadata reader utility class
 */
export class MetadataReader {
  static getInjectableMetadata(target: Function): InjectableMetadata | undefined {
    return (target as any)[INJECTABLE_METADATA_KEY]
  }

  static getInjectMetadata(target: Function): InjectMetadata[] {
    return (target as any)[INJECT_METADATA_KEY] || []
  }

  static getOptionalMetadata(target: Function): boolean[] {
    return (target as any)[OPTIONAL_METADATA_KEY] || []
  }

  static getTaggedMetadata(target: Function): string[] {
    return (target as any)[TAGGED_METADATA_KEY] || []
  }

  static getControllerMetadata(target: Function): ControllerMetadata | undefined {
    return (target as any)[CONTROLLER_METADATA_KEY]
  }

  static getAllRoutes(target: Function): any[] {
    return (target as any)[ROUTE_METADATA_KEY] || []
  }

  static getMiddlewareMetadata(target: Function, propertyKey?: string | symbol): Function[] {
    if (propertyKey) {
      const methodMiddleware = (target as any)[METHOD_MIDDLEWARE_METADATA_KEY]?.get(propertyKey)
      return methodMiddleware || []
    }
    const classMiddleware = (target as any)[MIDDLEWARE_METADATA_KEY]
    return Array.isArray(classMiddleware) ? classMiddleware : []
  }

  static getParamMetadata(target: Function, propertyKey: string | symbol): ParamMetadata[] {
    return (target as any)[PARAM_METADATA_KEY]?.get(propertyKey) || []
  }
}

/**
 * Modern Decorator Container
 */
export class DecoratorContainer extends Container {
  /**
   * Register a controller with automatic route discovery
   */
  registerController(controllerClass: Function): void {
    const metadata = MetadataReader.getControllerMetadata(controllerClass)
    if (!metadata) {
      throw new Error(`Class ${controllerClass.name} is not decorated with @Controller`)
    }

    // Register the controller as a service using the class constructor as token
    this.singleton(controllerClass, controllerClass as any)

    // Process routes
    const routes = MetadataReader.getAllRoutes(controllerClass)
    for (const _route of routes) {
      // Route registration logic would go here
      // This is a simplified version for the DI system
    }
  }

  /**
   * Enhanced resolve method that auto-registers `@Injectable` classes BEFORE resolving
   * (without catching/masking constructor or circular dependency errors).
   */
  resolve<T>(token: string | symbol | Function, context?: Partial<ResolutionContext>): T {
    if (typeof token === 'function' && !this.isBound(token)) {
      const metadata = MetadataReader.getInjectableMetadata(token)
      if (metadata) {
        const scope = metadata.scope || 'transient'
        const builder = this.bind<T>(token).to(token as new (..._args: any[]) => T)
        if (scope === 'singleton')
          builder.inSingletonScope()
        else if (scope === 'scoped')
          builder.inScopedScope()
        else if (scope === 'request')
          builder.inRequestScope()
        else
          builder.inTransientScope()
        if (metadata.tags?.length)
          builder.withTags(...metadata.tags)
        builder.build()
      }
    }

    return super.resolve<T>(token, context)
  }
}

// Export a default instance
export const decoratorContainer: DecoratorContainer = new DecoratorContainer()
