import { realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

/**
 * Static File Serving
 *
 * Efficient file serving using Bun.file() with advanced caching and optimization
 */

export interface StaticFileConfig {
  root: string
  maxAge?: number
  immutable?: boolean
  etag?: boolean
  lastModified?: boolean
  index?: string[]
  extensions?: string[]
  fallthrough?: boolean
  setHeaders?: (res: Response, path: string, stat: any) => void
  compression?: boolean
  compressionThreshold?: number
  cacheControl?: string
  dotfiles?: 'allow' | 'deny' | 'ignore'
  /**
   * Files larger than this (bytes) are streamed straight from disk via
   * `Bun.file()` instead of being buffered into the in-memory cache.
   * Streamed responses support HTTP Range requests (206). Default: 5 MiB.
   */
  maxCacheFileSize?: number
  /**
   * Maximum total bytes retained in the in-memory file cache. Default: 50 MiB.
   */
  maxCacheTotalSize?: number
}

export interface FileCache {
  content: ArrayBuffer
  etag: string
  lastModified: string
  mimeType: string
  size: number
  compressed?: ArrayBuffer
  compressedEtag?: string
}

export interface FileStats {
  hits: number
  misses: number
  bytesServed: number
  compressionRatio: number
  averageResponseTime: number
  lastAccessed: number
}

/**
 * High-performance static file server using Bun.file()
 */
export class StaticFileServer {
  private config: Required<StaticFileConfig>
  private resolvedRoot: string
  private realRootPromise: Promise<string> | null = null
  private cache = new Map<string, FileCache>()
  private cacheBytes = 0
  private stats = new Map<string, FileStats>()

  constructor(config: StaticFileConfig) {
    this.config = {
      maxAge: config.maxAge ?? 86400, // 1 day
      immutable: config.immutable ?? false,
      etag: config.etag ?? true,
      lastModified: config.lastModified ?? true,
      index: config.index ?? ['index.html', 'index.htm'],
      extensions: config.extensions ?? [],
      fallthrough: config.fallthrough ?? true,
      setHeaders: config.setHeaders ?? (() => {}),
      compression: config.compression ?? true,
      compressionThreshold: config.compressionThreshold ?? 1024,
      cacheControl: config.cacheControl ?? '',
      dotfiles: config.dotfiles ?? 'ignore',
      maxCacheFileSize: config.maxCacheFileSize ?? 5 * 1024 * 1024, // 5 MiB
      maxCacheTotalSize: config.maxCacheTotalSize ?? 50 * 1024 * 1024, // 50 MiB
      ...config,
    }
    this.resolvedRoot = resolve(this.config.root)
  }

  private async getRealRoot(): Promise<string> {
    if (!this.realRootPromise) {
      this.realRootPromise = realpath(this.resolvedRoot).catch(() => this.resolvedRoot)
    }
    return this.realRootPromise
  }

  private async isContainedInRoot(candidatePath: string): Promise<boolean> {
    try {
      const [realRoot, realCandidate] = await Promise.all([
        this.getRealRoot(),
        realpath(candidatePath),
      ])
      return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep)
    }
    catch {
      return false
    }
  }

  /**
   * Serve static file
   */
  async serve(request: Request): Promise<Response | null> {
    const url = new URL(request.url)

    // Malformed percent-encoding must not crash the server with a 500
    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    }
    catch {
      return new Response('Bad Request', { status: 400 })
    }

    // Security: prevent directory traversal (the check runs after
    // decoding, so encoded forms like %2e%2e are covered too)
    if (pathname.includes('..') || pathname.includes('\0') || pathname.includes('\\')) {
      return new Response('Forbidden', { status: 403 })
    }

    // Handle dotfiles across all path segments (never fall through to resolveFile!)
    const hasDotSegment = pathname.split('/').some(seg => seg.length > 0 && seg.startsWith('.'))
    if (this.config.dotfiles !== 'allow' && hasDotSegment) {
      if (this.config.dotfiles === 'deny') {
        return new Response('Forbidden', { status: 403 })
      }
      return this.config.fallthrough ? null : new Response('Not Found', { status: 404 })
    }

    // Try to serve file
    const filePath = await this.resolveFile(pathname)
    if (!filePath) {
      return this.config.fallthrough ? null : new Response('Not Found', { status: 404 })
    }

    return await this.serveFile(request, filePath, pathname)
  }

  /**
   * Serve specific file
   */
  async serveFile(request: Request, filePath: string, requestPath: string): Promise<Response> {
    const startTime = performance.now()

    try {
      // Check cache first
      const cached = this.cache.get(filePath)
      const file = Bun.file(filePath)

      // Check if file exists and get stats
      const exists = await file.exists()
      if (!exists) {
        return new Response('Not Found', { status: 404 })
      }

      const lastModified = new Date(file.lastModified).toUTCString()
      const size = file.size

      // Check if cached version is still valid
      if (cached && cached.lastModified === lastModified) {
        return this.serveCachedFile(request, cached, requestPath, startTime)
      }

      // Large files are streamed straight from disk (with Range support)
      // instead of buffered into the in-memory cache
      if (size > this.config.maxCacheFileSize) {
        return this.serveStreamedFile(request, filePath, requestPath, lastModified, startTime)
      }

      // Read and cache file
      const content = await file.arrayBuffer()
      const mimeType = file.type || this.getMimeType(filePath)
      const etag = this.generateEtag(content, lastModified)

      const fileCache: FileCache = {
        content,
        etag,
        lastModified,
        mimeType,
        size,
      }

      // Compress if enabled and file is large enough
      if (this.config.compression && size >= this.config.compressionThreshold) {
        const compressed = await this.compressContent(content)
        if (compressed && compressed.byteLength < content.byteLength) {
          fileCache.compressed = compressed
          fileCache.compressedEtag = this.generateEtag(compressed, lastModified)
        }
      }

      this.setCachedEntry(filePath, fileCache)
      return this.serveCachedFile(request, fileCache, requestPath, startTime)
    }
    catch (error) {
      console.error('Error serving file:', error)
      return new Response('Internal Server Error', { status: 500 })
    }
  }

  /**
   * Serve cached file with proper headers
   */
  private serveCachedFile(
    request: Request,
    cached: FileCache,
    requestPath: string,
    startTime: number,
  ): Response {
    const headers = new Headers()

    // Check if client supports compression
    const acceptEncoding = request.headers.get('accept-encoding') || ''
    const supportsGzip = acceptEncoding.includes('gzip')
    const useCompressed = supportsGzip && cached.compressed

    // Set content type & nosniff
    headers.set('Content-Type', cached.mimeType)
    headers.set('X-Content-Type-Options', 'nosniff')

    // Set ETag
    if (this.config.etag) {
      const etag = useCompressed ? cached.compressedEtag! : cached.etag
      headers.set('ETag', etag)

      // Check if client has cached version
      const ifNoneMatch = request.headers.get('if-none-match')
      if (ifNoneMatch === etag) {
        this.updateStats(requestPath, 0, startTime, true)
        return new Response(null, { status: 304, headers })
      }
    }

    // Set Last-Modified
    if (this.config.lastModified) {
      headers.set('Last-Modified', cached.lastModified)

      // Check if client has cached version
      const ifModifiedSince = request.headers.get('if-modified-since')
      if (ifModifiedSince === cached.lastModified) {
        this.updateStats(requestPath, 0, startTime, true)
        return new Response(null, { status: 304, headers })
      }
    }

    // Set cache control
    if (this.config.cacheControl) {
      headers.set('Cache-Control', this.config.cacheControl)
    }
    else {
      const cacheControl = this.config.immutable
        ? `public, max-age=${this.config.maxAge}, immutable`
        : `public, max-age=${this.config.maxAge}`
      headers.set('Cache-Control', cacheControl)
    }

    // Set compression headers — always emit Vary when a compressed variant exists
    const content = useCompressed ? cached.compressed! : cached.content
    if (cached.compressed) {
      headers.set('Vary', 'Accept-Encoding')
    }
    if (useCompressed) {
      headers.set('Content-Encoding', 'gzip')
    }

    headers.set('Content-Length', content.byteLength.toString())

    const isHead = request.method === 'HEAD'
    const response = new Response(isHead ? null : content, { headers })

    // Apply custom headers directly to the real response
    this.config.setHeaders(response, requestPath, { size: cached.size })

    // Update stats
    this.updateStats(requestPath, isHead ? 0 : content.byteLength, startTime, false)

    return response
  }

  private setCachedEntry(filePath: string, entry: FileCache): void {
    const entrySize = entry.content.byteLength + (entry.compressed?.byteLength ?? 0)
    const existing = this.cache.get(filePath)
    if (existing) {
      this.cacheBytes -= existing.content.byteLength + (existing.compressed?.byteLength ?? 0)
      this.cache.delete(filePath)
    }
    while (this.cacheBytes + entrySize > this.config.maxCacheTotalSize && this.cache.size > 0) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey === undefined)
        break
      const oldest = this.cache.get(oldestKey)!
      this.cacheBytes -= oldest.content.byteLength + (oldest.compressed?.byteLength ?? 0)
      this.cache.delete(oldestKey)
    }
    this.cache.set(filePath, entry)
    this.cacheBytes += entrySize
  }

  /**
   * Stream a file from disk without buffering it into memory.
   * Supports single-range HTTP Range requests (RFC 9110 §14).
   */
  private serveStreamedFile(
    request: Request,
    filePath: string,
    requestPath: string,
    lastModified: string,
    startTime: number,
  ): Response {
    const file = Bun.file(filePath)
    const size = file.size
    const mimeType = file.type || this.getMimeType(filePath)

    const headers = new Headers()
    headers.set('Content-Type', mimeType)
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('Accept-Ranges', 'bytes')

    if (this.config.lastModified) {
      headers.set('Last-Modified', lastModified)
      if (request.headers.get('if-modified-since') === lastModified) {
        this.updateStats(requestPath, 0, startTime, true)
        return new Response(null, { status: 304, headers })
      }
    }

    if (this.config.cacheControl) {
      headers.set('Cache-Control', this.config.cacheControl)
    }
    else {
      headers.set('Cache-Control', this.config.immutable
        ? `public, max-age=${this.config.maxAge}, immutable`
        : `public, max-age=${this.config.maxAge}`)
    }

    // Single-range requests: "bytes=start-end", "bytes=start-", "bytes=-suffix"
    const rangeHeader = request.headers.get('range')
    const rangeMatch = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/)
    if (rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== '')) {
      let start: number
      let end: number
      if (rangeMatch[1] === '') {
        // Suffix range: last N bytes
        const suffixLength = Number(rangeMatch[2])
        start = Math.max(0, size - suffixLength)
        end = size - 1
      }
      else {
        start = Number(rangeMatch[1])
        end = rangeMatch[2] === '' ? size - 1 : Math.min(Number(rangeMatch[2]), size - 1)
      }

      if (start > end || start >= size) {
        headers.set('Content-Range', `bytes */${size}`)
        return new Response(null, { status: 416, headers })
      }

      headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
      headers.set('Content-Length', String(end - start + 1))
      const isHead = request.method === 'HEAD'
      this.updateStats(requestPath, isHead ? 0 : end - start + 1, startTime, false)
      const response = new Response(isHead ? null : file.slice(start, end + 1), { status: 206, headers })
      this.config.setHeaders(response, requestPath, { size })
      return response
    }

    const isHead = request.method === 'HEAD'
    headers.set('Content-Length', String(size))
    this.updateStats(requestPath, isHead ? 0 : size, startTime, false)
    const response = new Response(isHead ? null : file, { headers })
    this.config.setHeaders(response, requestPath, { size })
    return response
  }

  /**
   * Resolve file path safely within root, handling index files, extensions, and symlinks
   */
  private async resolveFile(pathname: string): Promise<string | null> {
    const relativePath = pathname.replace(/^\/+/, '')
    const fullPath = resolve(this.resolvedRoot, relativePath)

    if (fullPath !== this.resolvedRoot && !fullPath.startsWith(this.resolvedRoot + sep)) {
      return null
    }

    // Try exact path first
    const file = Bun.file(fullPath)
    if (await file.exists()) {
      const stat = await file.stat()
      if (stat.isFile()) {
        return (await this.isContainedInRoot(fullPath)) ? fullPath : null
      }

      // If directory, try index files
      if (stat.isDirectory()) {
        for (const index of this.config.index) {
          const indexPath = resolve(fullPath, index)
          const indexFile = Bun.file(indexPath)
          if (await indexFile.exists()) {
            const indexStat = await indexFile.stat()
            if (indexStat.isFile() && await this.isContainedInRoot(indexPath)) {
              return indexPath
            }
          }
        }
      }
    }

    // Try with extensions
    for (const ext of this.config.extensions) {
      const extPath = fullPath + ext
      const extFile = Bun.file(extPath)
      if (await extFile.exists()) {
        const extStat = await extFile.stat()
        if (extStat.isFile() && await this.isContainedInRoot(extPath)) {
          return extPath
        }
      }
    }

    return null
  }

  /**
   * Generate ETag for content
   */
  private generateEtag(content: ArrayBuffer, lastModified: string): string {
    const hash = Bun.hash(new Uint8Array(content))
    return `"${hash.toString(16)}-${Date.parse(lastModified).toString(16)}"`
  }

  /**
   * Compress content using gzip
   */
  private async compressContent(content: ArrayBuffer): Promise<ArrayBuffer | null> {
    try {
      const compressed = Bun.gzipSync(new Uint8Array(content))
      return compressed.buffer
    }
    catch (error) {
      console.error('Compression failed:', error)
      return null
    }
  }

  /**
   * Get MIME type for file
   */
  private getMimeType(filePath: string): string {
    const ext = filePath.split('.').pop()?.toLowerCase()

    const mimeTypes: Record<string, string> = {
      html: 'text/html',
      htm: 'text/html',
      css: 'text/css',
      js: 'application/javascript',
      mjs: 'application/javascript',
      json: 'application/json',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      svg: 'image/svg+xml',
      ico: 'image/x-icon',
      woff: 'font/woff',
      woff2: 'font/woff2',
      ttf: 'font/ttf',
      eot: 'application/vnd.ms-fontobject',
      pdf: 'application/pdf',
      txt: 'text/plain',
      xml: 'application/xml',
      zip: 'application/zip',
      mp4: 'video/mp4',
      webm: 'video/webm',
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      ogg: 'audio/ogg',
    }

    return mimeTypes[ext || ''] || 'application/octet-stream'
  }

  /**
   * Update file serving statistics
   */
  private updateStats(path: string, bytes: number, startTime: number, cached: boolean): void {
    const responseTime = performance.now() - startTime

    let stats = this.stats.get(path)
    if (!stats) {
      if (this.stats.size >= 10_000) {
        const oldestKey = this.stats.keys().next().value
        if (oldestKey !== undefined)
          this.stats.delete(oldestKey)
      }
      stats = {
        hits: 0,
        misses: 0,
        bytesServed: 0,
        compressionRatio: 0,
        averageResponseTime: 0,
        lastAccessed: 0,
      }
      this.stats.set(path, stats)
    }

    if (cached) {
      stats.hits++
    }
    else {
      stats.misses++
    }

    stats.bytesServed += bytes
    stats.averageResponseTime = (stats.averageResponseTime * (stats.hits + stats.misses - 1) + responseTime) / (stats.hits + stats.misses)
    stats.lastAccessed = Date.now()
  }

  /**
   * Get serving statistics
   */
  getStats(): Record<string, FileStats> {
    return Object.fromEntries(this.stats.entries())
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.cache.clear()
    this.cacheBytes = 0
  }

  /**
   * Invalidate a single cached file (e.g. from a file watcher), leaving
   * the rest of the cache warm.
   */
  invalidateFile(filePath: string): void {
    const resolved = resolve(filePath)
    const existing = this.cache.get(resolved) ?? this.cache.get(filePath)
    if (existing) {
      this.cacheBytes -= existing.content.byteLength + (existing.compressed?.byteLength ?? 0)
    }
    this.cache.delete(resolved)
    this.cache.delete(filePath)
  }

  /**
   * Get cache size
   */
  getCacheSize(): number {
    let size = 0
    for (const cached of this.cache.values()) {
      size += cached.content.byteLength
      if (cached.compressed) {
        size += cached.compressed.byteLength
      }
    }
    return size
  }

  /**
   * Preload files into cache
   */
  async preloadFiles(paths: string[]): Promise<void> {
    const promises = paths.map(async (path) => {
      const filePath = await this.resolveFile(path)
      if (filePath) {
        const mockRequest = new Request(`http://localhost${path}`)
        await this.serveFile(mockRequest, filePath, path)
      }
    })

    await Promise.all(promises)
  }
}

