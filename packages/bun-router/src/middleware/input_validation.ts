import type { EnhancedRequest, NextFunction } from '../types'
import { config } from '../config'
import { BodyTooLargeError, createBoundedBodyStream, readBoundedText } from '../request/bounded-body'

// Hoisted format regexes — previously compiled on every validation call
const EMAIL_REGEX = /^[^\s@]+@[^\s@][^\s.@]*\.[^\s@]+$/
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface ValidationRule {
  type: 'string' | 'number' | 'boolean' | 'email' | 'url' | 'uuid' | 'date' | 'regex' | 'custom'
  required?: boolean
  min?: number
  max?: number
  pattern?: RegExp
  enum?: unknown[]
  custom?: (value: unknown) => boolean | string
  sanitize?: boolean
  transform?: (value: unknown) => unknown
}

export interface ValidationSchema {
  [key: string]: ValidationRule | ValidationSchema
}

export interface InputValidationOptions {
  enabled?: boolean
  schemas?: {
    query?: ValidationSchema
    body?: ValidationSchema
    headers?: ValidationSchema
    params?: ValidationSchema
  }
  sanitizeByDefault?: boolean
  strictMode?: boolean
  allowUnknownFields?: boolean
  maxDepth?: number
  onValidationError?: (errors: ValidationError[]) => Response
}

export interface ValidationError {
  field: string
  message: string
  value: any
  rule: string
}

export default class InputValidation {
  private options: InputValidationOptions

  constructor(options: InputValidationOptions = {}) {
    const validationConfig = config.server?.security?.inputValidation || {}

    this.options = {
      enabled: options.enabled ?? validationConfig.enabled ?? true,
      schemas: (options.schemas ?? validationConfig.schemas ?? {}) as InputValidationOptions['schemas'],
      sanitizeByDefault: options.sanitizeByDefault ?? validationConfig.sanitizeByDefault ?? true,
      strictMode: options.strictMode ?? validationConfig.strictMode ?? false,
      allowUnknownFields: options.allowUnknownFields ?? validationConfig.allowUnknownFields ?? true,
      maxDepth: options.maxDepth ?? validationConfig.maxDepth ?? 10,
      onValidationError: options.onValidationError,
    }
  }

