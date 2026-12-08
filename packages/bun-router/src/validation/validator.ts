/**
 * Request/Response Enhancements - Validation System
 *
 * Laravel-style validation with custom rules, wildcard array validation,
 * mass-assignment-safe validated output extraction, and error handling.
 */

import type { EnhancedRequest, NextFunction } from '../types'
import { ValidationException } from '../errors/exceptions'

// Hoisted email check. Pragmatic RFC 5322 approximation: requires one `@`,
// a non-empty local part without surrounding/consecutive dots, and a domain
// with at least one label dot and a 2+ char TLD.
const EMAIL_REGEX = /^[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?)*\.[A-Z]{2,}$/i

const IPV4_REGEX = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const IPV6_REGEX = /^(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}$|^::(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4}$|^(?:[0-9a-f]{1,4}:){1,6}:$|^(?:[0-9a-f]{1,4}:){1,5}(?::[0-9a-f]{1,4}){1,2}$|^(?:[0-9a-f]{1,4}:){1,4}(?::[0-9a-f]{1,4}){1,3}$|^(?:[0-9a-f]{1,4}:){1,3}(?::[0-9a-f]{1,4}){1,4}$|^(?:[0-9a-f]{1,4}:){1,2}(?::[0-9a-f]{1,4}){1,5}$|^[0-9a-f]{1,4}:(?::[0-9a-f]{1,4}){1,6}$|^::$/i

const UNSAFE_VALIDATION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MODIFIER_TOKENS = new Set(['nullable', 'bail', 'sometimes'])
const IMPLICIT_REQUIRED_RULES = new Set(['required', 'required_if', 'required_with'])

function readNestedValue(obj: Record<string, any>, path: string): any {
  let current: any = obj
  for (const key of path.split('.')) {
    if (!current || typeof current !== 'object' || UNSAFE_VALIDATION_KEYS.has(key) || !Object.hasOwn(current, key)) {
      return undefined
    }
    current = current[key]
  }
  return current
}

function hasNestedPath(obj: Record<string, any>, path: string): boolean {
  let current: any = obj
  for (const key of path.split('.')) {
    if (!current || typeof current !== 'object' || UNSAFE_VALIDATION_KEYS.has(key) || !Object.hasOwn(current, key)) {
      return false
    }
    current = current[key]
  }
  return true
}

function setNestedValue(target: Record<string, any>, segments: string[], value: unknown): void {
  let current: any = target
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!
    const nextSeg = segments[i + 1]!
    if (UNSAFE_VALIDATION_KEYS.has(seg))
      return

    const nextIsIndex = /^\d+$/.test(nextSeg)
    if (!Object.hasOwn(current, seg) || current[seg] === null || typeof current[seg] !== 'object') {
      current[seg] = nextIsIndex ? [] : {}
    }
    current = current[seg]
  }

  const last = segments[segments.length - 1]!
  if (!UNSAFE_VALIDATION_KEYS.has(last)) {
    current[last] = value
  }
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null)
    return true
  if (typeof value === 'string')
    return value.trim().length === 0
  if (Array.isArray(value))
    return value.length === 0
  return false
}

function isPresentForRequired(value: unknown): boolean {
  if (value === null || value === undefined)
    return false
  if (typeof value === 'string')
    return value.trim().length > 0
  if (Array.isArray(value))
    return value.length > 0
  if (typeof value === 'object')
    return Object.keys(value).length > 0
  return true
}

function measureValue(value: unknown): { kind: 'string' | 'number' | 'array', size: number } | null {
  if (typeof value === 'string')
    return { kind: 'string', size: value.length }
  if (typeof value === 'number' && !Number.isNaN(value))
    return { kind: 'number', size: value }
  if (Array.isArray(value))
    return { kind: 'array', size: value.length }
  return null
}

function resolveComparisonTarget(param: string | undefined, valueKind: 'string' | 'number' | 'array', data: Record<string, any>): number | null {
  if (param === undefined || param === '')
    return null
  const asNum = Number(param)
  if (!Number.isNaN(asNum) && param.trim() !== '') {
    return asNum
  }
  const otherVal = readNestedValue(data, param)
  const measured = measureValue(otherVal)
  if (measured && measured.kind === valueKind) {
    return measured.size
  }
  if (typeof otherVal === 'number' && !Number.isNaN(otherVal)) {
    return otherVal
  }
  return null
}

