/**
 * IoC Container for Dependency Resolution
 *
 * Comprehensive dependency injection container with automatic resolution,
 * lifecycle management, and contextual binding support
 */

import { CircularDependencyException } from '../errors/router-errors'

// Extend Reflect with metadata methods
declare global {
  // eslint-disable-next-line ts/no-namespace
  namespace Reflect {
    function getMetadata(_metadataKey: any, _target: any, _propertyKey?: string | symbol): any
    function defineMetadata(_metadataKey: any, _metadataValue: any, _target: any, _propertyKey?: string | symbol): void
  }
}

// Container binding types
export type BindingScope = 'singleton' | 'transient' | 'scoped' | 'request'

// Token can be a string, symbol, function, constructor, or generic Function
// eslint-disable-next-line ts/no-unsafe-function-type
export type Token = string | symbol | ((...args: any[]) => any) | (new (...args: any[]) => any) | Function

/**
 * Compile-time typed injection token so `container.resolve(TOKEN)` infers `T`
 * without manual generic annotations.
 */
export type TypedToken<T> = symbol & { readonly __tokenType?: T }

/**
 * Create a unique typed DI token.
 */
export function createToken<T>(description: string): TypedToken<T> {
  return Symbol(description) as TypedToken<T>
}

export interface BindingMetadata {
  scope: BindingScope
  tags?: string[]
  when?: (context: ResolutionContext) => boolean
  factory?: (..._args: any[]) => any
  dependencies?: Token[]
  lazy?: boolean
  decorators?: ((..._args: any[]) => any)[]
  onDestroy?: (instance: any) => void | Promise<void>
}

export interface Binding<T = any> {
  token: Token
  implementation?: new (...args: any[]) => T
  instance?: T
  factory?: (...args: any[]) => T
  value?: T
  metadata: BindingMetadata
}

export interface ResolutionContext {
  container: Container
  scopeContainer?: Container
  token: Token
  parent?: ResolutionContext
  environment?: string
  requestId?: string
  depth: number
  resolving: Set<Token>
}

export interface ContainerOptions {
  autoRegister?: boolean
  strictMode?: boolean
  maxDepth?: number
  enableDecorators?: boolean
  enableInterception?: boolean
  defaultScope?: BindingScope
}

// Dependency injection decorators
export const INJECTABLE_METADATA_KEY: unique symbol = Symbol('injectable')
export const INJECT_METADATA_KEY: unique symbol = Symbol('inject')
export const OPTIONAL_METADATA_KEY: unique symbol = Symbol('optional')
export const TAGGED_METADATA_KEY: unique symbol = Symbol('tagged')

// Decorator metadata
export interface InjectableMetadata {
  token?: string | symbol
  scope?: BindingScope
  tags?: string[]
}

export interface InjectMetadata {
  token: Token
  optional?: boolean
  tags?: string[]
  when?: (context: ResolutionContext) => boolean
}

/**
 * Main IoC Container implementation
 */
export class Container {
  private bindings = new Map<Token, Binding>()
  // Tag → tokens index, maintained on register/unbind so tagged lookups
  // are O(matches) instead of scanning every binding
  private tagIndex = new Map<string, Set<Token>>()
  private instances = new Map<Token, any>()
  private scopedInstances = new Map<string, Map<Token, any>>()
  private interceptors = new Map<Token, ((..._args: any[]) => any)[]>()
  private parent?: Container
  private children = new Set<Container>()
  private scopeId?: string
  private options: Required<ContainerOptions>
  protected activeContext: ResolutionContext | null = null

  constructor(options: ContainerOptions = {}) {
    this.options = {
      autoRegister: options.autoRegister ?? true,
      strictMode: options.strictMode ?? false,
      maxDepth: options.maxDepth ?? 50,
      enableDecorators: options.enableDecorators ?? true,
      enableInterception: options.enableInterception ?? false,
      defaultScope: options.defaultScope ?? 'transient',
    }
  }

