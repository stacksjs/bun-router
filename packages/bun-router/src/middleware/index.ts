import type { AuthOptions } from './auth'
import type { CsrfOptions } from './csrf'
import type { JsonBodyOptions } from './json_body'
import process from 'node:process'
import Auth, {
  apiKeyAuth,
  basicAuth,
  bearerAuth,
  extractApiKey,
  extractBasicAuth,
  extractBearerToken,
  jwtAuth,
  oauth2Auth,
} from './auth'
import Cors from './cors'
import Csrf from './csrf'
import JsonBody from './json_body'
import { rateLimit as createRateLimit } from './rate_limit'
import RequestId from './request_id'
import RequestSigning from './request_signing'
import Session from './session'

// Export middleware classes
export { default as Auth } from './auth'
export { default as ContentSecurityPolicy } from './content_security_policy'
export { contentSecurityPolicy } from './content_security_policy'
export { default as Cors } from './cors'
export { default as Csrf } from './csrf'
export { default as DDoSProtection } from './ddos_protection'
export { ddosProtection } from './ddos_protection'
export { default as FileSecurity } from './file_security'
export { default as FileUpload } from './file_upload'
export { documentUpload, fileUpload, imageUpload, multipleFileUpload, singleFileUpload } from './file_upload'
export { default as Helmet } from './helmet'
export { default as InputValidation } from './input_validation'
export { inputValidation } from './input_validation'
export { default as JsonBody } from './json_body'
export { default as PerformanceAlerting, performanceAlerting } from './performance_alerting'
export { default as PerformanceDashboard, performanceDashboard } from './performance_dashboard'
export { default as PerformanceMonitor, performanceMonitor } from './performance_monitor'
export { default as RateLimit } from './rate_limit'
// Export factory functions for easier usage
export { rateLimit } from './rate_limit'
export { default as RequestId } from './request_id'
export { InMemoryNonceStore, default as RequestSigning, requestSigning, signRequest, verifySignature } from './request_signing'
export type { NonceStore, RequestSigningOptions, SignatureAlgorithm, SignedPart } from './request_signing'
export { SignatureError } from './request_signing'
export { default as RequestTracer, requestTracer } from './request_tracer'
export { fileCache, hybridCache, memoryCache, ResponseCache, responseCache } from './response_cache'
export type { CacheEntry, ResponseCacheOptions } from './response_cache'
export { default as Security } from './security'
export { security } from './security'
export { default as SecuritySuite, securityPresets, securitySuite } from './security_suite'
export type { SecuritySuiteOptions } from './security_suite'

export { default as Session } from './session'

// Authentication helper exports
export {
  apiKeyAuth,
  basicAuth,
  bearerAuth,
  extractApiKey,
  extractBasicAuth,
  extractBearerToken,
  jwtAuth,
  oauth2Auth,
}

// Factory functions for easier middleware creation (forwarding optional configs)
export const cors = (): Cors => new Cors()
export const jsonBody = (options?: JsonBodyOptions): JsonBody => new JsonBody(options)
export const requestId = (): RequestId => new RequestId()
export const session = (options?: ConstructorParameters<typeof Session>[0]): Session => new Session(options)
export const csrf = (options?: CsrfOptions): Csrf => new Csrf(options)
export function auth(options?: Partial<AuthOptions>): Auth {
  return new Auth({
    type: 'bearer',
    // Fail closed by default — callers must supply a real validator
    validator: () => false,
    ...options,
  })
}

// Per-entry lazy factories so touching one key never instantiates all 8 middlewares
// (avoids unnecessary RateLimit / Session background timers on unused entries)
const BUILTIN_MIDDLEWARE_FACTORIES: Record<string, () => any> = {
  'Middleware/Cors': () => new Cors(),
  'Middleware/JsonBody': () => new JsonBody(),
  'Middleware/RequestId': () => new RequestId(),
  'Middleware/Session': () => new Session(),
  'Middleware/Csrf': () => new Csrf(),
  'Middleware/Auth': () => new Auth({
    type: 'bearer',
    // Fail closed until configured with a real validator
    validator: () => false,
  }),
  'Middleware/RateLimit': () => createRateLimit(),
  'Middleware/RequestSigning': () => new RequestSigning({
    secret: process.env.REQUEST_SIGNING_SECRET || '',
  }),
}

const instantiatedMiddleware: Record<string, any> = Object.create(null)
const deletedKeys = new Set<string>()

function hasMiddlewareKey(prop: string): boolean {
  if (deletedKeys.has(prop))
    return false
  return Object.hasOwn(instantiatedMiddleware, prop) || Object.hasOwn(BUILTIN_MIDDLEWARE_FACTORIES, prop)
}

function resolveMiddlewareEntry(prop: string): any {
  if (deletedKeys.has(prop))
    return undefined
  if (Object.hasOwn(instantiatedMiddleware, prop)) {
    return instantiatedMiddleware[prop]
  }
  if (Object.hasOwn(BUILTIN_MIDDLEWARE_FACTORIES, prop)) {
    const instance = BUILTIN_MIDDLEWARE_FACTORIES[prop]!()
    instantiatedMiddleware[prop] = instance
    return instance
  }
  return undefined
}

export const middleware: Record<string, any> = new Proxy({} as Record<string, any>, {
  get(_target, prop) {
    if (typeof prop !== 'string')
      return undefined
    return resolveMiddlewareEntry(prop)
  },
  has(_target, prop) {
    return typeof prop === 'string' && hasMiddlewareKey(prop)
  },
  set(_target, prop, value) {
    if (typeof prop !== 'string')
      return false
    deletedKeys.delete(prop)
    instantiatedMiddleware[prop] = value
    return true
  },
  deleteProperty(_target, prop) {
    if (typeof prop !== 'string')
      return false
    delete instantiatedMiddleware[prop]
    deletedKeys.add(prop)
    return true
  },
  ownKeys() {
    const keys = new Set<string>()
    for (const k of Object.keys(BUILTIN_MIDDLEWARE_FACTORIES)) {
      if (!deletedKeys.has(k))
        keys.add(k)
    }
    for (const k of Object.keys(instantiatedMiddleware)) {
      if (!deletedKeys.has(k))
        keys.add(k)
    }
    return Array.from(keys)
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (typeof prop !== 'string' || !hasMiddlewareKey(prop)) {
      return undefined
    }
    return {
      configurable: true,
      enumerable: true,
      writable: true,
      value: resolveMiddlewareEntry(prop),
    }
  },
})

export default middleware
