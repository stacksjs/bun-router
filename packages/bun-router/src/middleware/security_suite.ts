import type { EnhancedRequest, MiddlewareHandler, NextFunction } from '../types'
import { config } from '../config'
import ContentSecurityPolicy from './content_security_policy'
import DDoSProtection from './ddos_protection'
import Helmet from './helmet'
import InputValidation from './input_validation'
import Security from './security'

export interface SecuritySuiteOptions {
  helmet?: boolean | object
  security?: boolean | object
  ddosProtection?: boolean | object
  inputValidation?: boolean | object
  contentSecurityPolicy?: boolean | object
  order?: string[]
}

/**
 * Comprehensive security middleware suite that combines multiple security layers
 */
export default class SecuritySuite {
  private middlewares: MiddlewareHandler[] = []
  private disposableInstances: Array<{ destroy?: () => void }> = []

  constructor(options: SecuritySuiteOptions = {}) {
    const securityConfig = (config.server?.security || {}) as any

    // Default order of security middleware execution
    const defaultOrder = [
      'ddosProtection',
      'security',
      'helmet',
      'contentSecurityPolicy',
      'inputValidation',
    ]

    const order = options.order || defaultOrder

    // Explicit per-route options take precedence over global config;
    // `{ enabled: false }` also disables instantiation (no leaked background timers)
    const isLayerEnabled = (opt: boolean | object | undefined, globalDefault: boolean): boolean => {
      if (opt === false)
        return false
      if (opt === true)
        return true
      if (opt && typeof opt === 'object') {
        return (opt as { enabled?: boolean }).enabled !== false
      }
      return globalDefault
    }

    const ddosEnabled = isLayerEnabled(options.ddosProtection, securityConfig.ddos?.enabled !== false)
    const securityEnabled = isLayerEnabled(options.security, true)
    const helmetEnabled = isLayerEnabled(options.helmet, securityConfig.helmet?.enabled !== false)
    const cspEnabled = isLayerEnabled(options.contentSecurityPolicy, securityConfig.helmet?.contentSecurityPolicy !== false)
    const inputValEnabled = isLayerEnabled(options.inputValidation, securityConfig.inputValidation?.enabled !== false)

    const hasDedicatedCsp = cspEnabled && order.includes('contentSecurityPolicy')
    const hasHelmet = helmetEnabled && order.includes('helmet')

    // Initialize middleware based on configuration and order
    for (const middlewareName of order) {
      switch (middlewareName) {
        case 'ddosProtection':
          if (ddosEnabled) {
            const ddosOptions = typeof options.ddosProtection === 'object'
              ? options.ddosProtection
              : {}
            const ddosInstance = new DDoSProtection(ddosOptions)
            this.disposableInstances.push(ddosInstance)
            this.middlewares.push((req: EnhancedRequest, next: NextFunction) =>
              ddosInstance.handle(req, next),
            )
          }
          break

        case 'security':
          if (securityEnabled) {
            const rawSecOptions = typeof options.security === 'object'
              ? (options.security as any)
              : {}
            // Avoid overwriting Helmet's configured headers when Helmet is also active
            const securityOptions = hasHelmet
              ? {
                  ...rawSecOptions,
                  responseSecurity: {
                    addSecurityHeaders: false,
                    ...rawSecOptions.responseSecurity,
                  },
                }
              : rawSecOptions
            const securityInstance = new Security(securityOptions)
            this.middlewares.push((req: EnhancedRequest, next: NextFunction) =>
              securityInstance.handle(req, next),
            )
          }
          break

        case 'helmet':
          if (helmetEnabled) {
            const rawHelmetOptions = typeof options.helmet === 'object'
              ? (options.helmet as any)
              : {}
            // Avoid overwriting ContentSecurityPolicy's stricter CSP when dedicated CSP runs
            const helmetOptions = hasDedicatedCsp && rawHelmetOptions.contentSecurityPolicy === undefined
              ? { ...rawHelmetOptions, contentSecurityPolicy: false }
              : rawHelmetOptions
            const helmetInstance = new Helmet(helmetOptions)
            this.middlewares.push((req: EnhancedRequest, next: NextFunction) =>
              helmetInstance.handle(req, next),
            )
          }
          break

        case 'contentSecurityPolicy':
          if (cspEnabled) {
            const cspOptions = typeof options.contentSecurityPolicy === 'object'
              ? options.contentSecurityPolicy
              : {}
            const cspInstance = new ContentSecurityPolicy(cspOptions)
            this.middlewares.push((req: EnhancedRequest, next: NextFunction) =>
              cspInstance.handle(req, next),
            )
          }
          break

        case 'inputValidation':
          if (inputValEnabled) {
            const validationOptions = typeof options.inputValidation === 'object'
              ? options.inputValidation
              : {}
            const validationInstance = new InputValidation(validationOptions)
            this.middlewares.push((req: EnhancedRequest, next: NextFunction) =>
              validationInstance.handle(req, next),
            )
          }
          break
      }
    }
  }

