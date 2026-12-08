/**
 * Enhanced Request Methods
 *
 * Implements fluent request methods with full TypeScript support
 */

import type {
  EnhancedRequest,
  InputValue,
  RequestInput,
  ValidatedData,
} from '../types'
import { ValidationException } from '../errors/exceptions'
import { Validator } from '../validation/validator'

const UNSAFE_INPUT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const sharedDefaultValidator = new Validator()

// ============================================================================
// Types
// ============================================================================

/**
 * Validation rules type
 */
export type ValidationRules = Record<string, string | ValidationRule[]>

/**
 * Validation rule interface
 */
export interface ValidationRule {
  name: string
  validate: (value: unknown, parameters: string[], field: string, data: Record<string, unknown>) => Promise<boolean> | boolean
  message: string | ((_field: string, _parameters: string[]) => string)
}

/**
 * Safe validated data wrapper
 */
export interface SafeData<T extends Record<string, unknown> = Record<string, unknown>> {
  only: <K extends keyof T>(keys: K[]) => Pick<T, K>
  except: <K extends keyof T>(keys: K[]) => Omit<T, K>
  merge: <U extends Record<string, unknown>>(data: U) => T & U
  all: () => T
  has: (key: keyof T) => boolean
  get: <K extends keyof T>(key: K) => T[K]
}

/**
 * Collection interface for array data
 */
export interface Collection<T> {
  items: T[]
  count: () => number
  first: () => T | undefined
  last: () => T | undefined
  map: <U>(fn: (item: T, index: number) => U) => Collection<U>
  filter: (fn: (item: T, index: number) => boolean) => Collection<T>
  find: (fn: (item: T, index: number) => boolean) => T | undefined
  reduce: <U>(fn: (acc: U, item: T, index: number) => U, initial: U) => U
  forEach: (fn: (item: T, index: number) => void) => void
  toArray: () => T[]
  isEmpty: () => boolean
  isNotEmpty: () => boolean
  pluck: <K extends keyof T>(key: K) => Collection<T[K]>
  unique: () => Collection<T>
  sortBy: <K extends keyof T>(key: K, direction?: 'asc' | 'desc') => Collection<T>
  groupBy: <K extends keyof T>(key: K) => Map<T[K], Collection<T>>
  chunk: (size: number) => Collection<Collection<T>>
  take: (count: number) => Collection<T>
  skip: (count: number) => Collection<T>
  reverse: () => Collection<T>
  sum: (key?: keyof T) => number
  avg: (key?: keyof T) => number
  min: (key?: keyof T) => T | undefined
  max: (key?: keyof T) => T | undefined
}

// ============================================================================
// Collection Implementation
// ============================================================================

/**
 * Collection class for array manipulation
 */
export class CollectionImpl<T> implements Collection<T> {
  items: T[]

  constructor(items: T[], copy = true) {
    this.items = copy ? [...items] : items
  }

  count(): number {
    return this.items.length
  }

  first(): T | undefined {
    return this.items[0]
  }

  last(): T | undefined {
    return this.items[this.items.length - 1]
  }

  map<U>(fn: (item: T, index: number) => U): Collection<U> {
    return new CollectionImpl(this.items.map(fn), false)
  }

  filter(fn: (item: T, index: number) => boolean): Collection<T> {
    return new CollectionImpl(this.items.filter(fn), false)
  }

  find(fn: (item: T, index: number) => boolean): T | undefined {
    return this.items.find(fn)
  }

  reduce<U>(fn: (acc: U, item: T, index: number) => U, initial: U): U {
    return this.items.reduce(fn, initial)
  }

  forEach(fn: (item: T, index: number) => void): void {
    this.items.forEach(fn)
  }

  toArray(): T[] {
    return [...this.items]
  }

  isEmpty(): boolean {
    return this.items.length === 0
  }

  isNotEmpty(): boolean {
    return this.items.length > 0
  }

  pluck<K extends keyof T>(key: K): Collection<T[K]> {
    return new CollectionImpl(this.items.map(item => item[key]), false)
  }