  /**
   * Bind a token to an implementation
   */
  bind<T>(token: Token): BindingBuilder<T> {
    return new BindingBuilder<T>(this, token)
  }

  /**
   * Register a binding
   */
  register<T>(binding: Binding<T>): this {
    // Re-registering a token replaces its tag index entries and evicts any stale singleton
    const existing = this.bindings.get(binding.token)
    if (existing?.metadata?.tags) {
      for (const tag of existing.metadata.tags) {
        this.tagIndex.get(tag)?.delete(binding.token)
      }
    }
    this.instances.delete(binding.token)

    this.bindings.set(binding.token, binding)

    if (binding.metadata?.tags) {
      for (const tag of binding.metadata.tags) {
        let tokens = this.tagIndex.get(tag)
        if (!tokens) {
          tokens = new Set()
          this.tagIndex.set(tag, tokens)
        }
        tokens.add(binding.token)
      }
    }
    return this
  }

  /**
   * Bind a singleton
   */
  singleton<T>(
    token: Token,
    implementation: new (...args: any[]) => T,
  ): Container {
    return this.bind<T>(token).to(implementation).inSingletonScope().build()
  }

  /**
   * Bind a transient
   */
  transient<T>(
    token: Token,
    implementation: new (...args: any[]) => T,
  ): Container {
    return this.bind<T>(token).to(implementation).inTransientScope().build()
  }

  /**
   * Bind a value
   */
  value<T>(token: Token, value: T): Container {
    return this.bind<T>(token).toValue(value).build()
  }

  /**
   * Bind a factory
   */
  factory<T>(
    token: Token,
    factory: (...args: any[]) => T,
  ): Container {
    return this.bind<T>(token).toFactory(factory).build()
  }

  /**
   * Resolve a dependency
   */
  resolve<T>(token: TypedToken<T>, context?: Partial<ResolutionContext>): T
  resolve<T>(token: abstract new (...args: never[]) => T, context?: Partial<ResolutionContext>): T
  resolve<T>(token: Token, context?: Partial<ResolutionContext>): T
  resolve<T>(token: Token, context?: Partial<ResolutionContext>): T {
    const active = this.activeContext
    const resolutionContext: ResolutionContext = {
      container: this,
      scopeContainer: context?.scopeContainer ?? active?.scopeContainer ?? (this.scopeId ? this : undefined),
      token,
      environment: context?.environment || active?.environment || 'development',
      requestId: context?.requestId ?? active?.requestId ?? this.scopeId,
      depth: context?.depth ?? active?.depth ?? 0,
      resolving: context?.resolving ?? active?.resolving ?? new Set(),
      parent: context?.parent ?? active ?? undefined,
    }

    return this.resolveInternal<T>(token, resolutionContext)
  }

  /**
   * Resolve a dependency asynchronously (awaits async factories and async dependencies).
   */
  async resolveAsync<T>(token: TypedToken<T>, context?: Partial<ResolutionContext>): Promise<T>
  async resolveAsync<T>(token: abstract new (...args: never[]) => T, context?: Partial<ResolutionContext>): Promise<T>
  async resolveAsync<T>(token: Token, context?: Partial<ResolutionContext>): Promise<T>
  async resolveAsync<T>(token: Token, context?: Partial<ResolutionContext>): Promise<T> {
    const resolved = this.resolve<T | Promise<T>>(token, context)
    return await resolved
  }

  /**
   * Resolve all instances of a token (useful for arrays of services)
   */
  resolveAll<T>(token: Token): T[] {
    // Direct binding plus anything tagged with the token (when it's a
    // string), deduplicated by token
    const tokens = new Set<Token>()
    if (this.bindings.has(token)) {
      tokens.add(token)
    }
    if (typeof token === 'string') {
      for (const tagged of this.tagIndex.get(token) ?? []) {
        tokens.add(tagged)
      }
    }

    return Array.from(tokens, t => this.resolve<T>(t))
  }