/**
 * Static file middleware factory
 */
export function createStaticFileMiddleware(config: StaticFileConfig) {
  const server = new StaticFileServer(config)

  return async (request: Request, next: () => Promise<Response>): Promise<Response> => {
    // Only handle GET and HEAD requests
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return await next()
    }

    const response = await server.serve(request)

    if (response) {
      // Handle HEAD requests
      if (request.method === 'HEAD') {
        return new Response(null, {
          status: response.status,
          headers: response.headers,
        })
      }
      return response
    }

    return await next()
  }
}

/**
 * Static file serving helpers
 */
export const StaticFileHelpers = {
  /**
   * Create development server with hot reload
   */
  createDevelopmentServer: (config: StaticFileConfig): StaticFileServer => {
    return new StaticFileServer({
      ...config,
      maxAge: 0,
      etag: false,
      lastModified: true,
      compression: false,
    })
  },

  /**
   * Create production server with aggressive caching
   */
  createProductionServer: (config: StaticFileConfig): StaticFileServer => {
    return new StaticFileServer({
      ...config,
      maxAge: 31536000, // 1 year
      immutable: true,
      etag: true,
      lastModified: true,
      compression: true,
      compressionThreshold: 512,
    })
  },

  /**
   * Create SPA server with fallback to index.html
   */
  createSPAServer: (config: StaticFileConfig): StaticFileServer => {
    return new StaticFileServer({
      ...config,
      fallthrough: false,
      index: ['index.html'],
      setHeaders: (res, path) => {
        // Don't cache HTML files in SPA mode
        if (path.endsWith('.html')) {
          res.headers.set('Cache-Control', 'no-cache')
        }
      },
    })
  },

  /**
   * Create CDN-optimized server
   */
  createCDNServer: (config: StaticFileConfig): StaticFileServer => {
    return new StaticFileServer({
      ...config,
      maxAge: 86400 * 30, // 30 days
      immutable: false,
      etag: true,
      lastModified: true,
      compression: true,
      compressionThreshold: 256,
      cacheControl: 'public, max-age=2592000, s-maxage=31536000',
    })
  },
}