  unique(): Collection<T> {
    return new CollectionImpl([...new Set(this.items)], false)
  }

  sortBy<K extends keyof T>(key: K, direction: 'asc' | 'desc' = 'asc'): Collection<T> {
    const sorted = [...this.items].sort((a, b) => {
      const aVal = a[key]
      const bVal = b[key]
      if (aVal < bVal)
        return direction === 'asc' ? -1 : 1
      if (aVal > bVal)
        return direction === 'asc' ? 1 : -1
      return 0
    })
    return new CollectionImpl(sorted, false)
  }

  groupBy<K extends keyof T>(key: K): Map<T[K], Collection<T>> {
    const groups = new Map<T[K], T[]>()
    for (const item of this.items) {
      const groupKey = item[key]
      if (!groups.has(groupKey)) {
        groups.set(groupKey, [])
      }
      groups.get(groupKey)!.push(item)
    }
    const result = new Map<T[K], Collection<T>>()
    for (const [k, v] of groups) {
      result.set(k, new CollectionImpl(v, false))
    }
    return result
  }

  chunk(size: number): Collection<Collection<T>> {
    if (!Number.isInteger(size) || size <= 0) {
      throw new RangeError('Chunk size must be a positive integer')
    }
    const chunks: Collection<T>[] = []
    for (let i = 0; i < this.items.length; i += size) {
      chunks.push(new CollectionImpl(this.items.slice(i, i + size), false))
    }
    return new CollectionImpl(chunks, false)
  }

  take(count: number): Collection<T> {
    return new CollectionImpl(this.items.slice(0, count), false)
  }

  skip(count: number): Collection<T> {
    return new CollectionImpl(this.items.slice(count), false)
  }

  reverse(): Collection<T> {
    return new CollectionImpl([...this.items].reverse(), false)
  }

  sum(key?: keyof T): number {
    if (key) {
      return this.items.reduce((acc, item) => acc + (Number(item[key]) || 0), 0)
    }
    return this.items.reduce((acc, item) => acc + (Number(item) || 0), 0)
  }

  avg(key?: keyof T): number {
    if (this.items.length === 0)
      return 0
    return this.sum(key) / this.items.length
  }

  min(key?: keyof T): T | undefined {
    if (this.items.length === 0)
      return undefined
    if (key) {
      return this.items.reduce((min, item) =>
        item[key] < min[key] ? item : min,
      )
    }
    return this.items.reduce((min, item) => (item < min ? item : min))
  }

  max(key?: keyof T): T | undefined {
    if (this.items.length === 0)
      return undefined
    if (key) {
      return this.items.reduce((max, item) =>
        item[key] > max[key] ? item : max,
      )
    }
    return this.items.reduce((max, item) => (item > max ? item : max))
  }
}

// ============================================================================
// Safe Data Implementation
// ============================================================================

/**
 * Create a safe data wrapper
 */
export function createSafeData<T extends Record<string, unknown>>(data: T): SafeData<T> {
  return {
    only: <K extends keyof T>(keys: K[]): Pick<T, K> => {
      const result = {} as Pick<T, K>
      for (const key of keys) {
        if (key in data) {
          result[key] = data[key]
        }
      }
      return result
    },

    except: <K extends keyof T>(keys: K[]): Omit<T, K> => {
      const result = { ...data }
      for (const key of keys) {
        delete result[key]
      }
      return result as Omit<T, K>
    },

    // eslint-disable-next-line pickier/no-unused-vars
    merge: <U extends Record<string, unknown>>(mergeData: U): T & U => {
      return { ...data, ...mergeData }
    },

    all: (): T => ({ ...data }),

    has: (key: keyof T): boolean => key in data,

    get: <K extends keyof T>(key: K): T[K] => data[key],
  }
}

// ============================================================================
// Enhanced Request Methods
// ============================================================================

/**
 * Enhanced request methods interface
 */