/**
 * Expand a wildcard field pattern (e.g. `items.*.name` or `tags.*`) into
 * concrete dot-separated paths present in `data`.
 */
function expandWildcardPaths(data: Record<string, any>, pattern: string): string[] {
  if (!pattern.includes('*')) {
    return [pattern]
  }

  const segments = pattern.split('.')
  const results: string[] = []

  const walk = (current: any, segIdx: number, prefix: string[]): void => {
    if (segIdx === segments.length) {
      results.push(prefix.join('.'))
      return
    }
    const seg = segments[segIdx]!
    if (seg === '*') {
      if (Array.isArray(current)) {
        for (let i = 0; i < current.length; i++) {
          walk(current[i], segIdx + 1, [...prefix, String(i)])
        }
      }
      return
    }
    if (UNSAFE_VALIDATION_KEYS.has(seg))
      return
    const nextVal = current && typeof current === 'object' && Object.hasOwn(current, seg)
      ? current[seg]
      : undefined
    walk(nextVal, segIdx + 1, [...prefix, seg])
  }

  walk(data, 0, [])
  return results
}

/**
 * Extract ONLY leaf fields explicitly covered by `rules` (prevents nested
 * mass-assignment bypass where `{ 'user.name': 'string' }` previously copied
 * the entire `data.user` object including `user.isAdmin`).
 */
export function extractValidatedData<T = Record<string, any>>(
  data: Record<string, any>,
  rules: ValidationRules,
): T {
  const validated: Record<string, any> = {}

  for (const rulePattern of Object.keys(rules)) {
    const concretePaths = expandWildcardPaths(data, rulePattern)
    for (const concretePath of concretePaths) {
      if (!hasNestedPath(data, concretePath))
        continue
      const value = readNestedValue(data, concretePath)
      const segments = concretePath.split('.')
      if (segments.some(s => UNSAFE_VALIDATION_KEYS.has(s)))
        continue
      setNestedValue(validated, segments, value)
    }
  }

  return validated as T
}

export interface ValidationRule {
  name: string
  validate: (value: any, parameters: string[], field: string, data: Record<string, any>) => Promise<boolean> | boolean
  message: string | ((_field: string, _parameters: string[], _value?: any) => string)
}

export interface ValidationRules {
  [field: string]: string | ValidationRule[]
}

export interface ValidationErrors {
  [field: string]: string[]
}

export interface ValidatorConfig {
  stopOnFirstFailure?: boolean
  customMessages?: Record<string, string>
  customAttributes?: Record<string, string>
  bail?: boolean
}

/**
 * Built-in validation rules
 */
