import type { Model, QueryBuilderModelResolver } from './model-binding'
import { ModelNotFoundError } from './model-binding'
import { assertSafeSqlIdentifier, buildSelectFromQuery } from './model-resolver-factory'

export interface ExtendedModelResolver<TModel extends Model = Model> extends QueryBuilderModelResolver<TModel> {
  transform?: (row: any) => TModel
  allowedSearchKeys?: string[]
}

/**
 * Integration layer for bun-query-builder with model binding
 */
export class QueryBuilderIntegration {
  private queryBuilder: any
  private resolvers = new Map<string, ExtendedModelResolver>()

  constructor(queryBuilder: any) {
    this.queryBuilder = queryBuilder
  }

  /**
   * Register a model resolver bound to this integration's query builder
   * WITHOUT mutating the caller's resolver object (safe across multi-tenant instances).
   */
  registerResolver<TModel extends Model>(
    name: string,
    resolver: ExtendedModelResolver<TModel>,
  ): void {
    const boundResolver: ExtendedModelResolver<TModel> = {
      ...resolver,
      queryBuilder: this.queryBuilder,
    }
    this.resolvers.set(name, boundResolver)
  }

  /**
   * Get a registered resolver
   */
  getResolver<TModel extends Model>(name: string): ExtendedModelResolver<TModel> | undefined {
    return this.resolvers.get(name) as ExtendedModelResolver<TModel> | undefined
  }

  /**
   * Resolve a model by name and ID (awaits async constraints and runs `transform`)
   */
  async resolveModel<TModel extends Model>(
    name: string,
    id: string | number,
    keyName?: string,
    context: Record<string, Model> = {},
  ): Promise<TModel | null> {
    const resolver = this.getResolver<TModel>(name)
    if (!resolver) {
      throw new Error(`No resolver registered for model: ${name}`)
    }

    const searchKey = keyName || resolver.getRouteKeyName?.() || 'id'
    assertSafeSqlIdentifier(searchKey, 'search key')
    if (resolver.allowedSearchKeys
      && searchKey !== (resolver.getRouteKeyName?.() || 'id')
      && !resolver.allowedSearchKeys.includes(searchKey)) {
      throw new Error(`Search key "${searchKey}" is not allowed for model "${name}"`)
    }

    if (resolver.applyConstraints) {
      const baseQuery = buildSelectFromQuery(this.queryBuilder, resolver.table).where(searchKey, '=', id)
      const constrainedQuery = await resolver.applyConstraints(baseQuery, context)
      const row = await constrainedQuery.first()
      if (!row)
        return null
      return resolver.transform ? resolver.transform(row) : row as TModel
    }

    return await resolver.find(id, searchKey)
  }

  /**
   * Resolve a model or throw HTTP-404 `ModelNotFoundError`
   */
  async resolveModelOrFail<TModel extends Model>(
    name: string,
    id: string | number,
    keyName?: string,
    context: Record<string, Model> = {},
  ): Promise<TModel> {
    const model = await this.resolveModel<TModel>(name, id, keyName, context)
    if (!model) {
      throw new ModelNotFoundError(name, String(id), keyName || 'id')
    }
    return model
  }
}

/**
 * Create a query builder integration instance
 */
export function createQueryBuilderIntegration(queryBuilder: any): QueryBuilderIntegration {
  return new QueryBuilderIntegration(queryBuilder)
}

/**
 * Helper to create a basic model resolver using the query builder
 */
export function createBasicResolver<TModel extends Model>(
  tableName: string,
  options: {
    keyName?: string
    allowedSearchKeys?: string[]
    transform?: (row: any) => TModel
    applyConstraints?: (query: any, context: Record<string, Model>) => any | Promise<any>
  } = {},
): ExtendedModelResolver<TModel> {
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
    queryBuilder: undefined,
    transform,
    allowedSearchKeys,
    applyConstraints,

    async find(id: string | number, searchKey = keyName): Promise<TModel | null> {
      if (!this.queryBuilder) {
        throw new Error(`Query builder not initialized for table: ${tableName}`)
      }

      assertSafeSqlIdentifier(searchKey, 'search key')
      if (allowedSearchKeys && searchKey !== keyName && !allowedSearchKeys.includes(searchKey)) {
        throw new Error(`Search key "${searchKey}" is not allowed for table "${tableName}"`)
      }

      let query = buildSelectFromQuery(this.queryBuilder, this.table).where(searchKey, '=', id)
      if (applyConstraints) {
        query = await applyConstraints(query, {})
      }

      const result = await query.first()
      if (!result)
        return null

      return transform ? transform(result) : result as TModel
    },

    async findOrFail(id: string | number, searchKey = keyName): Promise<TModel> {
      const model = await this.find(id, searchKey)
      if (!model) {
        throw new ModelNotFoundError(tableName, String(id), searchKey)
      }
      return model
    },

    getRouteKeyName(): string {
      return keyName
    },
  }
}