export interface EnhancedRequestMethods {
  /**
   * Validate the request data
   */
  validate: <T extends Record<string, unknown> = Record<string, unknown>>(
    rules: ValidationRules,
    messages?: Record<string, string>,
  ) => Promise<T>

  /**
   * Get validated data as typed object
   */
  getValidated: <T extends Record<string, unknown> = Record<string, unknown>>() => T

  /**
   * Get safe validated data wrapper
   */
  safe: <T extends Record<string, unknown> = Record<string, unknown>>() => SafeData<T>

  /**
   * Execute callback when input has a value
   */
  whenHas: <T>(
    key: string,
    callback: (value: T) => void,
    defaultCallback?: () => void,
  ) => void

  /**
   * Execute callback when input is filled (not empty)
   */
  whenFilled: <T>(
    key: string,
    callback: (value: T) => void,
    defaultCallback?: () => void,
  ) => void

  /**
   * Parse date input
   */
  date: (key: string, format?: string) => Date | null

  /**
   * Parse enum input
   */
  enum: <T extends Record<string, string | number>>(
    key: string,
    enumType: T,
  ) => T[keyof T] | null

  /**
   * Get input as collection
   */
  collect: <T = unknown>(key: string) => Collection<T>

  /**
   * Get all input keys
   */
  keys: () => string[]

  /**
   * Get input with type casting
   */
  string: (key: string, defaultValue?: string) => string
  integer: (key: string, defaultValue?: number) => number
  float: (key: string, defaultValue?: number) => number
  boolean: (key: string, defaultValue?: boolean) => boolean

  /**
   * Check if input matches a value
   */
  isValue: (key: string, value: unknown) => boolean

  /**
   * Get old input (for form repopulation)
   */
  old: <T = unknown>(key: string, defaultValue?: T) => T

  /**
   * Flash input to session for form repopulation
   */
  flashInput: (keys?: string[]) => void

  /**
   * Flash only specific keys
   */
  flashInputOnly: (keys: string[]) => void

  /**
   * Flash except specific keys
   */
  flashInputExcept: (keys: string[]) => void

  /**
   * Get input as array
   */
  array: <T = unknown>(key: string) => T[]

  /**
   * Get input value from any source (query, body, params)
   * Laravel-style request.get()
   */
  get: <T = unknown>(key: string, defaultValue?: T) => T

  /**
   * Get all input data
   */
  all: () => RequestInput

  /**
   * Get only specified keys
   */
  only: <T extends Record<string, unknown> = Record<string, unknown>>(keys: string[]) => T

  /**
   * Get all except specified keys
   */
  except: <T extends Record<string, unknown> = Record<string, unknown>>(keys: string[]) => T

  /**
   * Check if input has a key
   */
  has: (key: string | string[]) => boolean

  /**
   * Check if input has any of the keys
   */
  hasAny: (keys: string[]) => boolean

  /**
   * Check if input is filled (not empty)
   */
  filled: (key: string | string[]) => boolean

  /**
   * Check if input is missing
   */
  missing: (key: string | string[]) => boolean

  /**
   * Merge additional data into input
   */
  merge: (data: Record<string, unknown>) => void

  /**
   * Get input value or fail
   */
  input: <T = unknown>(key: string, defaultValue?: T) => T
}

// ============================================================================
// Request Enhancement (shared prototype — zero per-request closure allocation)
// ============================================================================

type InternalEnhancedRequest = EnhancedRequest & EnhancedRequestMethods & {
  _validatedData?: ValidatedData
  _oldInput?: RequestInput
  _cachedInput?: RequestInput | null
  _cachedJsonBody?: unknown
  _cachedFormBody?: unknown
}