  /**
   * Resolve with tags
   */
  resolveTagged<T>(tag: string): T[] {
    const tokens = this.tagIndex.get(tag)
    if (!tokens || tokens.size === 0) {
      return []
    }
    return Array.from(tokens, token => this.resolve<T>(token))
  }

  /**
   * Get all bindings with a specific tag
   */
  getTaggedBindings<T>(tag: string): Binding<T>[] {
    const tokens = this.tagIndex.get(tag)
    if (!tokens || tokens.size === 0) {
      return []
    }
    const bindings: Binding<T>[] = []
    for (const token of tokens) {
      const binding = this.bindings.get(token)
      if (binding) {
        bindings.push(binding as Binding<T>)
      }
    }
    return bindings
  }

  /**
   * Add interceptor for a service (keyed by exact Token identity, never stringified)
   */
  addInterceptor<T>(token: Token, interceptor: (service: T) => T): void {
    let list = this.interceptors.get(token)
    if (!list) {
      list = []
      this.interceptors.set(token, list)
    }
    list.push(interceptor as (_service: any) => any)
  }

  /**
   * Register controller (basic implementation for compatibility)
   */
  registerController(controller: new (...args: any[]) => any): void {
    // Basic implementation - just register as singleton
    this.singleton(controller, controller)
  }

  /**
   * Get controller instance
   */
  getController<T>(controller: new (...args: any[]) => T): T {
    return this.resolve<T>(controller)
  }

  /**
   * Check if a token is bound
   */
  isBound(token: Token): boolean {
    return this.bindings.has(token) || (this.parent?.isBound(token) ?? false)
  }

  /**
   * Unbind a token
   */
  unbind(token: Token): this {
    const binding = this.bindings.get(token)
    if (binding?.metadata?.tags) {
      for (const tag of binding.metadata.tags) {
        this.tagIndex.get(tag)?.delete(token)
      }
    }
    this.bindings.delete(token)
    this.instances.delete(token)
    return this
  }

  /**
   * Create a child container
   */
  createChild(options?: ContainerOptions): Container {
    const child = new Container({ ...this.options, ...options })
    child.parent = this
    this.children.add(child)
    return child
  }

  /**
   * Create a scoped container
   */
  createScope(scopeId: string): Container {
    const scope = this.createChild()
    scope.scopeId = scopeId
    scope.scopedInstances.set(scopeId, new Map())
    return scope
  }

  /**
   * Dispose a specific scope (or this container's own scope), invoking lifecycle
   * cleanup hooks (`onDestroy`, `dispose`, or `Symbol.dispose`) on scoped instances.
   */
  disposeScope(scopeId?: string): void {
    const id = scopeId ?? this.scopeId
    if (!id)
      return
    const scopedMap = this.scopedInstances.get(id)
    if (scopedMap) {
      for (const [token, instance] of scopedMap) {
        this.invokeDestroyHookSync(token, instance)
      }
      this.scopedInstances.delete(id)
    }
  }

  /**
   * Dispose this container and detach from parent, invoking destroy hooks on
   * all managed singleton and scoped instances.
   */
  dispose(): void {
    for (const child of Array.from(this.children)) {
      child.dispose()
    }
    this.children.clear()
    for (const scopeId of Array.from(this.scopedInstances.keys())) {
      this.disposeScope(scopeId)
    }
    for (const [token, instance] of this.instances) {
      this.invokeDestroyHookSync(token, instance)
    }
    this.parent?.children.delete(this)
    this.clear()
  }

  /**
   * Asynchronously dispose this container and children (awaits async `onDestroy`,
   * `dispose`, or `Symbol.asyncDispose` hooks).
   */
  async disposeAsync(): Promise<void> {
    for (const child of Array.from(this.children)) {
      await child.disposeAsync()
    }
    this.children.clear()
    for (const [scopeId, scopedMap] of Array.from(this.scopedInstances.entries())) {
      for (const [token, instance] of scopedMap) {
        await this.invokeDestroyHookAsync(token, instance)
      }
      this.scopedInstances.delete(scopeId)
    }
    for (const [token, instance] of this.instances) {
      await this.invokeDestroyHookAsync(token, instance)
    }
    this.parent?.children.delete(this)
    this.clear()
  }