export const BuiltInRules: Record<string, ValidationRule> = {
  required: {
    name: 'required',
    validate: value => isPresentForRequired(value),
    message: 'The :field field is required.',
  },

  requiredIf: {
    name: 'required_if',
    validate: (value, parameters, _field, data) => {
      const otherField = parameters[0]
      if (!otherField)
        return true
      const otherValue = readNestedValue(data, otherField)
      const expectedValues = parameters.slice(1)
      const matches = expectedValues.some(expected => String(otherValue) === expected)
      if (!matches)
        return true
      return isPresentForRequired(value)
    },
    message: (field, parameters) => `The ${field} field is required when ${parameters[0]} is ${parameters.slice(1).join(' or ')}.`,
  },

  requiredWith: {
    name: 'required_with',
    validate: (value, parameters, _field, data) => {
      const anyPresent = parameters.some(otherField => isPresentForRequired(readNestedValue(data, otherField)))
      if (!anyPresent)
        return true
      return isPresentForRequired(value)
    },
    message: (field, parameters) => `The ${field} field is required when ${parameters.join(' / ')} is present.`,
  },

  string: {
    name: 'string',
    validate: value => typeof value === 'string',
    message: 'The :field field must be a string.',
  },

  number: {
    name: 'number',
    validate: value => typeof value === 'number' && !Number.isNaN(value),
    message: 'The :field field must be a number.',
  },

  numeric: {
    name: 'numeric',
    validate: (value) => {
      if (typeof value === 'number')
        return Number.isFinite(value)
      if (typeof value === 'string') {
        const trimmed = value.trim()
        return trimmed.length > 0 && Number.isFinite(Number(trimmed))
      }
      return false
    },
    message: 'The :field field must be numeric.',
  },

  integer: {
    name: 'integer',
    validate: (value) => {
      if (typeof value === 'number')
        return Number.isInteger(value)
      if (typeof value === 'string') {
        const trimmed = value.trim()
        return trimmed.length > 0 && /^[+-]?\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))
      }
      return false
    },
    message: 'The :field field must be an integer.',
  },

  boolean: {
    name: 'boolean',
    validate: value => typeof value === 'boolean' || value === 'true' || value === 'false' || value === '1' || value === '0',
    message: 'The :field field must be true or false.',
  },

  email: {
    name: 'email',
    validate: value => typeof value === 'string' && EMAIL_REGEX.test(value),
    message: 'The :field field must be a valid email address.',
  },

  url: {
    name: 'url',
    validate: (value) => {
      if (typeof value !== 'string')
        return false
      try {
        const parsed = new URL(value)
        return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      }
      catch {
        return false
      }
    },
    message: 'The :field field must be a valid URL.',
  },

  ip: {
    name: 'ip',
    validate: value => typeof value === 'string' && (IPV4_REGEX.test(value) || IPV6_REGEX.test(value)),
    message: 'The :field field must be a valid IP address.',
  },

  ipv4: {
    name: 'ipv4',
    validate: value => typeof value === 'string' && IPV4_REGEX.test(value),
    message: 'The :field field must be a valid IPv4 address.',
  },

  ipv6: {
    name: 'ipv6',
    validate: value => typeof value === 'string' && IPV6_REGEX.test(value),
    message: 'The :field field must be a valid IPv6 address.',
  },

  min: {
    name: 'min',
    validate: (value, parameters) => {
      const min = Number(parameters[0])
      const measured = measureValue(value)
      return measured !== null && measured.size >= min
    },
    message: (field, parameters, value) => {
      if (typeof value === 'number')
        return `The ${field} field must be at least ${parameters[0]}.`
      if (Array.isArray(value))
        return `The ${field} field must have at least ${parameters[0]} items.`
      return `The ${field} field must be at least ${parameters[0]} characters.`
    },
  },

  max: {
    name: 'max',
    validate: (value, parameters) => {
      const max = Number(parameters[0])
      const measured = measureValue(value)
      return measured !== null && measured.size <= max
    },
    message: (field, parameters, value) => {
      if (typeof value === 'number')
        return `The ${field} field must not be greater than ${parameters[0]}.`
      if (Array.isArray(value))
        return `The ${field} field must not have more than ${parameters[0]} items.`
      return `The ${field} field must not exceed ${parameters[0]} characters.`
    },
  },

  size: {
    name: 'size',
    validate: (value, parameters) => {
      const expected = Number(parameters[0])
      const measured = measureValue(value)
      return measured !== null && measured.size === expected
    },
    message: (field, parameters, value) => {
      if (typeof value === 'number')
        return `The ${field} field must be ${parameters[0]}.`
      if (Array.isArray(value))
        return `The ${field} field must contain ${parameters[0]} items.`
      return `The ${field} field must be ${parameters[0]} characters.`
    },
  },

  gt: {
    name: 'gt',
    validate: (value, parameters, _field, data) => {
      const measured = measureValue(value)
      if (!measured)
        return false
      const target = resolveComparisonTarget(parameters[0], measured.kind, data)
      return target !== null && measured.size > target
    },
    message: (field, parameters) => `The ${field} field must be greater than ${parameters[0]}.`,
  },

  gte: {
    name: 'gte',
    validate: (value, parameters, _field, data) => {
      const measured = measureValue(value)
      if (!measured)
        return false
      const target = resolveComparisonTarget(parameters[0], measured.kind, data)
      return target !== null && measured.size >= target
    },
    message: (field, parameters) => `The ${field} field must be greater than or equal to ${parameters[0]}.`,
  },

  lt: {
    name: 'lt',
    validate: (value, parameters, _field, data) => {
      const measured = measureValue(value)
      if (!measured)
        return false
      const target = resolveComparisonTarget(parameters[0], measured.kind, data)
      return target !== null && measured.size < target
    },
    message: (field, parameters) => `The ${field} field must be less than ${parameters[0]}.`,
  },

  lte: {
    name: 'lte',
    validate: (value, parameters, _field, data) => {
      const measured = measureValue(value)
      if (!measured)
        return false
      const target = resolveComparisonTarget(parameters[0], measured.kind, data)
      return target !== null && measured.size <= target
    },
    message: (field, parameters) => `The ${field} field must be less than or equal to ${parameters[0]}.`,
  },

  between: {
    name: 'between',
    validate: (value, parameters) => {
      const min = Number(parameters[0])
      const max = Number(parameters[1])
      const measured = measureValue(value)
      return measured !== null && measured.size >= min && measured.size <= max
    },
    message: (field, parameters) => `The ${field} field must be between ${parameters[0]} and ${parameters[1]}.`,
  },

  in: {
    name: 'in',
    validate: (value, parameters) => parameters.includes(String(value)),
    message: (field, parameters) => `The ${field} field must be one of: ${parameters.join(', ')}.`,
  },

  notIn: {
    name: 'not_in',
    validate: (value, parameters) => !parameters.includes(String(value)),
    message: (field, parameters) => `The ${field} field must not be one of: ${parameters.join(', ')}.`,
  },

  startsWith: {
    name: 'starts_with',
    validate: (value, parameters) => typeof value === 'string' && parameters.some(prefix => value.startsWith(prefix)),
    message: (field, parameters) => `The ${field} field must start with one of: ${parameters.join(', ')}.`,
  },

  endsWith: {
    name: 'ends_with',
    validate: (value, parameters) => typeof value === 'string' && parameters.some(suffix => value.endsWith(suffix)),
    message: (field, parameters) => `The ${field} field must end with one of: ${parameters.join(', ')}.`,
  },

  distinct: {
    name: 'distinct',
    validate: (value, _parameters, field, data) => {
      if (Array.isArray(value)) {
        const seen = new Set<string>()
        for (const item of value) {
          const key = typeof item === 'object' && item !== null ? JSON.stringify(item) : `${typeof item}:${String(item)}`
          if (seen.has(key))
            return false
          seen.add(key)
        }
        return true
      }

      // When applied to an expanded wildcard element like `items.0.id` or `tags.1`,
      // verify uniqueness across sibling indices in the parent array.
      const segments = field.split('.')
      const indexPos = segments.findIndex(seg => /^\d+$/.test(seg))
      if (indexPos === -1)
        return true

      const parentPath = segments.slice(0, indexPos).join('.')
      const parent = parentPath ? readNestedValue(data, parentPath) : data
      if (!Array.isArray(parent))
        return true

      const tail = segments.slice(indexPos + 1).join('.')
      const currentKey = typeof value === 'object' && value !== null ? JSON.stringify(value) : `${typeof value}:${String(value)}`
      let occurrences = 0
      for (let i = 0; i < parent.length; i++) {
        const sibling = tail ? readNestedValue(parent[i], tail) : parent[i]
        const siblingKey = typeof sibling === 'object' && sibling !== null ? JSON.stringify(sibling) : `${typeof sibling}:${String(sibling)}`
        if (siblingKey === currentKey) {
          occurrences++
          if (occurrences > 1)
            return false
        }
      }
      return true
    },
    message: 'The :field field has a duplicate value.',
  },

  regex: {
    name: 'regex',
    validate: (value, parameters) => {
      const pattern = new RegExp(parameters[0])
      return typeof value === 'string' && pattern.test(value)
    },
    message: 'The :field field format is invalid.',
  },

  alpha: {
    name: 'alpha',
    validate: value => typeof value === 'string' && /^[a-z]+$/i.test(value),
    message: 'The :field field must contain only letters.',
  },

  alphaNum: {
    name: 'alpha_num',
    validate: value => typeof value === 'string' && /^[a-z0-9]+$/i.test(value),
    message: 'The :field field must contain only letters and numbers.',
  },

  alphaDash: {
    name: 'alpha_dash',
    validate: value => typeof value === 'string' && /^[\w-]+$/.test(value),
    message: 'The :field field must contain only letters, numbers, dashes, and underscores.',
  },

  date: {
    name: 'date',
    validate: (value) => {
      if (value instanceof Date)
        return !Number.isNaN(value.getTime())
      if (typeof value === 'number')
        return Number.isFinite(value) && !Number.isNaN(new Date(value).getTime())
      if (typeof value === 'string' && value.trim().length > 0)
        return !Number.isNaN(new Date(value).getTime())
      return false
    },
    message: 'The :field field must be a valid date.',
  },

  dateAfter: {
    name: 'after',
    validate: (value, parameters) => {
      if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date))
        return false
      const date = new Date(value)
      const afterDate = new Date(parameters[0])
      return !Number.isNaN(date.getTime()) && !Number.isNaN(afterDate.getTime()) && date > afterDate
    },
    message: (field, parameters) => `The ${field} field must be after ${parameters[0]}.`,
  },

  dateBefore: {
    name: 'before',
    validate: (value, parameters) => {
      if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date))
        return false
      const date = new Date(value)
      const beforeDate = new Date(parameters[0])
      return !Number.isNaN(date.getTime()) && !Number.isNaN(beforeDate.getTime()) && date < beforeDate
    },
    message: (field, parameters) => `The ${field} field must be before ${parameters[0]}.`,
  },

  confirmed: {
    name: 'confirmed',
    validate: (value, parameters, field, data) => {
      const confirmationField = parameters[0] || `${field}_confirmation`
      return value === readNestedValue(data, confirmationField)
    },
    message: 'The :field confirmation does not match.',
  },

  same: {
    name: 'same',
    validate: (value, parameters, _field, data) => {
      return value === readNestedValue(data, parameters[0] || '')
    },
    message: (field, parameters) => `The ${field} field must match ${parameters[0]}.`,
  },

  different: {
    name: 'different',
    validate: (value, parameters, _field, data) => {
      return value !== readNestedValue(data, parameters[0] || '')
    },
    message: (field, parameters) => `The ${field} field must be different from ${parameters[0]}.`,
  },

  json: {
    name: 'json',
    validate: (value) => {
      if (typeof value !== 'string')
        return false
      try {
        JSON.parse(value)
        return true
      }
      catch {
        return false
      }
    },
    message: 'The :field field must be valid JSON.',
  },

  uuid: {
    name: 'uuid',
    validate: (value) => {
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      return typeof value === 'string' && uuidRegex.test(value)
    },
    message: 'The :field field must be a valid UUID.',
  },

  array: {
    name: 'array',
    validate: value => Array.isArray(value),
    message: 'The :field field must be an array.',
  },

  object: {
    name: 'object',
    validate: value => typeof value === 'object' && value !== null && !Array.isArray(value),
    message: 'The :field field must be an object.',
  },
}