  private validateValue(value: any, rule: ValidationRule, fieldPath: string): ValidationError[] {
    const errors: ValidationError[] = []

    // Check required
    if (rule.required && (value === undefined || value === null || value === '')) {
      errors.push({
        field: fieldPath,
        message: 'Field is required',
        value,
        rule: 'required',
      })
      return errors
    }

    // Skip validation if value is undefined/null and not required
    if (value === undefined || value === null) {
      return errors
    }

    // Type validation
    switch (rule.type) {
      case 'string':
        if (typeof value !== 'string') {
          errors.push({
            field: fieldPath,
            message: 'Must be a string',
            value,
            rule: 'type',
          })
        }
        else {
          if (rule.min !== undefined && value.length < rule.min) {
            errors.push({
              field: fieldPath,
              message: `Must be at least ${rule.min} characters`,
              value,
              rule: 'min',
            })
          }
          if (rule.max !== undefined && value.length > rule.max) {
            errors.push({
              field: fieldPath,
              message: `Must be at most ${rule.max} characters`,
              value,
              rule: 'max',
            })
          }
        }
        break

      case 'number': {
        const isValidNumber = typeof value === 'number'
          ? Number.isFinite(value)
          : (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
        const num = isValidNumber ? Number(value) : Number.NaN
        if (!isValidNumber) {
          errors.push({
            field: fieldPath,
            message: 'Must be a number',
            value,
            rule: 'type',
          })
        }
        else {
          if (rule.min !== undefined && num < rule.min) {
            errors.push({
              field: fieldPath,
              message: `Must be at least ${rule.min}`,
              value,
              rule: 'min',
            })
          }
          if (rule.max !== undefined && num > rule.max) {
            errors.push({
              field: fieldPath,
              message: `Must be at most ${rule.max}`,
              value,
              rule: 'max',
            })
          }
        }
        break
      }
      case 'boolean':
        if (typeof value !== 'boolean' && value !== 'true' && value !== 'false') {
          errors.push({
            field: fieldPath,
            message: 'Must be a boolean',
            value,
            rule: 'type',
          })
        }
        break

      case 'email': {
        if (typeof value !== 'string' || !EMAIL_REGEX.test(value)) {
          errors.push({
            field: fieldPath,
            message: 'Must be a valid email address',
            value,
            rule: 'format',
          })
        }
        break
      }
      case 'url': {
        let validUrl = false
        if (typeof value === 'string') {
          try {
            const parsed = new URL(value)
            validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:'
          }
          catch {
            validUrl = false
          }
        }
        if (!validUrl) {
          errors.push({
            field: fieldPath,
            message: 'Must be a valid URL',
            value,
            rule: 'format',
          })
        }
        break
      }

      case 'uuid': {
        if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
          errors.push({
            field: fieldPath,
            message: 'Must be a valid UUID',
            value,
            rule: 'format',
          })
        }
        break
      }
      case 'date': {
        const isDateInput = value instanceof Date
          || (typeof value === 'string' && value.trim() !== '')
          || (typeof value === 'number' && Number.isFinite(value))
        const date = isDateInput ? new Date(value) : new Date(Number.NaN)
        if (Number.isNaN(date.getTime())) {
          errors.push({
            field: fieldPath,
            message: 'Must be a valid date',
            value,
            rule: 'format',
          })
        }
        break
      }
      case 'regex':
        if (typeof value !== 'string' || (rule.pattern && !rule.pattern.test(value))) {
          errors.push({
            field: fieldPath,
            message: 'Does not match required pattern',
            value,
            rule: 'pattern',
          })
        }
        break

      case 'custom':
        if (rule.custom) {
          const result = rule.custom(value)
          if (result !== true) {
            errors.push({
              field: fieldPath,
              message: typeof result === 'string' ? result : 'Custom validation failed',
              value,
              rule: 'custom',
            })
          }
        }
        break
    }

    // Enum validation
    if (rule.enum && !rule.enum.includes(value)) {
      errors.push({
        field: fieldPath,
        message: `Must be one of: ${rule.enum.join(', ')}`,
        value,
        rule: 'enum',
      })
    }

    // Pattern validation — skipped for type 'regex', which already
    // validated the pattern above (running it twice produced duplicate
    // errors for the same field)
    if (rule.type !== 'regex' && rule.pattern && typeof value === 'string' && !rule.pattern.test(value)) {
      errors.push({
        field: fieldPath,
        message: 'Does not match required pattern',
        value,
        rule: 'pattern',
      })
    }

    return errors
  }

  private sanitizeValue(value: any, rule: ValidationRule): any {
    const shouldSanitize = rule.sanitize ?? this.options.sanitizeByDefault
    if (!shouldSanitize) {
      return rule.transform ? rule.transform(value) : value
    }

    if (typeof value === 'string') {
      // Basic HTML sanitization
      value = value
        .replace(/[<>'"&]/g, (match) => {
          const entities: Record<string, string> = {
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            '\'': '&#x27;',
            '&': '&amp;',
          }
          return entities[match] || match
        })
        .trim()
    }

    // Apply transformation if provided
    if (rule.transform) {
      value = rule.transform(value)
    }

    return value
  }

  private validateObject(obj: any, schema: ValidationSchema, basePath = '', depth = 0): ValidationError[] {
    const errors: ValidationError[] = []

    if (depth > this.options.maxDepth!) {
      errors.push({
        field: basePath,
        message: 'Maximum nesting depth exceeded',
        value: obj,
        rule: 'depth',
      })
      return errors
    }

    // Check for unknown fields in strict mode (guard against prototype keys)
    if (this.options.strictMode && !this.options.allowUnknownFields && obj && typeof obj === 'object') {
      for (const key of Object.keys(obj)) {
        if (!Object.hasOwn(schema, key)) {
          errors.push({
            field: basePath ? `${basePath}.${key}` : key,
            message: 'Unknown field',
            value: obj[key],
            rule: 'unknown',
          })
        }
      }
    }

    // Validate known fields
    for (const [key, rule] of Object.entries(schema)) {
      const fieldPath = basePath ? `${basePath}.${key}` : key
      const value = obj && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined

      if (typeof rule === 'object' && !('type' in rule)) {
        // Nested schema — validate even when parent is absent so nested required fields fire
        errors.push(...this.validateObject(value && typeof value === 'object' ? value : {}, rule as ValidationSchema, fieldPath, depth + 1))
      }
      else {
        // Validation rule
        const validationRule = rule as ValidationRule
        errors.push(...this.validateValue(value, validationRule, fieldPath))

        // Sanitize if needed (only when field is actually present — never inject `undefined`)
        const shouldSanitize = validationRule.sanitize ?? this.options.sanitizeByDefault
        if (value !== undefined && obj && typeof obj === 'object' && (shouldSanitize || validationRule.transform)) {
          obj[key] = this.sanitizeValue(value, validationRule)
        }
      }
    }

    return errors
  }

