/**
 * High-performance LRU (Least Recently Used) cache implementation
 * Optimized for Bun runtime with configurable size limits and TTL support
 */

export interface LRUCacheOptions {
  maxSize: number
  ttl?: number // Time to live in milliseconds
  onEvict?: (key: string, value: any) => void
  allowStale?: boolean // Allow returning stale items
  updateAgeOnGet?: boolean // Update age when item is accessed
}

export interface CacheEntry<T = any> {
  value: T
  timestamp: number
  accessCount: number
  lastAccessed: number
  ttl?: number
}

export interface CacheStats {
  size: number
  maxSize: number
  hits: number
  misses: number
  evictions: number
  hitRate: number
  memoryUsage: number
}

/**
 * Node in the doubly linked list for LRU tracking
 */
class LRUNode<T = any> {
  constructor(
    public key: string,
    public entry: CacheEntry<T>,
    public estimatedBytes: number = 0,
    public prev: LRUNode<T> | null = null,
    public next: LRUNode<T> | null = null,
  ) {}
}

/**
 * High-performance LRU cache with TTL support and O(1) statistics
 */
export class LRUCache<T = any> {
  private cache = new Map<string, LRUNode<T>>()
  private head: LRUNode<T> | null = null
  private tail: LRUNode<T> | null = null
  private estimatedMemoryUsage = 0
  private stats = {
    hits: 0,
    misses: 0,
    evictions: 0,
  }

  constructor(private options: LRUCacheOptions) {
    if (options.maxSize <= 0) {
      throw new Error('maxSize must be greater than 0')
    }
  }

  /**
   * Get value from cache
   */
  get(key: string): T | undefined {
    const node = this.cache.get(key)

    if (!node) {
      this.stats.misses++
      return undefined
    }

    const now = Date.now()
    const entry = node.entry

    // Check TTL expiration
    if (this.isExpired(entry, now)) {
      if (!this.options.allowStale) {
        this.delete(key)
        this.stats.misses++
        return undefined
      }
    }

    // Update access statistics
    entry.lastAccessed = now
    entry.accessCount++
    this.stats.hits++

    // Refresh TTL timestamp when sliding expiration (`updateAgeOnGet`) is enabled
    if (this.options.updateAgeOnGet === true) {
      entry.timestamp = now
    }

    // Always move accessed entry to front (most recently used)
    this.moveToFront(node)

    return entry.value
  }

  /**
   * Set value in cache
   */
  set(key: string, value: T, ttl?: number): void {
    const now = Date.now()
    const existingNode = this.cache.get(key)
    const entryBytes = this.estimateEntryBytes(key, value)

    if (existingNode) {
      // Update existing entry and adjust incremental byte counter
      this.estimatedMemoryUsage = Math.max(0, this.estimatedMemoryUsage - existingNode.estimatedBytes + entryBytes)
      existingNode.estimatedBytes = entryBytes
      existingNode.entry.value = value
      existingNode.entry.timestamp = now
      existingNode.entry.lastAccessed = now
      existingNode.entry.ttl = ttl ?? this.options.ttl
      this.moveToFront(existingNode)
      return
    }

    // Create new entry
    const entry: CacheEntry<T> = {
      value,
      timestamp: now,
      accessCount: 0,
      lastAccessed: now,
      ttl: ttl ?? this.options.ttl,
    }

    const newNode = new LRUNode(key, entry, entryBytes)

    // Add to cache
    this.cache.set(key, newNode)
    this.estimatedMemoryUsage += entryBytes
    this.addToFront(newNode)

    // Check size limit and evict if necessary
    if (this.cache.size > this.options.maxSize) {
      this.evictLRU()
    }
  }

  /**
   * Delete key from cache
   */
  delete(key: string): boolean {
    const node = this.cache.get(key)
    if (!node)
      return false

    this.cache.delete(key)
    this.estimatedMemoryUsage = Math.max(0, this.estimatedMemoryUsage - node.estimatedBytes)
    this.removeNode(node)

    if (this.options.onEvict) {
      this.options.onEvict(key, node.entry.value)
    }

    return true
  }

