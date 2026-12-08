import type { RouterConfig } from './types'
import process from 'node:process'

/**
 * Default configuration for the router
 */
export const defaultConfig: RouterConfig = {
  // General settings
  verbose: false,

  // Route paths
  routesPath: 'routes',
  apiRoutesPath: 'routes/api.ts',
  webRoutesPath: 'routes/web.ts',

  // URL prefixes
  apiPrefix: '/api',
  webPrefix: '',

  // Default middleware configuration
  defaultMiddleware: {
    api: [
      'security',
      'helmet',
      'cors',
      'rate_limit',
      'json_body',
      'request_id',
    ],
    web: [
      'security',
      'helmet',
      'ddos_protection',
      'session',
      'csrf',
    ],
  },

  // Documentation settings
  docs: {
    output: 'api-reference.md',
    groupBy: 'path' as const,
    includeExamples: true,
    title: 'API Reference',
    description: 'API documentation for the application.',
    version: '1.0.0',
    baseUrl: 'http://localhost:3000',
    contact: {
      name: 'API Support',
      email: 'support@example.com',
      url: 'https://example.com/support',
    },
    security: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
  },

  // Server settings
  server: {
    port: 3000,
    hostname: 'localhost',
    development: process.env.NODE_ENV !== 'production',
    cors: {
      enabled: true,
      origin: '*',
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      exposedHeaders: ['X-Request-Id'],
      credentials: false,
      maxAge: 86400,
    },
    rateLimit: {
      enabled: true,
      max: 100,
      timeWindow: 60000, // 1 minute
      message: 'Too many requests, please try again later',
    },
    compression: {
      enabled: true,
      level: 6,
      threshold: 1024, // bytes
    },
    static: {
      enabled: true,
      dir: 'public',
      maxAge: 86400,
    },
    performance: {
      cache: {
        enabled: false,
        type: 'memory',
        ttl: 3600,
      },
      prefetch: {
        enabled: false,
        paths: [],
        maxConcurrent: 5,
      },
      optimization: {
        minify: false,
        compress: false,
        treeshake: false,
        lazyLoad: false,
        chunkSize: 50000,
      },
      monitoring: {
        enabled: false,
        metrics: {
          responseTime: true,
          memoryUsage: true,
          cpuUsage: true,
          errorRate: true,
          requestRate: true,
          cacheStats: true,
        },
        tracing: {
          enabled: false,
          sampleRate: 0.1,
          exporters: ['console'],
          propagation: ['w3c'],
        },
        logging: {
          level: 'info',
          format: 'json',
          destination: 'console',
        },
      },
    },
    security: {
      schemes: {},
      rateLimit: {
        enabled: true,
        max: 100,
        timeWindow: 60000,
      },
      cors: {
        enabled: true,
        origin: '*',
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
      },
      csrf: {
        enabled: true,
        secret: process.env.CSRF_SECRET,
        cookie: {
          name: 'csrf-token',
          options: {
            httpOnly: true,
            secure: true,
            sameSite: 'strict',
          },
        },
      },
      helmet: {
        enabled: true,
        contentSecurityPolicy: {
          directives: {
            'default-src': ['\'self\''],
            'script-src': ['\'self\'', '\'unsafe-inline\''],
            'style-src': ['\'self\'', '\'unsafe-inline\''],
            'img-src': ['\'self\'', 'data:', 'https:'],
            'font-src': ['\'self\''],
            'connect-src': ['\'self\''],
            'media-src': ['\'self\''],
            'object-src': ['\'none\''],
            'child-src': ['\'self\''],
            'worker-src': ['\'self\''],
            'frame-ancestors': ['\'none\''],
            'form-action': ['\'self\''],
            'base-uri': ['\'self\''],
            'manifest-src': ['\'self\''],
          },
        },
        xssFilter: true,
        noSniff: true,
        frameOptions: 'DENY',
        hidePoweredBy: true,
        hsts: {
          maxAge: 31536000,
          includeSubDomains: true,
          preload: true,
        },
        referrerPolicy: 'strict-origin-when-cross-origin',
      },
      ddos: {
        enabled: true,
        maxRequestsPerSecond: 10,
        maxRequestsPerMinute: 100,
        maxRequestsPerHour: 1000,
        burstLimit: 20,
        windowSize: 60000,
        blockDuration: 300000,
        whitelistedIPs: [],
        blacklistedIPs: [],
        trustProxy: false,
        store: 'memory',
      },
      inputValidation: {
        enabled: true,
        sanitizeByDefault: true,
        strictMode: false,
        allowUnknownFields: true,
        maxDepth: 10,
      },
      attackPrevention: {
        enabled: true,
        sqlInjection: true,
        xss: true,
        pathTraversal: true,
        commandInjection: true,
        ldapInjection: true,
        xxe: true,
        customPatterns: [],
      },
      requestFiltering: {
        enabled: true,
        blockSuspiciousPatterns: true,
        maxRequestsPerMinute: 1000,
        blockUserAgents: [
          'sqlmap',
          'nikto',
          'nessus',
          'openvas',
          'nmap',
          'masscan',
          'zap',
          'w3af',
        ],
        allowedMethods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'],
        requireUserAgent: false,
        maxBodySize: 10485760, // 10MB
        maxUrlLength: 2048,
        maxHeaderSize: 8192,
        allowedContentTypes: [
          'application/json',
          'application/x-www-form-urlencoded',
          'multipart/form-data',
          'text/plain',
          'text/html',
          'application/xml',
          'text/xml',
        ],
      },
      ipFiltering: {
        enabled: false,
        whitelist: [],
        blacklist: [],
        blockPrivateIPs: false,
        blockCloudProviders: false,
        geoBlocking: {
          enabled: false,
          allowedCountries: [],
          blockedCountries: [],
        },
      },
      responseSecurity: {
        enabled: true,
        removeServerHeaders: true,
        addSecurityHeaders: true,
        sanitizeErrors: true,
        preventInfoDisclosure: true,
      },
      auth: {
        jwt: {
          secret: process.env.JWT_SECRET,
          expiresIn: '1h',
          algorithm: 'HS256',
        },
        session: {
          enabled: false,
          secret: process.env.SESSION_SECRET,
          name: 'session',
          resave: false,
          rolling: true,
          saveUninitialized: false,
          cookie: {
            maxAge: 86400,
            secure: true,
            httpOnly: true,
            sameSite: 'strict',
          },
        },
      },
    },
    cluster: {
      enabled: false,
      workers: 'auto',
      sticky: true,
    },
    gracefulShutdown: {
      enabled: true,
      timeout: 30000,
      signals: ['SIGTERM', 'SIGINT'],
      forceTimeout: 10000,
    },
    middleware: {
      order: [],
      global: [],
    },
    hooks: {},
  },
}