  /**
   * Check whether a bound token in this container or an ancestor carries `tag`.
   */
  hasTokenTag(token: Token, tag: string): boolean {
    const binding = this.bindings.get(token)
    if (binding) {
      return binding.metadata.tags?.includes(tag) ?? false
    }
    return this.parent?.hasTokenTag(token, tag) ?? false
  }

  private invokeDestroyHookSync(token: Token, instance: any): void {
    if (!instance || (typeof instance !== 'object' && typeof instance !== 'function'))
      return
    try {
      const binding = this.bindings.get(token)
      if (binding?.metadata?.onDestroy) {
        binding.metadata.onDestroy(instance)
        return
      }
      if (typeof instance.onDestroy === 'function') {
        instance.onDestroy()
      }
      else if (typeof instance[Symbol.dispose] === 'function') {
        instance[Symbol.dispose]()
      }
      else if (typeof instance.dispose === 'function') {
        instance.dispose()
      }
    }
    catch (error) {
      console.error(`Error disposing instance for ${this.tokenToString(token)}:`, error)
    }
  }

  private async invokeDestroyHookAsync(token: Token, instance: any): Promise<void> {
    if (!instance || (typeof instance !== 'object' && typeof instance !== 'function'))
      return
    try {
      const binding = this.bindings.get(token)
      if (binding?.metadata?.onDestroy) {
        await binding.metadata.onDestroy(instance)
        return
      }
      if (typeof instance.onDestroy === 'function') {
        await instance.onDestroy()
      }
      else if (typeof instance[Symbol.asyncDispose] === 'function') {
        await instance[Symbol.asyncDispose]()
      }
      else if (typeof instance[Symbol.dispose] === 'function') {
        instance[Symbol.dispose]()
      }
      else if (typeof instance.dispose === 'function') {
        await instance.dispose()
      }
    }
    catch (error) {
      console.error(`Error disposing instance for ${this.tokenToString(token)}:`, error)
    }
  }

  /**
   * Get all bindings
   */
  getBindings(): Map<Token, Binding> {
    return new Map(this.bindings)
  }

  /**
   * Clear all bindings and instances
   */
  clear(): this {
    this.bindings.clear()
    this.tagIndex.clear()
    this.instances.clear()
    this.scopedInstances.clear()
    return this
  }

  /**
   * Add interceptor (keyed by exact Token identity)
   */
  intercept<T>(
    token: Token,
    interceptor: (instance: T, context: ResolutionContext) => T,
  ): this {
    let list = this.interceptors.get(token)
    if (!list) {
      list = []
      this.interceptors.set(token, list)
    }
    list.push(interceptor)
    return this
  }

