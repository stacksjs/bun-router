import type { Model, QueryBuilderModelResolver } from './model-binding'
import { ModelNotFoundError } from './model-binding'

const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

export function assertSafeSqlIdentifier(identifier: string, label = 'identifier'): string {
  if (!SAFE_SQL_IDENTIFIER.test(identifier)) {
    throw new Error(`Invalid SQL ${label}: "${identifier}"`)
  }
  return identifier
}

export function buildSelectFromQuery(queryBuilder: any, tableName: string): any {
  assertSafeSqlIdentifier(tableName, 'table name')
  if (typeof queryBuilder.selectFrom === 'function') {
    return queryBuilder.selectFrom(tableName)
  }
  if (typeof queryBuilder.select === 'function') {
    return queryBuilder.select().from(tableName)
  }
  throw new Error(`Unsupported query builder for table: ${tableName}`)
}

/**
 * Factory function to create model resolvers with bun-query-builder integration
 */
export function createModelResolver<TModel extends Model = Model>(
  tableName: string,
  options: {
    keyName?: string
    allowedSearchKeys?: string[]
    transform?: (row: any) => TModel
    applyConstraints?: (query: any, context: Record<string, Model>) => any | Promise<any>
  } = {},
): QueryBuilderModelResolver<TModel> & { transform?: (row: any) => TModel, allowedSearchKeys?: string[] } {
  const { keyName = 'id', allowedSearchKeys, transform, applyConstraints } = options
  assertSafeSqlIdentifier(tableName, 'table name')
  assertSafeSqlIdentifier(keyName, 'key name')
  if (allowedSearchKeys) {
    for (const k of allowedSearchKeys) {
      assertSafeSqlIdentifier(k, 'search key')
    }
  }

  return {
    table: tableName,
    queryBuilder: undefined, // Will be injected by the router / QueryBuilderIntegration
    transform,
    allowedSearchKeys,

    async find(
      id: string | number,
      searchKey = keyName,
      context?: Record<string, Model>,
    ): Promise<TModel | null> {
      if (!this.queryBuilder) {
        throw new Error(`Query builder not initialized for table: ${tableName}`)
      }

      assertSafeSqlIdentifier(searchKey, 'search key')
      if (allowedSearchKeys && searchKey !== keyName && !allowedSearchKeys.includes(searchKey)) {
        throw new Error(`Search key "${searchKey}" is not allowed for table "${tableName}"`)
      }

      let query = buildSelectFromQuery(this.queryBuilder, this.table).where(searchKey, '=', id)

      // Always enforce applyConstraints directly inside find() (failing closed if context missing)
      if (applyConstraints) {
        query = await applyConstraints(query, context ?? {})
      }

      const result = await query.first()
      if (!result)
        return null

      return transform ? transform(result) : result as TModel
    },

    async findOrFail(
      id: string | number,
      searchKey = keyName,
      context?: Record<string, Model>,
    ): Promise<TModel> {
      const model = await (this.find as (
        _id: string | number,
        _searchKey?: string,
        _context?: Record<string, Model>,
      ) => Promise<TModel | null>)(id, searchKey, context)
      if (!model) {
        throw new ModelNotFoundError(tableName, String(id), searchKey)
      }
      return model
    },

    getRouteKeyName(): string {
      return keyName
    },

    applyConstraints,
  }
}

/**
 * Create a scoped model resolver that applies constraints based on parent models
 */
export function createScopedModelResolver<TModel extends Model = Model>(
  tableName: string,
  constraintFn: (query: any, context: Record<string, Model>) => any | Promise<any>,
  options: {
    keyName?: string
    allowedSearchKeys?: string[]
    transform?: (row: any) => TModel
  } = {},
): QueryBuilderModelResolver<TModel> & { transform?: (row: any) => TModel, allowedSearchKeys?: string[] } {
  return createModelResolver<TModel>(tableName, {
    ...options,
    applyConstraints: constraintFn,
  })
}

/**
 * Common constraint functions for scoped bindings
 */
export const constraints = {
  /**
   * Ensure a model belongs to a specific parent model (fails closed if parent missing)
   */
  belongsTo: (parentKey: string, foreignKey: string): ((_query: any, _context: Record<string, Model>) => any) => {
    assertSafeSqlIdentifier(foreignKey, 'foreign key')
    return (query: any, context: Record<string, Model>) => {
      const parent = context[parentKey]
      if (!parent || parent.id === undefined || parent.id === null) {
        throw new Error(`Scoped binding constraint requires parent model "${parentKey}" in context`)
      }
      return query.where(foreignKey, '=', parent.id)
    }
  },

  /**
   * Ensure a model belongs to the authenticated user (fails closed if user missing)
   */
  belongsToUser: (userKey = 'user', foreignKey = 'user_id'): ((_query: any, _context: Record<string, Model>) => any) => {
    assertSafeSqlIdentifier(foreignKey, 'foreign key')
    return (query: any, context: Record<string, Model>) => {
      const user = context[userKey]
      if (!user || user.id === undefined || user.id === null) {
        throw new Error(`Scoped binding constraint requires authenticated user "${userKey}" in context`)
      }
      return query.where(foreignKey, '=', user.id)
    }
  },

  /**
   * Apply multiple constraints (supports both sync and async constraint functions)
   */
  combine: (
    ...constraintFns: Array<(_query: any, _context: Record<string, Model>) => any | Promise<any>>
  ): ((_query: any, _context: Record<string, Model>) => Promise<any>) =>
    async (query: any, context: Record<string, Model>) => {
      let current = query
      for (const fn of constraintFns) {
        current = await fn(current, context)
      }
      return current
    },
}