/**
 * Database validation rules (require external implementation)
 */
export const DatabaseRules: Record<string, ValidationRule> = {
  unique: {
    name: 'unique',
    validate: async () => {
      throw new Error('Database validation rule "unique" requires an external database implementation registered via validator.registerRule()')
    },
    message: 'The :field field must be unique.',
  },

  exists: {
    name: 'exists',
    validate: async () => {
      throw new Error('Database validation rule "exists" requires an external database implementation registered via validator.registerRule()')
    },
    message: 'The selected :field is invalid.',
  },
}

/**
 * Main validator class
 */
export class Validator {
  private rules: Record<string, ValidationRule> = {}
  private config: ValidatorConfig

  constructor(config: ValidatorConfig = {}) {
    this.config = {
      stopOnFirstFailure: false,
      bail: false,
      ...config,
    }

    // Register built-in rules
    this.registerRules(BuiltInRules)
  }

  /**
   * Register validation rules
   */
  registerRule(rule: ValidationRule): void {
    this.rules[rule.name] = rule
  }

  /**
   * Register multiple validation rules
   */
  registerRules(rules: Record<string, ValidationRule>): void {
    Object.values(rules).forEach(rule => this.registerRule(rule))
  }

  /**
   * Snapshot registered rules (used to inherit custom rules registered on `globalValidator`)
   */
  getRegisteredRules(): Record<string, ValidationRule> {
    return { ...this.rules }
  }