  /**
   * Internal resolution logic
   */
  protected resolveInternal<T>(token: Token, context: ResolutionContext): T {
    // Check for circular dependencies
    if (context.resolving.has(token)) {
      // Build the dependency chain for better error message
      const chain = Array.from(context.resolving).map(t => this.tokenToString(t))
      chain.push(this.tokenToString(token))
      throw new CircularDependencyException(chain)
    }

    // Check depth limit
    if (context.depth > this.options.maxDepth) {
      const chain = Array.from(context.resolving).map(t => this.tokenToString(t))
      throw new Error(
        `Maximum resolution depth exceeded (${this.options.maxDepth}).\n`
        + `This usually indicates a circular or very deep dependency chain.\n`
        + `Current resolution chain:\n${chain.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`,
      )
    }

    context.resolving.add(token)
    context.depth++
    const previousActive = this.activeContext
    this.activeContext = context

    try {
      // Try to resolve from current container
      const binding = this.bindings.get(token)

      if (binding) {
        // Check contextual conditions
        if (binding.metadata.when && !binding.metadata.when(context)) {
          throw new Error(`Contextual binding condition not met for: ${this.tokenToString(token)}`)
        }

        return this.createInstance<T>(binding, context)
      }

      // Try parent container — propagate resolving/depth/environment/requestId/parent/scopeContainer
      if (this.parent) {
        const parentContext: ResolutionContext = {
          container: this.parent,
          scopeContainer: context.scopeContainer ?? (this.scopeId ? this : undefined),
          token,
          environment: context.environment,
          requestId: context.requestId ?? this.scopeId,
          depth: context.depth,
          resolving: new Set(context.resolving),
          parent: context.parent,
        }
        // Remove current token from parent's resolving copy because we haven't resolved it yet
        parentContext.resolving.delete(token)
        return this.parent.resolveInternal<T>(token, parentContext)
      }

      // Auto-registration attempt
      if (this.options.autoRegister && typeof token === 'function') {
        return this.autoRegisterAndResolve<T>(token as new (..._args: any[]) => T, context)
      }

      // Strict mode check
      if (this.options.strictMode) {
        throw new Error(`No binding found for: ${this.tokenToString(token)}`)
      }

      // Try to create instance directly
      if (typeof token === 'function') {
        return this.createInstanceFromConstructor<T>(token as new (..._args: any[]) => T, context)
      }

      throw new Error(`Cannot resolve: ${this.tokenToString(token)}`)
    }
    finally {
      this.activeContext = previousActive
      context.resolving.delete(token)
      context.depth--
    }
  }

  /**
   * Create instance from binding
   */
  protected createInstance<T>(binding: Binding<T>, context: ResolutionContext): T {
    let instance: T
    const scope = binding.metadata.scope

    // Check for existing singleton
    if (scope === 'singleton' && this.instances.has(binding.token)) {
      instance = this.instances.get(binding.token)
    }
    // Check for scoped or request-scoped instance ONLY when an actual scope/requestId exists
    // (avoids leaking unbounded entries into root.scopedInstances on unscoped resolve())
    else if ((scope === 'scoped' || scope === 'request') && (context.scopeContainer || this.scopeId || context.requestId)) {
      const scopeOwner = context.scopeContainer ?? this
      const effectiveScopeId = scopeOwner.scopeId || context.requestId!
      let scopedMap = scopeOwner.scopedInstances.get(effectiveScopeId)
      if (scopedMap?.has(binding.token)) {
        instance = scopedMap.get(binding.token)
      }
      else {
        instance = this.instantiateBinding<T>(binding, context)
        if (!scopedMap) {
          scopedMap = new Map()
          scopeOwner.scopedInstances.set(effectiveScopeId, scopedMap)
        }
        scopedMap.set(binding.token, instance)
      }
    }
    // Create new instance
    else {
      instance = this.instantiateBinding<T>(binding, context)

      // Store singleton
      if (scope === 'singleton') {
        this.instances.set(binding.token, instance)
      }
    }

    // Apply interceptors keyed by exact Token
    const interceptors = this.interceptors.get(binding.token)
    if (interceptors) {
      for (const interceptor of interceptors) {
        instance = (interceptor as (inst: T, ctx: ResolutionContext) => T)(instance, context)
      }
    }

    return instance
  }

  /**
   * Instantiate a binding eagerly or behind a lazy Proxy when `metadata.lazy` is true.
   */
  private instantiateBinding<T>(binding: Binding<T>, context: ResolutionContext): T {
    if (!binding.metadata.lazy || 'value' in binding || 'instance' in binding) {
      return this.createNewInstance<T>(binding, context)
    }

    let initialized = false
    let realInstance: any
    const materialize = (): any => {
      if (!initialized) {
        realInstance = this.createNewInstance<T>(binding, {
          ...context,
          resolving: new Set(),
          depth: 0,
        })
        initialized = true
      }
      return realInstance
    }

    return new Proxy({} as Record<PropertyKey, any>, {
      get(_target, prop) {
        const inst = materialize()
        const value = Reflect.get(inst, prop, inst)
        return typeof value === 'function' ? value.bind(inst) : value
      },
      set(_target, prop, value) {
        return Reflect.set(materialize(), prop, value)
      },
      has(_target, prop) {
        return Reflect.has(materialize(), prop)
      },
      ownKeys() {
        return Reflect.ownKeys(materialize())
      },
      getOwnPropertyDescriptor(_target, prop) {
        return Reflect.getOwnPropertyDescriptor(materialize(), prop)
      },
      getPrototypeOf() {
        return Reflect.getPrototypeOf(materialize())
      },
    }) as T
  }