  /**
   * Check if key exists in cache (without updating access time)
   */
  has(key: string): boolean {
    const node = this.cache.get(key)
    if (!node)
      return false

    const now = Date.now()
    if (this.isExpired(node.entry, now)) {
      if (!this.options.allowStale) {
        this.delete(key)
        return false
      }
    }

    return true
  }

  /**
   * Peek value without updating LRU recency or hit/miss stats
   */
  peek(key: string): T | undefined {
    const node = this.cache.get(key)
    if (!node)
      return undefined
    if (this.isExpired(node.entry, Date.now()) && !this.options.allowStale)
      return undefined
    return node.entry.value
  }

  /**
   * Clear all entries from cache
   */
  clear(): void {
    const count = this.cache.size
    if (this.options.onEvict) {
      for (const [key, node] of this.cache) {
        this.options.onEvict(key, node.entry.value)
      }
    }

    this.cache.clear()
    this.head = null
    this.tail = null
    this.estimatedMemoryUsage = 0
    this.stats.evictions += count
  }

  /**
   * Get all keys in cache (ordered by recency)
   */
  keys(): string[] {
    const keys: string[] = []
    let current = this.head

    while (current) {
      keys.push(current.key)
      current = current.next
    }

    return keys
  }

  /**
   * Get all values in cache (ordered by recency)
   */
  values(): T[] {
    const values: T[] = []
    let current = this.head

    while (current) {
      values.push(current.entry.value)
      current = current.next
    }

    return values
  }

  /**
   * Get cache statistics (O(1) using incremental byte tracking)
   */
  getStats(): CacheStats {
    const totalRequests = this.stats.hits + this.stats.misses

    return {
      size: this.cache.size,
      maxSize: this.options.maxSize,
      hits: this.stats.hits,
      misses: this.stats.misses,
      evictions: this.stats.evictions,
      hitRate: totalRequests > 0 ? this.stats.hits / totalRequests : 0,
      memoryUsage: this.estimatedMemoryUsage,
    }
  }