/**
 * File serving utilities
 */
export const FileServingUtils = {
  /**
   * Calculate optimal cache settings based on file type
   */
  getOptimalCacheSettings: (filePath: string): Partial<StaticFileConfig> => {
    const ext = filePath.split('.').pop()?.toLowerCase()

    // Long-term cacheable assets
    if (['css', 'js', 'woff', 'woff2', 'ttf', 'eot'].includes(ext || '')) {
      return {
        maxAge: 31536000, // 1 year
        immutable: true,
        compression: true,
      }
    }

    // Images
    if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'ico'].includes(ext || '')) {
      return {
        maxAge: 86400 * 7, // 1 week
        immutable: false,
        compression: ext === 'svg',
      }
    }

    // HTML files
    if (['html', 'htm'].includes(ext || '')) {
      return {
        maxAge: 3600, // 1 hour
        immutable: false,
        compression: true,
      }
    }

    // Default
    return {
      maxAge: 86400, // 1 day
      immutable: false,
      compression: true,
    }
  },

  /**
   * Generate security headers for static files
   */
  generateSecurityHeaders: (): Record<string, string> => {
    return {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'X-XSS-Protection': '0',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    }
  },

  /**
   * Create file watcher for cache invalidation
   */
  createFileWatcher: async (server: StaticFileServer, watchPath: string): Promise<{ close: () => void }> => {
    const fs = await import('node:fs')
    const path = await import('node:path')

    // Changes are debounced and invalidated per-file: a burst of writes
    // (build output, git checkout) used to flush the entire cache once
    // per event. Events without a filename still fall back to a full clear.
    const pendingFiles = new Set<string>()
    let fullClear = false
    let debounceTimer: ReturnType<typeof setTimeout> | null = null

    const flush = () => {
      debounceTimer = null
      if (fullClear) {
        server.clearCache()
      }
      else {
        for (const file of pendingFiles) {
          server.invalidateFile(file)
        }
      }
      pendingFiles.clear()
      fullClear = false
    }

    const watcher = fs.watch(watchPath, { recursive: true }, (eventType: string, filename: string | null) => {
      if (eventType !== 'change' && eventType !== 'rename') {
        return
      }
      if (filename) {
        pendingFiles.add(path.join(watchPath, filename))
      }
      else {
        fullClear = true
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer)
      }
      debounceTimer = setTimeout(flush, 100)
    })

    return {
      close: () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer)
        }
        watcher.close()
      },
    }
  },
}