  /**
   * Create new instance from binding (supports falsy values like `0`, `false`, `''`, `null`, `undefined`)
   */
  private createNewInstance<T>(binding: Binding<T>, context: ResolutionContext): T {
    if ('value' in binding) {
      return binding.value as T
    }

    if (binding.factory) {
      const dependencies = this.resolveDependencies(binding.metadata.dependencies || [], context)
      return binding.factory(...dependencies)
    }

    if ('instance' in binding) {
      return binding.instance as T
    }

    if (binding.implementation) {
      if (binding.metadata.dependencies && binding.metadata.dependencies.length > 0) {
        const dependencies = this.resolveDependencies(binding.metadata.dependencies, context)
        const Constructor = binding.implementation
        return new Constructor(...dependencies)
      }
      return this.createInstanceFromConstructor<T>(binding.implementation, context)
    }

    throw new Error(`Invalid binding configuration for: ${this.tokenToString(binding.token)}`)
  }

  /**
   * Create instance from constructor
   */
  private createInstanceFromConstructor<T>(
    constructor: new (...args: any[]) => T,
    context: ResolutionContext,
  ): T {
    const injectMeta = (Reflect.getMetadata?.(INJECT_METADATA_KEY, constructor) as InjectMetadata[] | undefined)
      ?? ((constructor as any)[INJECT_METADATA_KEY] as InjectMetadata[] | undefined)
    const optionalMeta = (Reflect.getMetadata?.(OPTIONAL_METADATA_KEY, constructor) as boolean[] | undefined)
      ?? ((constructor as any)[OPTIONAL_METADATA_KEY] as boolean[] | undefined)
    const taggedMeta = (Reflect.getMetadata?.(TAGGED_METADATA_KEY, constructor) as string[] | undefined)
      ?? ((constructor as any)[TAGGED_METADATA_KEY] as string[] | undefined)

    const dependencies = this.getConstructorDependencies(constructor)
    const maxLen = Math.max(
      dependencies.length,
      injectMeta?.length ?? 0,
      optionalMeta?.length ?? 0,
      taggedMeta?.length ?? 0,
    )

    const childContext: ResolutionContext = {
      ...context,
      parent: context,
    }

    const resolvedDependencies: any[] = []
    for (let i = 0; i < maxLen; i++) {
      const tag = taggedMeta?.[i]
      if (tag) {
        resolvedDependencies.push(this.resolveTagged(tag))
        continue
      }

      const dep = dependencies[i]
      const isOptional = Boolean(optionalMeta?.[i] || injectMeta?.[i]?.optional)

      if (dep === undefined) {
        resolvedDependencies.push(undefined)
        continue
      }

      if (isOptional && !this.isBound(dep) && typeof dep !== 'function') {
        resolvedDependencies.push(undefined)
        continue
      }

      try {
        resolvedDependencies.push(this.resolveInternal(dep, { ...childContext, token: dep }))
      }
      catch (err) {
        if (isOptional && !(err instanceof CircularDependencyException)) {
          resolvedDependencies.push(undefined)
        }
        else {
          throw err
        }
      }
    }

    const instance = new constructor(...resolvedDependencies)

    // Apply decorators if enabled
    if (this.options.enableDecorators) {
      this.applyDecorators(instance, constructor)
    }

    return instance
  }