  /**
   * Release any background timers held by child security middleware (e.g. DDoSProtection)
   */
  destroy(): void {
    for (const inst of this.disposableInstances) {
      inst.destroy?.()
    }
    this.disposableInstances = []
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response | null> {
    // Execute all security middleware in sequence
    let currentIndex = 0

    const executeNext = async (): Promise<Response | null> => {
      if (currentIndex >= this.middlewares.length) {
        return await next()
      }

      const middleware = this.middlewares[currentIndex++]
      return await middleware(req, executeNext)
    }

    return await executeNext()
  }
}

/**
 * Factory function to create a security suite middleware
 */
export function securitySuite(options: SecuritySuiteOptions = {}): MiddlewareHandler & { destroy: () => void } {
  const instance = new SecuritySuite(options)
  const handler = (async (req: EnhancedRequest, next: NextFunction) => instance.handle(req, next)) as MiddlewareHandler & { destroy: () => void }
  handler.destroy = () => instance.destroy()
  return handler
}

/**
 * Preset configurations for different security levels
 */
export const securityPresets = {
  /**
   * Basic security - minimal performance impact
   */
  basic: (): MiddlewareHandler => securitySuite({
    helmet: true,
    security: {
      attackPrevention: { enabled: true },
      requestFiltering: { enabled: true },
      responseSecurity: { enabled: true },
    },
    ddosProtection: false,
    inputValidation: false,
    contentSecurityPolicy: false,
  }),

  /**
   * Standard security - balanced security and performance
   */
  standard: (): MiddlewareHandler => securitySuite({
    helmet: true,
    security: true,
    ddosProtection: {
      enabled: true,
      maxRequestsPerMinute: 200,
      burstLimit: 50,
    },
    inputValidation: {
      enabled: true,
      sanitizeByDefault: true,
    },
    contentSecurityPolicy: false,
  }),

  /**
   * High security - maximum protection
   */
  high: (): MiddlewareHandler => securitySuite({
    helmet: true,
    security: true,
    ddosProtection: {
      enabled: true,
      maxRequestsPerMinute: 100,
      burstLimit: 20,
      blockDuration: 600000, // 10 minutes
    },
    inputValidation: {
      enabled: true,
      sanitizeByDefault: true,
      strictMode: true,
    },
    contentSecurityPolicy: {
      directives: {
        'default-src': ['\'self\''],
        'script-src': ['\'self\''],
        'style-src': ['\'self\''],
        'img-src': ['\'self\'', 'data:'],
        'font-src': ['\'self\''],
        'connect-src': ['\'self\''],
        'media-src': ['\'self\''],
        'object-src': ['\'none\''],
        'child-src': ['\'none\''],
        'worker-src': ['\'self\''],
        'frame-ancestors': ['\'none\''],
        'form-action': ['\'self\''],
        'base-uri': ['\'self\''],
        'manifest-src': ['\'self\''],
      },
    },
  }),

  /**
   * API security - optimized for API endpoints
   */
  api: (): MiddlewareHandler => securitySuite({
    helmet: {
      contentSecurityPolicy: false, // Not needed for APIs
      frameguard: false,
    },
    security: {
      attackPrevention: { enabled: true },
      requestFiltering: {
        enabled: true,
        allowedMethods: ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE', 'PATCH'],
      },
      responseSecurity: { enabled: true },
    },
    ddosProtection: {
      enabled: true,
      maxRequestsPerMinute: 500,
      burstLimit: 100,
    },
    inputValidation: {
      enabled: true,
      sanitizeByDefault: true,
    },
    contentSecurityPolicy: false,
  }),

  /**
   * Development security - minimal restrictions for development
   */
  development: (): MiddlewareHandler => securitySuite({
    helmet: {
      contentSecurityPolicy: false,
      hsts: false,
    },
    security: {
      attackPrevention: { enabled: true },
      requestFiltering: {
        enabled: false,
        blockSuspiciousPatterns: false,
      },
      responseSecurity: { enabled: false },
    },
    ddosProtection: false,
    inputValidation: {
      enabled: true,
      sanitizeByDefault: false,
      strictMode: false,
    },
    contentSecurityPolicy: false,
  }),
}