function getMergedRequestInput(req: InternalEnhancedRequest): RequestInput {
  if (
    req._cachedInput
    && req._cachedJsonBody === req.jsonBody
    && req._cachedFormBody === req.formBody
  ) {
    return req._cachedInput
  }

  const input = Object.create(null) as RequestInput

  if (req.query) {
    for (const [key, value] of Object.entries(req.query)) {
      if (!UNSAFE_INPUT_KEYS.has(key))
        input[key] = value as InputValue
    }
  }

  if (req.jsonBody && typeof req.jsonBody === 'object' && !Array.isArray(req.jsonBody)) {
    for (const [key, value] of Object.entries(req.jsonBody as Record<string, unknown>)) {
      if (!UNSAFE_INPUT_KEYS.has(key))
        input[key] = value as InputValue
    }
  }

  if (req.formBody && typeof req.formBody === 'object') {
    for (const [key, value] of Object.entries(req.formBody)) {
      if (!UNSAFE_INPUT_KEYS.has(key))
        input[key] = value as InputValue
    }
  }

  if (req.params) {
    for (const [key, value] of Object.entries(req.params)) {
      if (!UNSAFE_INPUT_KEYS.has(key))
        input[key] = value
    }
  }

  req._cachedInput = input
  req._cachedJsonBody = req.jsonBody
  req._cachedFormBody = req.formBody
  return input
}