  /**
   * Reset statistics
   */
  resetStats(): void {
    this.stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
    }
  }

  /**
   * Prune expired entries
   */
  prune(): number {
    const now = Date.now()
    const keysToDelete: string[] = []

    for (const [key, node] of this.cache) {
      if (this.isExpired(node.entry, now)) {
        keysToDelete.push(key)
      }
    }

    for (const key of keysToDelete) {
      this.delete(key)
    }

    return keysToDelete.length
  }

  /**
   * Get entries sorted by access frequency
   */
  getFrequentlyUsed(limit: number = 10): Array<{ key: string, value: T, accessCount: number }> {
    const entries: Array<{ key: string, value: T, accessCount: number }> = []

    for (const [key, node] of this.cache) {
      entries.push({
        key,
        value: node.entry.value,
        accessCount: node.entry.accessCount,
      })
    }

    return entries
      .sort((a, b) => b.accessCount - a.accessCount)
      .slice(0, limit)
  }

  /**
   * Resize cache (may trigger evictions)
   */
  resize(newMaxSize: number): void {
    if (newMaxSize <= 0) {
      throw new Error('maxSize must be greater than 0')
    }

    this.options.maxSize = newMaxSize

    // Evict excess entries if new size is smaller
    while (this.cache.size > newMaxSize) {
      this.evictLRU()
    }
  }

  /**
   * Check if entry is expired
   */
  private isExpired(entry: CacheEntry<T>, now: number): boolean {
    if (entry.ttl === undefined)
      return false
    if (entry.ttl <= 0)
      return true
    return now - entry.timestamp > entry.ttl
  }

  /**
   * Move node to front of list (most recently used)
   */
  private moveToFront(node: LRUNode<T>): void {
    if (node === this.head)
      return

    this.removeNode(node)
    this.addToFront(node)
  }

  /**
   * Add node to front of list
   */
  private addToFront(node: LRUNode<T>): void {
    node.prev = null
    node.next = this.head

    if (this.head) {
      this.head.prev = node
    }

    this.head = node

    if (!this.tail) {
      this.tail = node
    }
  }

  /**
   * Remove node from list and sever prev/next pointers to aid GC
   */
  private removeNode(node: LRUNode<T>): void {
    if (node.prev) {
      node.prev.next = node.next
    }
    else {
      this.head = node.next
    }

    if (node.next) {
      node.next.prev = node.prev
    }
    else {
      this.tail = node.prev
    }

    node.prev = null
    node.next = null
  }

  /**
   * Evict least recently used entry
   */
  private evictLRU(): void {
    if (!this.tail)
      return

    const evicted = this.tail
    const key = evicted.key
    const value = evicted.entry.value

    this.cache.delete(key)
    this.estimatedMemoryUsage = Math.max(0, this.estimatedMemoryUsage - evicted.estimatedBytes)
    this.removeNode(evicted)
    this.stats.evictions++

    if (this.options.onEvict) {
      this.options.onEvict(key, value)
    }
  }

  /**
   * Estimate bytes for a single cache entry (key + value + node/Map overhead)
   */
  private estimateEntryBytes(key: string, value: any): number {
    return key.length * 2 + this.estimateValueSize(value) + 112
  }

  /**
   * Estimate size of a value in bytes without calling `JSON.stringify`
   * (avoiding catastrophic byte-boxing on objects containing `Uint8Array` bodies).
   */
  private estimateValueSize(value: unknown, depth: number = 0, seen?: WeakSet<object>): number {
    if (value === null || value === undefined)
      return 0
    const kind = typeof value
    if (kind === 'string')
      return (value as string).length * 2
    if (kind === 'number')
      return 8
    if (kind === 'boolean')
      return 4
    if (kind === 'bigint')
      return 16
    if (kind === 'symbol' || kind === 'function')
      return 64
    if (value instanceof ArrayBuffer)
      return value.byteLength
    if (ArrayBuffer.isView(value))
      return value.byteLength
    if (value instanceof Date)
      return 16
    if (depth >= 4)
      return 64

    const obj = value as object
    const visited = seen ?? new WeakSet<object>()
    if (visited.has(obj))
      return 8
    visited.add(obj)

    if (Array.isArray(obj)) {
      let total = 32
      const limit = Math.min(obj.length, 64)
      for (let i = 0; i < limit; i++) {
        total += this.estimateValueSize(obj[i], depth + 1, visited)
      }
      if (obj.length > limit && limit > 0) {
        total += Math.round(((total - 32) / limit) * (obj.length - limit))
      }
      return total
    }

    if (obj instanceof Map) {
      let total = 48
      let count = 0
      for (const [k, v] of obj) {
        if (count++ >= 64)
          break
        total += this.estimateValueSize(k, depth + 1, visited) + this.estimateValueSize(v, depth + 1, visited)
      }
      return total
    }

    if (obj instanceof Set) {
      let total = 48
      let count = 0
      for (const v of obj) {
        if (count++ >= 64)
          break
        total += this.estimateValueSize(v, depth + 1, visited)
      }
      return total
    }

    const keys = Object.keys(obj)
    let total = 32
    const limit = Math.min(keys.length, 64)
    const record = obj as Record<string, unknown>
    for (let i = 0; i < limit; i++) {
      const k = keys[i]!
      total += k.length * 2 + this.estimateValueSize(record[k], depth + 1, visited)
    }
    return total
  }
}

/**
 * Factory function to create LRU cache with common configurations
 */
export const createLRUCache = {
  /**
   * Create a small cache for frequently accessed items
   */
  small: <T = any>(ttl?: number): LRUCache<T> =>
    new LRUCache<T>({ maxSize: 100, ttl, updateAgeOnGet: true }),

  /**
   * Create a medium cache for general purpose use
   */
  medium: <T = any>(ttl?: number): LRUCache<T> =>
    new LRUCache<T>({ maxSize: 1000, ttl, updateAgeOnGet: true }),

  /**
   * Create a large cache for heavy caching scenarios
   */
  large: <T = any>(ttl?: number): LRUCache<T> =>
    new LRUCache<T>({ maxSize: 10000, ttl, updateAgeOnGet: true }),

  /**
   * Create a custom configured cache
   */
  custom: <T = any>(options: LRUCacheOptions): LRUCache<T> =>
    new LRUCache<T>(options),
}