  /**
   * Parse validation rule string (preserves `|` and `,` inside `regex:` patterns,
   * and recognizes modifier tokens like `nullable`/`bail` after `regex:...`).
   */
  private parseRuleString(ruleString: string): Array<{ name: string, parameters: string[] }> {
    const result: Array<{ name: string, parameters: string[] }> = []
    let remaining = ruleString.trim()

    while (remaining.length > 0) {
      if (remaining.startsWith('regex:')) {
        const raw = remaining.slice(6)
        let depthParen = 0
        let depthBracket = 0
        let escaped = false
        let splitIdx = -1
        for (let i = 0; i < raw.length; i++) {
          const ch = raw[i]!
          if (escaped) {
            escaped = false
            continue
          }
          if (ch === '\\') {
            escaped = true
          }
          else if (ch === '[') {
            depthBracket++
          }
          else if (ch === ']' && depthBracket > 0) {
            depthBracket--
          }
          else if (ch === '(' && depthBracket === 0) {
            depthParen++
          }
          else if (ch === ')' && depthBracket === 0 && depthParen > 0) {
            depthParen--
          }
          else if (ch === '|' && depthParen === 0 && depthBracket === 0) {
            const after = raw.slice(i + 1)
            const nextName = after.split(/[:|]/)[0]?.trim() ?? ''
            if (nextName && (Object.hasOwn(this.rules, nextName) || MODIFIER_TOKENS.has(nextName))) {
              splitIdx = i
              break
            }
          }
        }
        if (splitIdx === -1) {
          result.push({ name: 'regex', parameters: [raw] })
          break
        }
        result.push({ name: 'regex', parameters: [raw.slice(0, splitIdx)] })
        remaining = raw.slice(splitIdx + 1).trim()
        continue
      }

      const pipeIdx = remaining.indexOf('|')
      const segment = pipeIdx === -1 ? remaining : remaining.slice(0, pipeIdx)
      remaining = pipeIdx === -1 ? '' : remaining.slice(pipeIdx + 1).trim()

      const trimmed = segment.trim()
      if (!trimmed)
        continue
      const colonIdx = trimmed.indexOf(':')
      if (colonIdx === -1) {
        result.push({ name: trimmed, parameters: [] })
      }
      else {
        const name = trimmed.slice(0, colonIdx).trim()
        const paramStr = trimmed.slice(colonIdx + 1)
        const parameters = name === 'regex' ? [paramStr] : paramStr.split(',')
        result.push({ name, parameters })
      }
    }

    return result
  }

