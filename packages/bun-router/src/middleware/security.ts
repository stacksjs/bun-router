import type { ClientAddressOptions } from '../request/client-address'
import type { EnhancedRequest, NextFunction } from '../types'
import { getCurrentConfig } from '../config'
import { addressInRanges, clientAddress, PRIVATE_NETWORK_RANGES } from '../request/client-address'

export interface SecurityOptions {
  // Input validation and sanitization
  inputValidation?: {
    enabled?: boolean
    maxBodySize?: number
    maxUrlLength?: number
    maxHeaderSize?: number
    allowedContentTypes?: string[]
    sanitizeInput?: boolean
    validateEncoding?: boolean
  }

  // Request filtering
  requestFiltering?: {
    enabled?: boolean
    blockSuspiciousPatterns?: boolean
    maxRequestsPerMinute?: number
    blockUserAgents?: string[]
    allowedMethods?: string[]
    requireUserAgent?: boolean
  }

  // IP filtering and geoblocking
  ipFiltering?: {
    enabled?: boolean
    /** Addresses or CIDR ranges allowed through; anything else is refused. */
    whitelist?: string[]
    /** Addresses or CIDR ranges refused. */
    blacklist?: string[]
    blockPrivateIPs?: boolean
    blockCloudProviders?: boolean
    geoBlocking?: {
      enabled?: boolean
      allowedCountries?: string[]
      blockedCountries?: string[]
    }
  }

  // Attack prevention
  attackPrevention?: {
    enabled?: boolean
    sqlInjection?: boolean
    xss?: boolean
    pathTraversal?: boolean
    commandInjection?: boolean
    ldapInjection?: boolean
    xxe?: boolean
    customPatterns?: Array<{
      name: string
      pattern: RegExp
      action: 'block' | 'log' | 'sanitize'
    }>
  }

  /**
   * Which proxies' forwarding headers name the client - see `clientAddress()`.
   * Loopback and private networks by default, plus `CF-Connecting-IP` when the
   * delivering hop is Cloudflare.
   */
  clientAddress?: ClientAddressOptions

  // Response security
  responseSecurity?: {
    enabled?: boolean
    removeServerHeaders?: boolean
    addSecurityHeaders?: boolean
    sanitizeErrors?: boolean
    preventInfoDisclosure?: boolean
  }
}

/** `address` is listed outright, or falls inside a listed CIDR range. */
function matchesAddress(address: string, list: readonly string[]): boolean {
  return list.includes(address) || addressInRanges(address, list)
}

export default class Security {
  private options: SecurityOptions
  private suspiciousPatterns: RegExp[] = []
  private sqlInjectionPatterns: RegExp[] = []
  private xssPatterns: RegExp[] = []
  private pathTraversalPatterns: RegExp[] = []
  private commandInjectionPatterns: RegExp[] = []

  constructor(options: SecurityOptions = {}) {
    const _securityConfig = getCurrentConfig().server?.security || {}

    this.options = {
      inputValidation: {
        enabled: true,
        maxBodySize: 10 * 1024 * 1024, // 10MB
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
        sanitizeInput: true,
        validateEncoding: true,
        ...options.inputValidation,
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
        ...options.requestFiltering,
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
        ...options.ipFiltering,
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
        ...options.attackPrevention,
      },
      responseSecurity: {
        enabled: true,
        removeServerHeaders: true,
        addSecurityHeaders: true,
        sanitizeErrors: true,
        preventInfoDisclosure: true,
        ...options.responseSecurity,
      },
      clientAddress: options.clientAddress,
    }

    this.initializePatterns()
  }