let _config: RouterConfig | null = null
let _configPromise: Promise<RouterConfig> | null = null

function cloneDefaultConfig(): RouterConfig {
  return structuredClone(defaultConfig)
}

/**
 * Synchronous access to the currently active configuration.
 * Reflects `setConfig()` and resolved `getConfig()` calls with zero cold-import cloning.
 */
export function getCurrentConfig(): RouterConfig {
  return _config ?? defaultConfig
}

export async function getConfig(): Promise<RouterConfig> {
  if (_config) {
    return _config
  }
  if (!_configPromise) {
    _configPromise = (async () => {
      try {
        const { loadConfig } = await import('bunfig')
        _config = await loadConfig({
          name: 'router',
          defaultConfig: cloneDefaultConfig(),
        })
      }
      catch (error: any) {
        if (error?.code === 'ERR_MODULE_NOT_FOUND' || String(error?.message).includes('bunfig')) {
          _config = cloneDefaultConfig()
        }
        else {
          _configPromise = null
          throw error
        }
      }
      return _config
    })()
  }
  return _configPromise
}

/**
 * Reset cached configuration (useful for tests and reloads)
 */
export function resetConfig(): void {
  _config = null
  _configPromise = null
}

/**
 * Override cached configuration explicitly
 */
export function setConfig(nextConfig: RouterConfig): void {
  _config = nextConfig
  _configPromise = Promise.resolve(nextConfig)
}

/**
 * Validate router configuration and return a list of issues
 */
export function validateConfig(cfg: RouterConfig): string[] {
  const errors: string[] = []
  const port = cfg.server?.port
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    errors.push(`Invalid server.port: ${port}`)
  }
  const rl = cfg.server?.rateLimit
  if (rl?.enabled) {
    if (rl.max !== undefined && rl.max < 0)
      errors.push(`Invalid server.rateLimit.max: ${rl.max}`)
    if (rl.timeWindow !== undefined && rl.timeWindow <= 0)
      errors.push(`Invalid server.rateLimit.timeWindow: ${rl.timeWindow}`)
  }
  const isProd = process.env.NODE_ENV === 'production'
  const sec = cfg.server?.security
  if (isProd && sec) {
    if (sec.csrf?.enabled && (!sec.csrf.secret || sec.csrf.secret.length < 32)) {
      errors.push('server.security.csrf.secret must be at least 32 characters in production')
    }
    if (sec.auth?.session?.enabled && (!sec.auth.session.secret || sec.auth.session.secret.length < 32)) {
      errors.push('server.security.auth.session.secret must be at least 32 characters in production')
    }
  }
  return errors
}

// Live view over the active configuration: avoids cold-import `structuredClone`
// and automatically reflects `setConfig()` / `getConfig()` / `resetConfig()` across
// all middleware and consumers.
export const config: RouterConfig = new Proxy(defaultConfig, {
  get(_target, prop, receiver) {
    const active = _config ?? defaultConfig
    return Reflect.get(active, prop, receiver)
  },
  set(_target, prop, value) {
    if (!_config) {
      _config = cloneDefaultConfig()
    }
    return Reflect.set(_config, prop, value)
  },
  has(_target, prop) {
    return Reflect.has(_config ?? defaultConfig, prop)
  },
  ownKeys() {
    return Reflect.ownKeys(_config ?? defaultConfig)
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(_config ?? defaultConfig, prop)
  },
})