  /**
   * Validate data against rules (supports dot notation and `*` array wildcards)
   */
  async validate(data: Record<string, any>, rules: ValidationRules): Promise<ValidationErrors> {
    const errors: ValidationErrors = {}

    for (const [fieldPattern, fieldRules] of Object.entries(rules)) {
      const concreteFields = expandWildcardPaths(data, fieldPattern)

      const entries: Array<{ rule: ValidationRule | undefined, name: string, parameters: string[] }> = typeof fieldRules === 'string'
        ? this.parseRuleString(fieldRules).map(({ name, parameters }) => ({
            rule: this.rules[name],
            name,
            parameters,
          }))
        : fieldRules.map(rule => ({
            rule: typeof rule.validate === 'function' ? rule : this.rules[rule.name],
            name: rule.name,
            parameters: [],
          }))

      const hasExplicitRequired = entries.some(e => e.name === 'required')
      const isNullable = entries.some(e => e.name === 'nullable')
      const fieldBail = this.config.bail || entries.some(e => e.name === 'bail')

      for (const field of concreteFields) {
        const fieldErrors: string[] = []
        const value = this.getNestedValue(data, field)

        for (const { rule, name, parameters } of entries) {
          if (MODIFIER_TOKENS.has(name))
            continue

          const isImplicitRequired = IMPLICIT_REQUIRED_RULES.has(name)

          // Always run required / required_if / required_with even when empty;
          // skip other rules when optional value is empty or nullable value is null.
          if (!isImplicitRequired) {
            if (isNullable && value === null) {
              continue
            }
            if (!hasExplicitRequired && isEmptyValue(value)) {
              continue
            }
          }

          if (!rule) {
            console.warn(`Validation rule "${name}" not found`)
            continue
          }

          try {
            const isValid = await rule.validate(value, parameters, field, data)

            if (!isValid) {
              const message = this.formatErrorMessage(rule, field, parameters, value, fieldPattern)
              fieldErrors.push(message)

              if (this.config.stopOnFirstFailure || fieldBail) {
                break
              }
            }
          }
          catch (error) {
            console.error(`Error validating rule "${name}" for field "${field}":`, error)
            fieldErrors.push(`Validation error for ${field}`)
            if (this.config.stopOnFirstFailure || fieldBail) {
              break
            }
          }
        }

        if (fieldErrors.length > 0) {
          errors[field] = fieldErrors
          if (this.config.stopOnFirstFailure) {
            return errors
          }
        }
      }
    }

    return errors
  }

  /**
   * Validate and throw `ValidationException` if validation fails.
   * Returns the validated subset of `data` (only declared rule paths).
   */
  async validateOrFail<T = Record<string, any>>(data: Record<string, any>, rules: ValidationRules): Promise<T> {
    const errors = await this.validate(data, rules)

    if (Object.keys(errors).length > 0) {
      throw new ValidationException('Validation failed', errors)
    }

    return extractValidatedData<T>(data, rules)
  }

