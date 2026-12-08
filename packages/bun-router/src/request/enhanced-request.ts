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
    if (!Number.isFinite(count) || count <= 0) {
      return new CollectionImpl([], false)
    }
    return new CollectionImpl(this.items.slice(0, Math.trunc(count)), false)
  }

  skip(count: number): Collection<T> {
    if (!Number.isFinite(count) || count <= 0) {
      return new CollectionImpl([...this.items], false)
    }
    return new CollectionImpl(this.items.slice(Math.trunc(count)), false)
  }

  reverse(): Collection<T> {
    return new CollectionImpl([...this.items].reverse(), false)
  }

  sum(key?: keyof T): number {
    if (key !== undefined) {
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
    if (key !== undefined) {
      return this.items.reduce((min, item) =>
        item[key] < min[key] ? item : min,
      )
    }
    return this.items.reduce((min, item) => (item < min ? item : min))
  }

  max(key?: keyof T): T | undefined {
    if (this.items.length === 0)
      return undefined
    if (key !== undefined) {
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
      const result = Object.create(null) as Pick<T, K>
      for (const key of keys) {
        if (typeof key === 'string' && UNSAFE_INPUT_KEYS.has(key))
          continue
        if (Object.hasOwn(data, key)) {
          result[key] = data[key]
        }
      }
      return result
    },

    except: <K extends keyof T>(keys: K[]): Omit<T, K> => {
      const result = Object.assign(Object.create(null), data) as Record<PropertyKey, unknown>
      for (const key of keys) {
        delete result[key]
      }
      return result as Omit<T, K>
    },

    // eslint-disable-next-line pickier/no-unused-vars
    merge: <U extends Record<string, unknown>>(mergeData: U): T & U => {
      const result = Object.assign(Object.create(null), data) as Record<string, unknown>
      for (const [k, v] of Object.entries(mergeData)) {
        if (!UNSAFE_INPUT_KEYS.has(k)) {
          result[k] = v
        }
      }
      return result as T & U
    },

    all: (): T => ({ ...data }),

    has: (key: keyof T): boolean => !(typeof key === 'string' && UNSAFE_INPUT_KEYS.has(key)) && Object.hasOwn(data, key),

    get: <K extends keyof T>(key: K): T[K] =>
      (typeof key === 'string' && UNSAFE_INPUT_KEYS.has(key)) || !Object.hasOwn(data, key)
        ? (undefined as T[K])
        : data[key],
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
  old: {
    <T = InputValue>(key: string): T
    <T>(key: string, defaultValue: T): T
  }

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
  get: {
    <T = InputValue>(key: string): T
    <T>(key: string, defaultValue: T): T
  }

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
  input: {
    <T = InputValue>(key: string): T
    <T>(key: string, defaultValue: T): T
  }
}

// ============================================================================
// Request Enhancement (shared prototype — zero per-request closure allocation)
// ============================================================================

type InternalEnhancedRequest = EnhancedRequest & EnhancedRequestMethods & {
  _validatedData?: ValidatedData
  _oldInput?: RequestInput
  _mergedInput?: RequestInput
  _cachedInput?: RequestInput | null
  _cachedQuery?: unknown
  _cachedJsonBody?: unknown
  _cachedFormBody?: unknown
  _cachedParams?: unknown
  _cachedValidated?: unknown
  _cachedMerged?: unknown
}

function projectValidatedPath(
  source: unknown,
  target: Record<string, unknown> | unknown[],
  segments: string[],
  index: number,
): void {
  if (index >= segments.length || source === null || source === undefined || typeof source !== 'object')
    return

  const segment = segments[index]!
  if (UNSAFE_INPUT_KEYS.has(segment))
    return

  const isLast = index === segments.length - 1

  if (segment === '*') {
    if (Array.isArray(source)) {
      const arrTarget = Array.isArray(target) ? target : []
      for (let i = 0; i < source.length; i++) {
        const item = source[i]
        if (isLast) {
          arrTarget[i] = item
        }
        else if (item !== null && typeof item === 'object') {
          const nextIsWildcard = segments[index + 1] === '*' && Array.isArray(item)
          if (arrTarget[i] === undefined || typeof arrTarget[i] !== 'object' || arrTarget[i] === null) {
            arrTarget[i] = nextIsWildcard ? [] : Object.create(null)
          }
          projectValidatedPath(item, arrTarget[i] as Record<string, unknown> | unknown[], segments, index + 1)
        }
      }
    }
    else {
      const objTarget = target as Record<string, unknown>
      for (const [k, item] of Object.entries(source as Record<string, unknown>)) {
        if (UNSAFE_INPUT_KEYS.has(k))
          continue
        if (isLast) {
          objTarget[k] = item
        }
        else if (item !== null && typeof item === 'object') {
          const nextIsWildcard = segments[index + 1] === '*' && Array.isArray(item)
          if (objTarget[k] === undefined || typeof objTarget[k] !== 'object' || objTarget[k] === null) {
            objTarget[k] = nextIsWildcard ? [] : Object.create(null)
          }
          projectValidatedPath(item, objTarget[k] as Record<string, unknown> | unknown[], segments, index + 1)
        }
      }
    }
    return
  }

  if (!Object.hasOwn(source, segment))
    return

  const value = (source as Record<string, unknown>)[segment]
  const objTarget = target as Record<string, unknown>

  if (isLast) {
    objTarget[segment] = value
    return
  }

  if (value === null || value === undefined || typeof value !== 'object')
    return

  const nextIsArray = segments[index + 1] === '*' && Array.isArray(value)
  if (objTarget[segment] === undefined || typeof objTarget[segment] !== 'object' || objTarget[segment] === null) {
    objTarget[segment] = nextIsArray ? [] : Object.create(null)
  }
  projectValidatedPath(value, objTarget[segment] as Record<string, unknown> | unknown[], segments, index + 1)
}

function getMergedRequestInput(req: InternalEnhancedRequest): RequestInput {
  if (
    req._cachedInput
    && req._cachedQuery === req.query
    && req._cachedJsonBody === req.jsonBody
    && req._cachedFormBody === req.formBody
    && req._cachedParams === req.params
    && req._cachedValidated === req.validated
    && req._cachedMerged === req._mergedInput
  ) {
    return req._cachedInput
  }

  const input = Object.create(null) as RequestInput

  const copySource = (src: unknown): void => {
    if (!src || typeof src !== 'object' || Array.isArray(src))
      return
    for (const [key, value] of Object.entries(src as Record<string, unknown>)) {
      if (!UNSAFE_INPUT_KEYS.has(key))
        input[key] = value as InputValue
    }
  }

  copySource(req.query)
  copySource(req.jsonBody)
  copySource(req.formBody)
  copySource(req.params)
  copySource(req.validated)
  copySource(req._mergedInput)

  req._cachedInput = input
  req._cachedQuery = req.query
  req._cachedJsonBody = req.jsonBody
  req._cachedFormBody = req.formBody
  req._cachedParams = req.params
  req._cachedValidated = req.validated
  req._cachedMerged = req._mergedInput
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

    const validated = Object.create(null) as Record<string, unknown>
    for (const ruleKey of Object.keys(rules)) {
      const segments = ruleKey.split('.')
      if (segments.length === 1) {
        const topKey = segments[0]!
        if (!UNSAFE_INPUT_KEYS.has(topKey) && Object.hasOwn(input, topKey)) {
          validated[topKey] = input[topKey]
        }
      }
      else {
        projectValidatedPath(input, validated, segments, 0)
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
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (value === undefined || value === null || value === '')
      return null
    const date = typeof value === 'number'
      ? new Date(value)
      : value instanceof Date
        ? new Date(value.getTime())
        : new Date(String(value))
    return Number.isNaN(date.getTime()) ? null : date
  },

  enum<T extends Record<string, string | number>>(
    this: InternalEnhancedRequest,
    key: string,
    enumType: T,
  ): T[keyof T] | null {
    const input = getMergedRequestInput(this)
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (value === undefined || value === null)
      return null

    // Exclude TypeScript numeric enum reverse-mapping entries (`enumType[0] === 'Active'`)
    const validEntries = Object.entries(enumType).filter(([k, v]) => {
      if (typeof v === 'string' && typeof enumType[v] === 'number' && String(enumType[v]) === k) {
        return false
      }
      return true
    })

    const validValues = validEntries.map(([, v]) => v)
    if (validValues.includes(value as T[keyof T])) {
      return value as T[keyof T]
    }

    if (typeof value === 'string') {
      // Match numeric string against numeric enum values (e.g. '0' -> 0)
      if (/^[+-]?\d+$/.test(value.trim())) {
        const asNum = Number(value.trim())
        if (validValues.includes(asNum as T[keyof T])) {
          return asNum as T[keyof T]
        }
      }
      // Match member name against non-reverse keys (e.g. 'Active' -> 0)
      for (const [k, v] of validEntries) {
        if (k === value) {
          return v as T[keyof T]
        }
      }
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
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) ? value : defaultValue
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (/^[+-]?\d+$/.test(trimmed)) {
        const parsed = Number(trimmed)
        if (Number.isSafeInteger(parsed))
          return parsed
      }
    }
    return defaultValue
  },

  float(this: InternalEnhancedRequest, key: string, defaultValue: number = 0): number {
    const input = getMergedRequestInput(this)
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : defaultValue
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        const parsed = Number(trimmed)
        if (Number.isFinite(parsed))
          return parsed
      }
    }
    return defaultValue
  },

  boolean(this: InternalEnhancedRequest, key: string, defaultValue: boolean = false): boolean {
    const input = getMergedRequestInput(this)
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (value === undefined || value === null)
      return defaultValue
    if (typeof value === 'boolean')
      return value
    if (value === 1)
      return true
    if (value === 0)
      return false
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase()
      if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on')
        return true
      if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off')
        return false
    }
    return defaultValue
  },

  isValue(this: InternalEnhancedRequest, key: string, value: unknown): boolean {
    const input = getMergedRequestInput(this)
    return Object.hasOwn(input, key) && input[key] === value
  },

  old<T = unknown>(this: InternalEnhancedRequest, key: string, defaultValue?: T): T {
    if (UNSAFE_INPUT_KEYS.has(key))
      return defaultValue as T
    const oldInput = this._oldInput ?? ((this.session as any)?._flash_input as RequestInput | undefined)
    if (oldInput && Object.hasOwn(oldInput, key)) {
      return (oldInput[key] as T) ?? (defaultValue as T)
    }
    return defaultValue as T
  },

  flashInput(this: InternalEnhancedRequest, keys?: string[]): void {
    const input = getMergedRequestInput(this)
    const flashed = Object.create(null) as RequestInput
    if (keys) {
      for (const key of keys) {
        if (!UNSAFE_INPUT_KEYS.has(key) && Object.hasOwn(input, key)) {
          flashed[key] = input[key]
        }
      }
    }
    else {
      for (const [key, value] of Object.entries(input)) {
        if (!UNSAFE_INPUT_KEYS.has(key)) {
          flashed[key] = value
        }
      }
    }
    this._oldInput = flashed
    if (this.session && typeof this.session === 'object') {
      Reflect.set(this.session, '_flash_input', { ...flashed })
    }
  },

  flashInputOnly(this: InternalEnhancedRequest, keys: string[]): void {
    this.flashInput(keys)
  },

  flashInputExcept(this: InternalEnhancedRequest, keys: string[]): void {
    const input = getMergedRequestInput(this)
    const excluded = new Set(keys)
    const filtered = Object.create(null) as RequestInput
    for (const [key, value] of Object.entries(input)) {
      if (!UNSAFE_INPUT_KEYS.has(key) && !excluded.has(key)) {
        filtered[key] = value
      }
    }
    this._oldInput = filtered
    if (this.session && typeof this.session === 'object') {
      Reflect.set(this.session, '_flash_input', { ...filtered })
    }
  },

  array<T = unknown>(this: InternalEnhancedRequest, key: string): T[] {
    const input = getMergedRequestInput(this)
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (Array.isArray(value)) {
      return value as T[]
    }
    return value !== undefined && value !== null ? [value as T] : []
  },

  get<T = unknown>(this: InternalEnhancedRequest, key: string, defaultValue?: T): T {
    const input = getMergedRequestInput(this)
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    return (value !== undefined ? value : defaultValue) as T
  },

  all(this: InternalEnhancedRequest): RequestInput {
    return { ...getMergedRequestInput(this) }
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
    if (!this._mergedInput) {
      this._mergedInput = Object.create(null) as RequestInput
    }
    for (const [k, v] of Object.entries(data)) {
      if (!UNSAFE_INPUT_KEYS.has(k)) {
        this._mergedInput[k] = v as InputValue
      }
    }
    this._cachedInput = null
  },

  input<T = InputValue>(this: InternalEnhancedRequest, key: string, defaultValue?: T): T {
    return (defaultValue !== undefined ? this.get(key, defaultValue) : this.get(key)) as T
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
