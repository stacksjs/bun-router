/**
 * Caching utilities — public entry point (`@stacksjs/bun-router/cache`).
 */

export {
  createLRUCache,
  LRUCache,
  type CacheEntry as LRUCacheEntry,
  type CacheStats as LRUCacheStats,
  type LRUCacheOptions,
} from './lru-cache'

export {
  createMemoizer,
  MemoizationPatterns,
  Memoize,
  MiddlewareMemoizer,
  type MemoizationOptions,
  type MemoizationStats,
  type MemoizedResult,
} from './middleware-memoization'

export {
  createRouteCacheWarmer,
  RouteCacheWarmer,
  type AnalyticsRoute,
  type GeographicPattern,
  type IntelligentWarmupPatterns,
  type PrecomputeRoute,
  type RecentRoute,
  type TimeBasedPattern,
  type TimeRange,
  type UserSegment,
  type WarmupConfig,
  type WarmupRoute,
  type WarmupStats,
} from './route-cache-warmer'

export {
  createSQLiteCacheMiddleware,
  SQLiteCache,
  SQLiteCacheFactory,
  SQLiteCacheHelpers,
  type CacheEntry as SQLiteCacheEntry,
  type CacheStats as SQLiteCacheStats,
  type SQLiteCacheConfig,
} from './sqlite-cache'

export {
  createStreamingCache,
  StreamingCache,
  type CachedResponse,
  type StreamingCacheOptions,
  type StreamingCacheStats,
} from './streaming-cache'