  /**
   * Get nested value from object using dot notation (prototype-safe)
   */
  private getNestedValue(obj: Record<string, any>, path: string): any {
    return readNestedValue(obj, path)
  }

  /**
   * Format error message (supports wildcard customMessages/customAttributes)
   */
  private formatErrorMessage(
    rule: ValidationRule,
    field: string,
    parameters: string[],
    value?: any,
    fieldPattern?: string,
  ): string {
    const customMessage = this.config.customMessages?.[`${field}.${rule.name}`]
      || (fieldPattern && fieldPattern !== field ? this.config.customMessages?.[`${fieldPattern}.${rule.name}`] : undefined)
      || this.config.customMessages?.[rule.name]

    if (customMessage) {
      return this.replacePlaceholders(customMessage, field, parameters, fieldPattern)
    }

    const message = typeof rule.message === 'function'
      ? rule.message(field, parameters, value)
      : rule.message

    return this.replacePlaceholders(message, field, parameters, fieldPattern)
  }

  /**
   * Replace placeholders in error messages
   */
  private replacePlaceholders(message: string, field: string, parameters: string[], fieldPattern?: string): string {
    const fieldName = this.config.customAttributes?.[field]
      || (fieldPattern ? this.config.customAttributes?.[fieldPattern] : undefined)
      || field.replace(/_/g, ' ')

    return message
      .replace(/:field/g, fieldName)
      .replace(/:attribute/g, fieldName)
      .replace(/:value/g, parameters[0] || '')
      .replace(/:other/g, parameters[1] || '')
  }
}

/**
 * Global validator instance
 */
export const globalValidator: Validator = new Validator()

/**
 * Validation middleware factory.
 * Inherits any custom rules registered on `globalValidator`, and populates
 * `req.validated` with ONLY leaf validated fields (preventing nested mass assignment).
 */
export function createValidationMiddleware(rules: ValidationRules, config?: ValidatorConfig): (req: EnhancedRequest, next: NextFunction) => Promise<Response | null> {
  return async (req: EnhancedRequest, next: NextFunction): Promise<Response | null> => {
    const validator = new Validator(config)
    validator.registerRules(globalValidator.getRegisteredRules())

    const data = Object.create(null) as Record<string, any>
    const copySafe = (src: unknown): void => {
      if (!src || typeof src !== 'object' || Array.isArray(src))
        return
      for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
        if (!UNSAFE_VALIDATION_KEYS.has(k))
          data[k] = v
      }
    }
    copySafe(req.query)
    copySafe(req.params)
    copySafe(req.jsonBody)
    copySafe(req.formBody)

    let validated: Record<string, any>
    try {
      validated = await validator.validateOrFail(data, rules)
    }
    catch (error) {
      if (error instanceof ValidationException) {
        throw error
      }
      throw new ValidationException('Validation error occurred')
    }

    req.validated = validated

    // Keep next() outside validation try/catch so downstream errors propagate intact
    return await next()
  }
}

/**
 * Validation rule builder for fluent API
 */
export class ValidationRuleBuilder {
  private rules: string[] = []

  required(): this {
    this.rules.push('required')
    return this
  }

  requiredIf(otherField: string, ...values: string[]): this {
    this.rules.push(`required_if:${[otherField, ...values].join(',')}`)
    return this
  }

  requiredWith(...fields: string[]): this {
    this.rules.push(`required_with:${fields.join(',')}`)
    return this
  }

  nullable(): this {
    this.rules.push('nullable')
    return this
  }

  bail(): this {
    this.rules.push('bail')
    return this
  }

  string(): this {
    this.rules.push('string')
    return this
  }

  number(): this {
    this.rules.push('number')
    return this
  }

  numeric(): this {
    this.rules.push('numeric')
    return this
  }

  integer(): this {
    this.rules.push('integer')
    return this
  }

  boolean(): this {
    this.rules.push('boolean')
    return this
  }

  email(): this {
    this.rules.push('email')
    return this
  }

  url(): this {
    this.rules.push('url')
    return this
  }

  ip(): this {
    this.rules.push('ip')
    return this
  }

  ipv4(): this {
    this.rules.push('ipv4')
    return this
  }

