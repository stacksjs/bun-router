import type { Model, QueryBuilderModelResolver } from './model-binding'

/**
 * Factory function to create model resolvers with bun-query-builder integration
 */
export function createModelResolver<TModel extends Model = Model>(
  tableName: string,
  options: {
    keyName?: string
    applyConstraints?: (query: any, context: Record<string, Model>) => any
  } = {},
): QueryBuilderModelResolver<TModel> {
  const { keyName = 'id', applyConstraints } = options

  return {
    table: tableName,
    queryBuilder: undefined, // Will be injected by the router

    async find(id: string | number, searchKey = keyName): Promise<TModel | null> {
      if (!this.queryBuilder) {
        throw new Error(`Query builder not initialized for table: ${tableName}`)
      }

      const result = await this.queryBuilder
        .select()
        .from(this.table)
        .where(searchKey, '=', id)
        .first()

      return result || null
    },

    async findOrFail(id: string | number, searchKey = keyName): Promise<TModel> {
      const model = await this.find(id, searchKey)
      if (!model) {
        throw new Error(`${tableName} not found with ${searchKey}: ${id}`)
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
  constraintFn: (query: any, context: Record<string, Model>) => any,
  options: {
    keyName?: string
  } = {},
): QueryBuilderModelResolver<TModel> {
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
  belongsTo: (parentKey: string, foreignKey: string): ((_query: any, _context: Record<string, Model>) => any) =>
    (query: any, context: Record<string, Model>) => {
      const parent = context[parentKey]
      if (!parent || parent.id === undefined || parent.id === null) {
        throw new Error(`Scoped binding constraint requires parent model "${parentKey}" in context`)
      }
      return query.where(foreignKey, '=', parent.id)
    },

  /**
   * Ensure a model belongs to the authenticated user (fails closed if user missing)
   */
  belongsToUser: (userKey = 'user', foreignKey = 'user_id'): ((_query: any, _context: Record<string, Model>) => any) =>
    (query: any, context: Record<string, Model>) => {
      const user = context[userKey]
      if (!user || user.id === undefined || user.id === null) {
        throw new Error(`Scoped binding constraint requires authenticated user "${userKey}" in context`)
      }
      return query.where(foreignKey, '=', user.id)
    },

  /**
   * Apply multiple constraints
   */
  combine: (...constraintFns: Array<(query: any, context: Record<string, Model>) => any>): ((query: any, context: Record<string, Model>) => any) =>
    (query: any, context: Record<string, Model>) => {
      return constraintFns.reduce((q, fn) => fn(q, context), query)
    },
}