const SHARED_ENHANCED_METHODS: EnhancedRequestMethods = {
  async validate<T extends Record<string, unknown>>(
    this: InternalEnhancedRequest,
    rules: ValidationRules,
    messages?: Record<string, string>,
  ): Promise<T> {
    const input = getMergedRequestInput(this)
    const validator = messages && Object.keys(messages).length > 0
      ? new Validator({ customMessages: messages })
      : sharedDefaultValidator

    const errors = await validator.validate(input as Record<string, unknown>, rules as Record<string, string>)

    if (Object.keys(errors).length > 0) {
      const error = new ValidationException('Validation failed', errors) as ValidationException & { errors: Record<string, string[]> }
      error.errors = errors
      throw error
    }

    const validated: Record<string, unknown> = {}
    for (const ruleKey of Object.keys(rules)) {
      const topKey = ruleKey.split('.')[0]!
      if (!UNSAFE_INPUT_KEYS.has(topKey) && Object.hasOwn(input, topKey)) {
        validated[topKey] = input[topKey]
      }
    }

    this._validatedData = validated as ValidatedData
    return validated as T
  },

  getValidated<T extends Record<string, unknown>>(this: InternalEnhancedRequest): T {
    return (this._validatedData || {}) as T
  },

  safe<T extends Record<string, unknown>>(this: InternalEnhancedRequest): SafeData<T> {
    return createSafeData(this.getValidated<T>())
  },

  whenHas<T>(
    this: InternalEnhancedRequest,
    key: string,
    callback: (value: T) => void,
    defaultCallback?: () => void,
  ): void {
    const input = getMergedRequestInput(this)
    if (Object.hasOwn(input, key) && input[key] !== undefined) {
      callback(input[key] as T)
    }
    else if (defaultCallback) {
      defaultCallback()
    }
  },

  whenFilled<T>(
    this: InternalEnhancedRequest,
    key: string,
    callback: (value: T) => void,
    defaultCallback?: () => void,
  ): void {
    const input = getMergedRequestInput(this)
    const value = input[key]
    const isFilled = value !== undefined
      && value !== null
      && value !== ''
      && !(Array.isArray(value) && value.length === 0)

    if (isFilled) {
      callback(value as T)
    }
    else if (defaultCallback) {
      defaultCallback()
    }
  },

  date(this: InternalEnhancedRequest, key: string, _format?: string): Date | null {
    const input = getMergedRequestInput(this)
    const value = input[key]
    if (!value)
      return null
    const date = new Date(String(value))
    return Number.isNaN(date.getTime()) ? null : date
  },

  enum<T extends Record<string, string | number>>(
    this: InternalEnhancedRequest,
    key: string,
    enumType: T,
  ): T[keyof T] | null {
    const input = getMergedRequestInput(this)
    const value = input[key]
    if (value === undefined || value === null)
      return null
    const enumValues = Object.values(enumType)
    if (enumValues.includes(value as T[keyof T])) {
      return value as T[keyof T]
    }
    const stringValue = String(value)
    if (Object.hasOwn(enumType, stringValue)) {
      return enumType[stringValue as keyof T]
    }
    return null
  },

  collect<T = unknown>(this: InternalEnhancedRequest, key: string): Collection<T> {
    const input = getMergedRequestInput(this)
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (Array.isArray(value)) {
      return new CollectionImpl(value as T[])
    }
    return new CollectionImpl(value !== undefined && value !== null ? [value as T] : [], false)
  },

  keys(this: InternalEnhancedRequest): string[] {
    return Object.keys(getMergedRequestInput(this))
  },

  string(this: InternalEnhancedRequest, key: string, defaultValue: string = ''): string {
    const input = getMergedRequestInput(this)
    const value = input[key]
    return value !== undefined && value !== null ? String(value) : defaultValue
  },

  integer(this: InternalEnhancedRequest, key: string, defaultValue: number = 0): number {
    const input = getMergedRequestInput(this)
    const value = input[key]
    const parsed = Number.parseInt(String(value), 10)
    return Number.isNaN(parsed) ? defaultValue : parsed
  },

  float(this: InternalEnhancedRequest, key: string, defaultValue: number = 0): number {
    const input = getMergedRequestInput(this)
    const value = input[key]
    const parsed = Number.parseFloat(String(value))
    return Number.isNaN(parsed) ? defaultValue : parsed
  },

  boolean(this: InternalEnhancedRequest, key: string, defaultValue: boolean = false): boolean {
    const input = getMergedRequestInput(this)
    const value = input[key]
    if (value === undefined || value === null)
      return defaultValue
    if (typeof value === 'boolean')
      return value
    if (value === 'true' || value === '1' || value === 1)
      return true
    if (value === 'false' || value === '0' || value === 0)
      return false
    return defaultValue
  },

  isValue(this: InternalEnhancedRequest, key: string, value: unknown): boolean {
    return getMergedRequestInput(this)[key] === value
  },

  old<T = unknown>(this: InternalEnhancedRequest, key: string, defaultValue?: T): T {
    const oldInput = this._oldInput || {}
    return (oldInput[key] as T) ?? (defaultValue as T)
  },

  flashInput(this: InternalEnhancedRequest, keys?: string[]): void {
    const input = getMergedRequestInput(this)
    if (keys) {
      const filtered: RequestInput = {}
      for (const key of keys) {
        if (Object.hasOwn(input, key)) {
          filtered[key] = input[key]
        }
      }
      this._oldInput = filtered
    }
    else {
      this._oldInput = { ...input }
    }
  },

  flashInputOnly(this: InternalEnhancedRequest, keys: string[]): void {
    this.flashInput(keys)
  },

  flashInputExcept(this: InternalEnhancedRequest, keys: string[]): void {
    const input = getMergedRequestInput(this)
    const filtered: RequestInput = {}
    for (const [key, value] of Object.entries(input)) {
      if (!keys.includes(key)) {
        filtered[key] = value
      }
    }
    this._oldInput = filtered
  },

  array<T = unknown>(this: InternalEnhancedRequest, key: string): T[] {
    const input = getMergedRequestInput(this)
    const value = input[key]
    if (Array.isArray(value)) {
      return value as T[]
    }
    return value !== undefined && value !== null ? [value as T] : []
  },

  get<T = unknown>(this: InternalEnhancedRequest, key: string, defaultValue?: T): T {
    const input = getMergedRequestInput(this)
    const value = input[key]
    return (value !== undefined ? value : defaultValue) as T
  },

  all(this: InternalEnhancedRequest): RequestInput {
    return getMergedRequestInput(this)
  },

  only<T extends Record<string, unknown> = Record<string, unknown>>(this: InternalEnhancedRequest, keys: string[]): T {
    const input = getMergedRequestInput(this)
    const result = {} as T
    for (const key of keys) {
      if (!UNSAFE_INPUT_KEYS.has(key) && Object.hasOwn(input, key)) {
        (result as Record<string, unknown>)[key] = input[key]
      }
    }
    return result
  },

  except<T extends Record<string, unknown> = Record<string, unknown>>(this: InternalEnhancedRequest, keys: string[]): T {
    const input = getMergedRequestInput(this)
    const result = { ...input } as T
    for (const key of keys) {
      delete (result as Record<string, unknown>)[key]
    }
    return result
  },

  has(this: InternalEnhancedRequest, key: string | string[]): boolean {
    const input = getMergedRequestInput(this)
    if (Array.isArray(key)) {
      return key.every(k => Object.hasOwn(input, k) && input[k] !== undefined)
    }
    return Object.hasOwn(input, key) && input[key] !== undefined
  },

  hasAny(this: InternalEnhancedRequest, keys: string[]): boolean {
    const input = getMergedRequestInput(this)
    return keys.some(k => Object.hasOwn(input, k) && input[k] !== undefined)
  },

  filled(this: InternalEnhancedRequest, key: string | string[]): boolean {
    const input = getMergedRequestInput(this)
    const isFilled = (k: string): boolean => {
      const value = Object.hasOwn(input, k) ? input[k] : undefined
      return value !== undefined
        && value !== null
        && value !== ''
        && !(Array.isArray(value) && value.length === 0)
    }
    if (Array.isArray(key)) {
      return key.every(isFilled)
    }
    return isFilled(key)
  },

  missing(this: InternalEnhancedRequest, key: string | string[]): boolean {
    const input = getMergedRequestInput(this)
    if (Array.isArray(key)) {
      return key.every(k => !Object.hasOwn(input, k) || input[k] === undefined)
    }
    return !Object.hasOwn(input, key) || input[key] === undefined
  },

  merge(this: InternalEnhancedRequest, data: Record<string, unknown>): void {
    const safeData: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(data)) {
      if (!UNSAFE_INPUT_KEYS.has(k))
        safeData[k] = v
    }
    if (this.jsonBody && typeof this.jsonBody === 'object' && !Array.isArray(this.jsonBody)) {
      Object.assign(this.jsonBody, safeData)
    }
    else {
      (this as any).jsonBody = safeData
    }
    this._cachedInput = null
  },

  input<T = unknown>(this: InternalEnhancedRequest, key: string, defaultValue?: T): T {
    return this.get(key, defaultValue)
  },
}