  ipv6(): this {
    this.rules.push('ipv6')
    return this
  }

  min(value: number): this {
    this.rules.push(`min:${value}`)
    return this
  }

  max(value: number): this {
    this.rules.push(`max:${value}`)
    return this
  }

  size(value: number): this {
    this.rules.push(`size:${value}`)
    return this
  }

  gt(valueOrField: number | string): this {
    this.rules.push(`gt:${valueOrField}`)
    return this
  }

  gte(valueOrField: number | string): this {
    this.rules.push(`gte:${valueOrField}`)
    return this
  }

  lt(valueOrField: number | string): this {
    this.rules.push(`lt:${valueOrField}`)
    return this
  }

  lte(valueOrField: number | string): this {
    this.rules.push(`lte:${valueOrField}`)
    return this
  }

  between(min: number, max: number): this {
    this.rules.push(`between:${min},${max}`)
    return this
  }

  in(...values: string[]): this {
    this.rules.push(`in:${values.join(',')}`)
    return this
  }

  notIn(...values: string[]): this {
    this.rules.push(`not_in:${values.join(',')}`)
    return this
  }

  startsWith(...prefixes: string[]): this {
    this.rules.push(`starts_with:${prefixes.join(',')}`)
    return this
  }

  endsWith(...suffixes: string[]): this {
    this.rules.push(`ends_with:${suffixes.join(',')}`)
    return this
  }

  distinct(): this {
    this.rules.push('distinct')
    return this
  }

  regex(pattern: string): this {
    this.rules.push(`regex:${pattern}`)
    return this
  }

  alpha(): this {
    this.rules.push('alpha')
    return this
  }

  alphaNum(): this {
    this.rules.push('alpha_num')
    return this
  }

  alphaDash(): this {
    this.rules.push('alpha_dash')
    return this
  }

  date(): this {
    this.rules.push('date')
    return this
  }

  after(date: string): this {
    this.rules.push(`after:${date}`)
    return this
  }

  before(date: string): this {
    this.rules.push(`before:${date}`)
    return this
  }

  confirmed(field?: string): this {
    this.rules.push(field ? `confirmed:${field}` : 'confirmed')
    return this
  }

  same(field: string): this {
    this.rules.push(`same:${field}`)
    return this
  }

  different(field: string): this {
    this.rules.push(`different:${field}`)
    return this
  }

  json(): this {
    this.rules.push('json')
    return this
  }

  uuid(): this {
    this.rules.push('uuid')
    return this
  }

  array(): this {
    this.rules.push('array')
    return this
  }

  object(): this {
    this.rules.push('object')
    return this
  }

  unique(table: string, column?: string): this {
    this.rules.push(column ? `unique:${table},${column}` : `unique:${table}`)
    return this
  }

  exists(table: string, column?: string): this {
    this.rules.push(column ? `exists:${table},${column}` : `exists:${table}`)
    return this
  }

  custom(ruleName: string, ...parameters: string[]): this {
    this.rules.push(parameters.length > 0 ? `${ruleName}:${parameters.join(',')}` : ruleName)
    return this
  }

  build(): string {
    return this.rules.join('|')
  }
}

/**
 * Factory function to create validation rule builder
 */
export function rule(): ValidationRuleBuilder {
  return new ValidationRuleBuilder()
}

/**
 * Validation helper functions
 */
export const ValidationHelpers = {
  /**
   * Create validation rules object
   */
  rules(rules: Record<string, string | ValidationRuleBuilder>): ValidationRules {
    const result: ValidationRules = {}

    for (const [field, fieldRules] of Object.entries(rules)) {
      result[field] = fieldRules instanceof ValidationRuleBuilder
        ? fieldRules.build()
        : fieldRules
    }

    return result
  },

  /**
   * Validate single value
   */
  async validateValue(value: any, rules: string, field = 'value'): Promise<string[]> {
    const validator = new Validator()
    validator.registerRules(globalValidator.getRegisteredRules())
    const errors = await validator.validate({ [field]: value }, { [field]: rules })
    return errors[field] || []
  },

  /**
   * Check if value passes validation
   */
  async passes(value: any, rules: string): Promise<boolean> {
    const errors = await this.validateValue(value, rules)
    return errors.length === 0
  },

  /**
   * Check if value fails validation
   */
  async fails(value: any, rules: string): Promise<boolean> {
    return !(await this.passes(value, rules))
  },
}