  private initializePatterns(): void {
    // Suspicious request patterns (stateless: NO /g flag with .test())
    this.suspiciousPatterns = [
      /\.\.\//, // Path traversal
      /\.\.\\/, // Windows path traversal
      /%2e%2e%2f/i, // URL encoded path traversal
      /%2e%2e%5c/i, // URL encoded Windows path traversal
      /\/etc\/passwd/i,
      /\/proc\/self\/environ/i,
      /cmd\.exe/i,
      /powershell/i,
      /<script/i,
      /javascript:/i,
      /vbscript:/i,
      /onload=/i,
      /onerror=/i,
    ]

    // SQL injection patterns (stateless, linear-time bounded patterns to avoid ReDoS)
    this.sqlInjectionPatterns = [
      /\bunion\b[^]{0,120}\bselect\b/i,
      /\b(select|insert|update|delete|drop|create|alter|exec|execute)\b[^]{0,120}\b(from|into|set|where|table|database|schema)\b/i,
      // eslint-disable-next-line quotes -- regex pattern needs both quote types
      /\b(or|and)\b\s+(?:['"]?\w+['"]?\s*=\s*['"]?\w+['"]?|\d+\s*=\s*\d+)/i,
      /\b(sleep|benchmark|waitfor)\s*\(/i,
      /\b(information_schema|sys\.databases|sysobjects)\b/i,
      /['"]\s*(?:or|and)\s+[^\s=<>]{1,40}\s*[=<>]/i,
      /\b(concat|group_concat|load_file|into\s+outfile)\b/i,
    ]

    // XSS patterns (stateless, no catastrophic backtracking)
    this.xssPatterns = [
      /<script\b[^>]{0,200}>/i,
      /<iframe\b[^>]{0,200}>/i,
      /<object\b[^>]{0,200}>/i,
      /<embed\b[^>]{0,200}>/i,
      /<link\b[^>]{0,200}>/i,
      /<meta\b[^>]{0,200}>/i,
      /javascript:/i,
      /vbscript:/i,
      /\bon[a-z]{2,20}\s*=/i,
      /expression\s*\(/i,
      /url\s*\(\s*javascript:/i,
    ]

    // Path traversal patterns (stateless)
    this.pathTraversalPatterns = [
      /\.\.\//,
      /\.\.\\/,
      /%2e%2e%2f/i,
      /%2e%2e%5c/i,
      /\.\.%2f/i,
      /\.\.%5c/i,
      /%252e%252e%252f/i,
      /\.\/%2e%2e%2f/i,
    ]

    // Command injection patterns (stateless; avoids blocking legitimate HTTP header punctuation)
    this.commandInjectionPatterns = [
      /[|`]/,
      /\$\([^)]{0,200}\)/,
      /\b(cat|ls|pwd|id|whoami|uname|ps|netstat|ifconfig|ping|nslookup|dig|curl|wget)\s/i,
      /\b(cmd|powershell|bash|sh|zsh|fish)\s/i,
      /\b(exec|system|shell_exec|passthru|eval)\s*\(/i,
      /\$\{[^}]{1,200}\}/, // Template injection
      /#\{[^}]{1,200}\}/, // Ruby template injection
    ]
  }

  /**
   * The client's address as trusted proxies report it. This used to take the
   * first `X-Forwarded-For` entry, which the client writes - so the whitelist
   * let in anyone who named a whitelisted address, and the blacklist let out
   * anyone who named a different one.
   */
  private getClientIP(req: EnhancedRequest): string {
    return clientAddress(req, this.options.clientAddress) ?? 'unknown'
  }

  private isPrivateIP(ip: string): boolean {
    return addressInRanges(ip, PRIVATE_NETWORK_RANGES)
  }

  private validateInput(input: string): { isValid: boolean, threats: string[] } {
    const threats: string[] = []

    if (!this.options.attackPrevention?.enabled) {
      return { isValid: true, threats }
    }

    // Check for SQL injection
    if (this.options.attackPrevention.sqlInjection) {
      for (const pattern of this.sqlInjectionPatterns) {
        if (pattern.test(input)) {
          threats.push('SQL Injection')
          break
        }
      }
    }

    // Check for XSS
    if (this.options.attackPrevention.xss) {
      for (const pattern of this.xssPatterns) {
        if (pattern.test(input)) {
          threats.push('XSS')
          break
        }
      }
    }

    // Check for path traversal
    if (this.options.attackPrevention.pathTraversal) {
      for (const pattern of this.pathTraversalPatterns) {
        if (pattern.test(input)) {
          threats.push('Path Traversal')
          break
        }
      }
    }

    // Check for command injection
    if (this.options.attackPrevention.commandInjection) {
      for (const pattern of this.commandInjectionPatterns) {
        if (pattern.test(input)) {
          threats.push('Command Injection')
          break
        }
      }
    }

    // Check custom patterns — honor configured action ('block' | 'log' | 'sanitize')
    if (this.options.attackPrevention.customPatterns) {
      for (const customPattern of this.options.attackPrevention.customPatterns) {
        if (customPattern.pattern.test(input)) {
          if (customPattern.action === 'log') {
            console.warn(`[Security] Custom pattern "${customPattern.name}" matched`)
          }
          else if (customPattern.action === 'sanitize') {
            // Non-blocking sanitize action: record only for logging if needed; caller strips/sanitizes
            this.sanitizeInput(input)
          }
          else {
            threats.push(customPattern.name)
          }
        }
      }
    }

    return { isValid: threats.length === 0, threats }
  }

  private sanitizeInput(input: string): string {
    if (!this.options.inputValidation?.sanitizeInput) {
      return input
    }

    return input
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
      .replace(/javascript:/gi, 'blocked:')
      .replace(/vbscript:/gi, 'blocked:')
      .replace(/on\w+=/gi, 'blocked=')
  }

  async handle(req: EnhancedRequest, next: NextFunction): Promise<Response> {
    const clientIP = this.getClientIP(req)
    const userAgent = req.headers.get('user-agent') || ''
    const url = new URL(req.url)

    // IP filtering
    if (this.options.ipFiltering?.enabled) {
      const ipConfig = this.options.ipFiltering

      // Check whitelist
      if (ipConfig.whitelist?.length && !matchesAddress(clientIP, ipConfig.whitelist)) {
        return new Response('Access Denied', { status: 403 })
      }

      // Check blacklist
      if (ipConfig.blacklist && matchesAddress(clientIP, ipConfig.blacklist)) {
        return new Response('Access Denied', { status: 403 })
      }

      // Block private IPs if configured
      if (ipConfig.blockPrivateIPs && this.isPrivateIP(clientIP)) {
        return new Response('Access Denied', { status: 403 })
      }
    }

    // Request filtering
    if (this.options.requestFiltering?.enabled) {
      const filterConfig = this.options.requestFiltering

      // Check allowed methods (RFC 9110 §15.5.6 requires Allow header on 405)
      if (filterConfig.allowedMethods && !filterConfig.allowedMethods.includes(req.method)) {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: filterConfig.allowedMethods.join(', ') },
        })
      }

      // Check user agent requirement
      if (filterConfig.requireUserAgent && !userAgent) {
        return new Response('Bad Request', { status: 400 })
      }

      // Check blocked user agents
      if (filterConfig.blockUserAgents) {
        const isBlocked = filterConfig.blockUserAgents.some(blocked =>
          userAgent.toLowerCase().includes(blocked.toLowerCase()),
        )
        if (isBlocked) {
          return new Response('Access Denied', { status: 403 })
        }
      }

      // Check suspicious patterns in URL
      if (filterConfig.blockSuspiciousPatterns) {
        const fullUrl = url.pathname + url.search
        for (const pattern of this.suspiciousPatterns) {
          if (pattern.test(fullUrl)) {
            return new Response('Suspicious Request Blocked', { status: 400 })
          }
        }
      }
    }

    // Input validation
    if (this.options.inputValidation?.enabled) {
      const inputConfig = this.options.inputValidation

      // Check URL length
      if (inputConfig.maxUrlLength && req.url.length > inputConfig.maxUrlLength) {
        return new Response('URL Too Long', { status: 414 })
      }

      // Check content type (compare base media type before `;` parameters to stop prefix spoofing)
      const contentType = req.headers.get('content-type')
      if (contentType && inputConfig.allowedContentTypes) {
        const semiIdx = contentType.indexOf(';')
        const mediaType = (semiIdx === -1 ? contentType : contentType.slice(0, semiIdx)).trim().toLowerCase()
        const isAllowed = inputConfig.allowedContentTypes.some(allowed =>
          mediaType === allowed.trim().toLowerCase(),
        )
        if (!isAllowed) {
          return new Response('Unsupported Media Type', { status: 415 })
        }
      }

      // Validate query parameters (both keys and values)
      for (const [key, value] of url.searchParams.entries()) {
        const keyValidation = this.validateInput(key)
        if (!keyValidation.isValid) {
          console.warn(`Security threat detected in query param name ${key}:`, keyValidation.threats)
          return new Response(`Security threat detected: ${keyValidation.threats.join(', ')}`, { status: 400 })
        }
        const validation = this.validateInput(value)
        if (!validation.isValid) {
          console.warn(`Security threat detected in query param ${key}:`, validation.threats)
          return new Response(`Security threat detected: ${validation.threats.join(', ')}`, { status: 400 })
        }
      }

      // Validate headers
      for (const [key, value] of req.headers.entries()) {
        if (inputConfig.maxHeaderSize && value.length > inputConfig.maxHeaderSize) {
          return new Response('Header Too Large', { status: 431 })
        }

        const validation = this.validateInput(value)
        if (!validation.isValid) {
          console.warn(`Security threat detected in header ${key}:`, validation.threats)
          return new Response(`Security threat detected: ${validation.threats.join(', ')}`, { status: 400 })
        }
      }
    }

    // Process request body if present
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      try {
        const contentLength = req.headers.get('content-length')
        if (contentLength && this.options.inputValidation?.maxBodySize) {
          const size = Number.parseInt(contentLength, 10)
          if (size > this.options.inputValidation.maxBodySize) {
            return new Response('Payload Too Large', { status: 413 })
          }
        }
      }
      catch (error) {
        console.error('Error checking content length:', error)
      }
    }

    const response = await next()
    if (!response) {
      return new Response('Not Found', { status: 404 })
    }

    // Response security
    if (this.options.responseSecurity?.enabled) {
      const headers = new Headers(response.headers)
      const responseConfig = this.options.responseSecurity

      // Remove server headers
      if (responseConfig.removeServerHeaders) {
        headers.delete('Server')
        headers.delete('X-Powered-By')
        headers.delete('X-AspNet-Version')
        headers.delete('X-AspNetMvc-Version')
      }

      // Add security headers
      if (responseConfig.addSecurityHeaders) {
        headers.set('X-Content-Type-Options', 'nosniff')
        headers.set('X-Frame-Options', 'DENY')
        headers.set('X-XSS-Protection', '0')
        headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
      }

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    }

    return response
  }
}

// Factory function for easy use
export function security(options: SecurityOptions = {}): (req: EnhancedRequest, next: NextFunction) => Promise<Response> {
  const instance = new Security(options)
  return async (req: EnhancedRequest, next: NextFunction) => instance.handle(req, next)
}