const ENHANCED_PROTO_MARKER = Symbol('bunRouterEnhancedRequestProto')
const enhancedProtoCache = new WeakMap<object, object>()

/**
 * Enhance request with additional methods via a cached shared prototype
 * (single `setPrototypeOf` — zero per-request closure allocation).
 */
export function enhanceRequestWithMethods(request: EnhancedRequest): EnhancedRequest & EnhancedRequestMethods {
  const base = (Object.getPrototypeOf(request) ?? Object.prototype) as Record<PropertyKey, unknown>
  if (base[ENHANCED_PROTO_MARKER]) {
    return request as EnhancedRequest & EnhancedRequestMethods
  }
  let proto = enhancedProtoCache.get(base)
  if (!proto) {
    const created = Object.create(base) as object
    Object.assign(created, SHARED_ENHANCED_METHODS)
    Object.defineProperty(created, ENHANCED_PROTO_MARKER, { value: true })
    enhancedProtoCache.set(base, created)
    proto = created
  }
  Object.setPrototypeOf(request, proto)
  return request as EnhancedRequest & EnhancedRequestMethods
}

// ============================================================================
// Middleware for Request Enhancement
// ============================================================================

/**
 * Middleware to enhance request with additional methods
 */
export function enhancedRequestMiddleware() {
  return async (req: EnhancedRequest, next: () => Promise<Response | null>): Promise<Response | null> => {
    enhanceRequestWithMethods(req)
    return next()
  }
}

// Note: Collection interface and CollectionImpl class are already exported above
// enhanceRequestWithMethods is already exported above