  private async parseRequestBody(req: EnhancedRequest): Promise<any> {
    const contentType = req.headers.get('content-type') || ''
    const maxBodySize = (this.options as any).maxBodySize ?? 1024 * 1024 // 1 MiB default

    try {
      if (contentType.includes('application/json')) {
        const raw = await readBoundedText(req, maxBodySize)
        return raw.trim().length > 0 ? JSON.parse(raw) : {}
      }
      else if (contentType.includes('application/x-www-form-urlencoded')) {
        const raw = await readBoundedText(req, maxBodySize)
        const result: Record<string, any> = Object.create(null)
        for (const [key, value] of new URLSearchParams(raw).entries()) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype')
            continue
          result[key] = value
        }
        return result
      }
      else if (contentType.includes('multipart/form-data')) {
        const cloned = req.clone()
        const boundedStream = cloned.body ? createBoundedBodyStream(cloned.body, maxBodySize) : null
        const formData = await new Response(boundedStream, { headers: cloned.headers }).formData()
        const result: Record<string, any> = Object.create(null)
        for (const [key, value] of (formData as any).entries()) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype')
            continue
          result[key] = value
        }
        return result
      }
    }
    catch (error) {
      if (error instanceof BodyTooLargeError) {
        throw error
      }
      console.error(error)
      throw new Error('Invalid request body format')
    }

    return {}
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    if (!this.options.enabled) {
      const response = await next()
      return response || new Response('Not Found', { status: 404 })
    }

    const allErrors: ValidationError[] = []
    const url = new URL(req.url)

    try {
      // Validate query parameters
      if (this.options.schemas?.query) {
        const queryParams: Record<string, any> = Object.create(null)
        for (const [key, value] of url.searchParams.entries()) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype')
            continue
          queryParams[key] = value
        }
        const queryErrors = this.validateObject(queryParams, this.options.schemas.query)
        allErrors.push(...queryErrors)
        ;(req as any).validatedQuery = queryParams
      }

      // Validate request body
      if (this.options.schemas?.body && req.method !== 'GET' && req.method !== 'HEAD') {
        try {
          const body = await this.parseRequestBody(req)
          const bodyErrors = this.validateObject(body, this.options.schemas.body)
          allErrors.push(...bodyErrors)

          // Attach validated body to request
          req.validatedBody = body
        }
        catch (error) {
          if (error instanceof BodyTooLargeError) {
            return new Response(JSON.stringify({ error: 'Payload Too Large' }), {
              status: 413,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          allErrors.push({
            field: 'body',
            message: error instanceof Error ? error.message : 'Invalid request body',
            value: null,
            rule: 'parse',
          })
        }
      }

      // Validate headers
      if (this.options.schemas?.headers) {
        const headers: Record<string, any> = Object.create(null)
        for (const [key, value] of req.headers.entries()) {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype')
            continue
          headers[key] = value
        }
        const headerErrors = this.validateObject(headers, this.options.schemas.headers)
        allErrors.push(...headerErrors)
        ;(req as any).validatedHeaders = headers
      }

      // Validate route parameters
      if (this.options.schemas?.params && req.params) {
        const paramErrors = this.validateObject(req.params, this.options.schemas.params)
        allErrors.push(...paramErrors)
      }
    }
    catch (error) {
      console.error('Input validation error:', error)
      return new Response('Internal Server Error', { status: 500 })
    }

    // Return validation errors if any (omit raw sensitive values from default response)
    if (allErrors.length > 0) {
      if (this.options.onValidationError) {
        return this.options.onValidationError(allErrors)
      }

      return new Response(JSON.stringify({
        error: 'Validation Error',
        message: 'Request validation failed',
        errors: allErrors.map(({ field, message, rule }) => ({ field, message, rule })),
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    // Run downstream handler OUTSIDE validation try/catch
    const response = await next()
    return response || new Response('Not Found', { status: 404 })
  }
}

// Factory function for easy use
export function inputValidation(options: InputValidationOptions = {}): (req: EnhancedRequest, next: NextFunction) => Promise<Response> {
  const instance = new InputValidation(options)
  return async (req: EnhancedRequest, next: NextFunction) => instance.handle(req, next)
}