  /**
   * Get constructor dependencies using reflection
   */
  private getConstructorDependencies(constructor: ((...args: any[]) => any) | (new (...args: any[]) => any)): Token[] {
    // Check for explicit metadata
    let injectMetadata = Reflect.getMetadata?.(INJECT_METADATA_KEY, constructor) as InjectMetadata[]
      || (constructor as any)[INJECT_METADATA_KEY] as InjectMetadata[]

    // If not found on the constructor itself, check the constructor property
    // For classes, the metadata might be stored on the constructor property
    if (!injectMetadata && (constructor as any).constructor) {
      injectMetadata = (constructor as any).constructor[INJECT_METADATA_KEY] as InjectMetadata[]
    }

    // Also check if this is a class and the metadata is on the class itself
    if (!injectMetadata && typeof constructor === 'function' && constructor.prototype) {
      // This is a class constructor, check if metadata is stored on the class
      const classMetadata = (constructor as any)[INJECT_METADATA_KEY] as InjectMetadata[]
      if (classMetadata) {
        injectMetadata = classMetadata
      }
    }

    // Final check: if this is a class, look for metadata on the class itself
    if (!injectMetadata && typeof constructor === 'function') {
      const directMetadata = (constructor as any)[INJECT_METADATA_KEY] as InjectMetadata[]
      if (directMetadata) {
        injectMetadata = directMetadata
      }
    }

    // Merge sparse @Inject metadata with TypeScript design:paramtypes so decorating
    // only one parameter (e.g. index 1) still resolves other typed parameters.
    const paramTypes = Reflect.getMetadata?.('design:paramtypes', constructor) as Token[] | undefined

    if (injectMetadata) {
      const mergedLen = Math.max(injectMetadata.length, paramTypes?.length ?? 0)
      const merged: Token[] = []
      for (let i = 0; i < mergedLen; i++) {
        if (injectMetadata[i]?.token !== undefined) {
          merged[i] = injectMetadata[i]!.token
        }
        else if (paramTypes && paramTypes[i] !== undefined) {
          merged[i] = paramTypes[i]!
        }
      }
      return merged
    }

    if (paramTypes) {
      return paramTypes
    }

    // Fallback to parsing constructor string (less reliable)
    return this.parseConstructorDependencies(constructor)
  }

  /**
   * Parse constructor dependencies from function string
   */
  private parseConstructorDependencies(constructor: ((...args: any[]) => any) | (new (...args: any[]) => any)): string[] {
    const constructorString = constructor.toString()
    const match = constructorString.match(/constructor\s*\(([^)]*)\)/)

    if (!match || !match[1]) {
      return []
    }

    return match[1]
      .split(',')
      .map(param => param.trim().split(':')[0].trim())
      .filter(param => param.length > 0)
  }

  /**
   * Resolve array of dependencies
   */
  private resolveDependencies(
    dependencies: Token[],
    context: ResolutionContext,
  ): any[] {
    const childContext: ResolutionContext = {
      ...context,
      parent: context,
    }
    return dependencies.map(dep => this.resolveInternal(dep, { ...childContext, token: dep }))
  }

  /**
   * Auto-register and resolve (calls createInstance directly so token already in context.resolving doesn't false-cycle)
   */
  private autoRegisterAndResolve<T>(
    constructor: new (...args: any[]) => T,
    context: ResolutionContext,
  ): T {
    // Check for injectable metadata
    const metadata = (Reflect.getMetadata?.(INJECTABLE_METADATA_KEY, constructor) as InjectableMetadata | undefined)
      ?? ((constructor as any)[INJECTABLE_METADATA_KEY] as InjectableMetadata | undefined)

    const binding: Binding<T> = {
      token: constructor,
      implementation: constructor,
      metadata: {
        scope: metadata?.scope || this.options.defaultScope,
        tags: metadata?.tags,
      },
    }

    this.register(binding)
    return this.createInstance<T>(binding, context)
  }

  /**
   * Apply decorators to instance
   */
  private applyDecorators(instance: any, constructor: ((..._args: any[]) => any) | (new (..._args: any[]) => any)): void {
    const decorators = Reflect.getMetadata?.('decorators', constructor) as ((..._args: any[]) => any)[]
    if (decorators) {
      for (const decorator of decorators) {
        decorator(instance)
      }
    }
  }

  /**
   * Check if binding has tag
   */
  private hasTag(binding: Binding, tag: string): boolean {
    return binding.metadata.tags?.includes(tag) ?? false
  }

  /**
   * Convert token to string for error messages
   */
  private tokenToString(token: Token): string {
    if (typeof token === 'string')
      return token
    if (typeof token === 'symbol')
      return token.toString()
    if (typeof token === 'function')
      return token.name || 'anonymous'
    return 'unknown'
  }

  /**
   * Generate unique request ID
   */
  private generateRequestId(): string {
    return `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  }
}

/**
 * Fluent binding builder
 */
export class BindingBuilder<T> {
  private binding: Partial<Binding<T>>

  constructor(private container: Container, token: Token) {
    this.binding = {
      token,
      metadata: {
        scope: 'transient',
      },
    }
  }

  /**
   * Bind to implementation
   */
  to(implementation: new (...args: any[]) => T): this {
    this.binding.implementation = implementation
    return this
  }

  /**
   * Bind to value
   */
  toValue(value: T): this {
    this.binding.value = value
    this.binding.metadata!.scope = 'singleton'
    return this
  }

  /**
   * Bind to factory
   */
  toFactory(factory: (...args: any[]) => T): this {
    this.binding.factory = factory
    return this
  }

  /**
   * Bind to existing instance
   */
  toInstance(instance: T): this {
    this.binding.instance = instance
    this.binding.metadata!.scope = 'singleton'
    return this
  }

  /**
   * Set singleton scope
   */
  inSingletonScope(): this {
    this.binding.metadata!.scope = 'singleton'
    return this
  }

  /**
   * Set transient scope
   */
  inTransientScope(): this {
    this.binding.metadata!.scope = 'transient'
    return this
  }

  /**
   * Set scoped scope
   */
  inScopedScope(): this {
    this.binding.metadata!.scope = 'scoped'
    return this
  }

  /**
   * Set request scope
   */
  inRequestScope(): this {
    this.binding.metadata!.scope = 'request'
    return this
  }

  /**
   * Add tags
   */
  withTags(...tags: string[]): this {
    this.binding.metadata!.tags = [...(this.binding.metadata!.tags || []), ...tags]
    return this
  }

  /**
   * Add contextual condition
   */
  when(condition: (context: ResolutionContext) => boolean): this {
    this.binding.metadata!.when = condition
    return this
  }

  /**
   * Set as lazy (returns a Proxy that defers instantiation until first access)
   */
  lazy(): this {
    this.binding.metadata!.lazy = true
    return this
  }

  /**
   * Declare explicit dependencies injected into a factory binding
   */
  withDependencies(...dependencies: Token[]): this {
    this.binding.metadata!.dependencies = dependencies
    return this
  }

  /**
   * Register a destroy lifecycle callback invoked on `dispose()` / `disposeScope()`
   */
  onDestroy(callback: (instance: T) => void | Promise<void>): this {
    this.binding.metadata!.onDestroy = callback
    return this
  }

  /**
   * Build and register binding
   */
  build(): Container {
    this.container.register(this.binding as Binding<T>)
    return this.container
  }
}

/**
 * Global container instance
 */
let globalContainer: Container | null = null

/**
 * Get or create global container
 */
export function getContainer(): Container {
  if (!globalContainer) {
    globalContainer = new Container()
  }
  return globalContainer
}

/**
 * Set global container
 */
export function setContainer(container: Container): void {
  globalContainer = container
}

/**
 * Create new container
 */
export function createContainer(options?: ContainerOptions): Container {
  return new Container(options)
}

export { Container as DIContainer }
