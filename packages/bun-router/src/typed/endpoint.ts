/**
 * Reading a handler's input and output types.
 *
 * A typed route map is only as good as what can be inferred about the handler
 * behind it, and handlers come in more than one shape. Four are understood
 * here, in order:
 *
 *   1. Anything declaring an explicit `__input` phantom (such as `defineEndpoint`),
 *      which wins over schema/validations.
 *   2. A handler carrying a Standard Schema v1 (`~standard`) schema on `input`
 *      or `schema` (Zod v3.24+/v4, Valibot v1+, ArkType v2+, Typia, etc.).
 *   3. An object with `handle()` and a `validations` map — the input comes from
 *      the same validator rules the runtime runs, so the two cannot drift.
 *   4. A plain function — its return type is the output (`TypedResponse<T>` is
 *      unwrapped to `T`, while raw `Response` / `ReadableStream` remain `unknown`).
 */

import type { EnhancedRequest } from '../types'
import type { TypedResponse } from './contract'

/**
 * Standard Schema v1 structural contract (`@standard-schema/spec`).
 * Compatible with Zod v3.24+/v4, Valibot v1+, ArkType v2+, Typia, and custom schemas
 * with zero runtime dependency.
 */
export interface StandardSchemaV1Issue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

export type StandardSchemaV1Result<TOutput> =
  | { readonly value: TOutput, readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaV1Issue> }

export interface StandardSchemaV1<TInput = unknown, TOutput = TInput> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => StandardSchemaV1Result<TOutput> | Promise<StandardSchemaV1Result<TOutput>>
    readonly types?: {
      readonly input: TInput
      readonly output: TOutput
    }
  }
}

/** Extract the wire input type of a Standard Schema v1 schema. */
export type StandardSchemaInput<S> = S extends StandardSchemaV1<infer I, any> ? I : unknown

/** Extract the validated/transformed output type of a Standard Schema v1 schema. */
export type StandardSchemaOutput<S> = S extends StandardSchemaV1<any, infer O> ? O : unknown

/** Type guard for runtime Standard Schema v1 detection. */
export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return (
    typeof value === 'object'
    && value !== null
    && '~standard' in value
    && typeof (value as StandardSchemaV1)['~standard'] === 'object'
    && (value as StandardSchemaV1)['~standard'] !== null
    && (value as StandardSchemaV1)['~standard'].version === 1
    && typeof (value as StandardSchemaV1)['~standard'].validate === 'function'
  )
}

/** A validation rule, as `validations` maps are written. */
export interface TypedRule<T = unknown> {
  /**
   * Names the value the rule accepts. Matches the `Validator<T>` shape that
   * ts-validation (and anything else with a `test(value: T)` predicate) uses,
   * which is how the input type is read without depending on a validator
   * library.
   */
  test?: (value: T) => boolean
  validate: (value: any) => any
}

/** A `validations:` map: one rule per field, optionally with a message. */
export type TypedValidations = Record<string, { rule: TypedRule<any>, message?: unknown }>

/** What a single rule accepts. */
type RuleInput<R> = R extends { test: (value: infer T) => boolean } ? T : unknown

/** The body shape a `validations` map describes. */
export type InputOfValidations<V> = V extends TypedValidations
  ? { [K in keyof V]: RuleInput<V[K]['rule']> }
  : Record<string, unknown>

/**
 * What a client has to send to reach this handler.
 *
 * Priority: explicit `__input` -> Standard Schema v1 (`input` or `schema`) -> `validations` -> `Record<string, unknown>`.
 */
export type InputOf<H>
  = H extends { __input?: infer I }
    ? ([I] extends [undefined] ? InputOfStandardOrValidations<H> : NonNullable<I>)
    : InputOfStandardOrValidations<H>

type InputOfStandardOrValidations<H>
  = H extends { input?: infer S }
    ? ([S] extends [undefined]
        ? InputOfSchemaProp<H>
        : NonNullable<S> extends StandardSchemaV1<infer I, any>
          ? I
          : InputOfSchemaProp<H>)
    : InputOfSchemaProp<H>

type InputOfSchemaProp<H>
  = H extends { schema?: infer S }
    ? ([S] extends [undefined]
        ? InputOfHandlerValidations<H>
        : NonNullable<S> extends StandardSchemaV1<infer I, any>
          ? I
          : InputOfHandlerValidations<H>)
    : InputOfHandlerValidations<H>

/*
 * Matched as OPTIONAL on purpose.
 *
 * `H extends { validations: infer V }` only matches a handler whose
 * `validations` is a required property. An action class that declares
 * `validations?: TValidations` - which is the normal way to write one, since
 * plenty of actions have none - failed that check and fell through to
 * "accepts anything", silently. The failure mode is the worst kind: the client
 * still compiles, and every wrong body it sends compiles too.
 */
type InputOfHandlerValidations<H> = H extends { validations?: infer V }
  ? ([V] extends [undefined] ? Record<string, unknown> : InputOfValidations<NonNullable<V>>)
  : Record<string, unknown>

/**
 * What a client gets back.
 *
 * `TypedResponse<TData>` is unwrapped to `TData` so handlers returning custom
 * statuses/headers via `typedJson()` keep full type inference. Plain `Response`
 * or `ReadableStream` handlers have taken over the wire format themselves, so
 * their shape remains honestly `unknown`.
 */
export type OutputOf<H>
  = H extends { handle: (..._args: any[]) => infer R }
    ? NormalizeOutput<Awaited<R>>
    : (H extends (..._args: any[]) => infer R ? NormalizeOutput<Awaited<R>> : unknown)

type NormalizeOutput<R> = R extends TypedResponse<infer TData, any>
  ? TData
  : Extract<R, Response | ReadableStream> extends never
    ? R
    : unknown

/** Anything this module can read types out of. */
export type TypedHandlerLike =
  | ((..._args: any[]) => any)
  | { handle: (..._args: any[]) => any }

/** Configuration for a Standard Schema v1 validated endpoint. */
export interface StandardEndpointConfig<
  TInputSchema extends StandardSchemaV1,
  TOutput,
> {
  input?: TInputSchema
  schema?: TInputSchema
  handle: (req: EnhancedRequest, input: StandardSchemaOutput<TInputSchema>) => TOutput | Promise<TOutput>
}

async function parseEndpointInput(req: any): Promise<unknown> {
  if (!req || typeof req !== 'object') {
    return {}
  }
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
  if (method === 'GET' || method === 'HEAD') {
    if (req.query && typeof req.query === 'object') {
      return req.query
    }
    if (typeof req.url === 'string') {
      try {
        const params: Record<string, string> = {}
        new URL(req.url).searchParams.forEach((v, k) => {
          params[k] = v
        })
        return params
      }
      catch {
        return {}
      }
    }
    return {}
  }

  if (req.jsonBody !== undefined) {
    return req.jsonBody
  }
  if (typeof req.json === 'function') {
    try {
      return await req.json()
    }
    catch {
      return undefined
    }
  }
  return req.body
}

/**
 * Declare a handler's input and output explicitly, or wrap a handler with a
 * Standard Schema v1 validator (`input` / `schema`) that validates incoming
 * payloads at runtime (returning 422 JSON with `issues` on failure) and infers
 * the exact wire input & parsed output types at compile time.
 *
 * @example
 * // Explicit phantom types
 * const createUser = defineEndpoint<{ name: string }, { id: number }>(async (req) => {
 *   const body = await req.json()
 *   return { id: 1 }
 * })
 *
 * @example
 * // Standard Schema v1 (Zod, Valibot, ArkType, etc.)
 * const createProject = defineEndpoint({
 *   input: projectSchema,
 *   handle: (req, data) => typedJson({ id: 1, name: data.name }, 201),
 * })
 */
export function defineEndpoint<TInput, TOutput>(
  _handle: (..._args: any[]) => TOutput | Promise<TOutput>,
): ((..._args: any[]) => TOutput | Promise<TOutput>) & { __input?: TInput }
export function defineEndpoint<TInputSchema extends StandardSchemaV1, TOutput>(
  _config: {
    input: TInputSchema
    handle: (_req: EnhancedRequest, _input: StandardSchemaOutput<TInputSchema>) => TOutput | Promise<TOutput>
  },
): ((_req: EnhancedRequest) => Promise<TOutput>) & { __input?: StandardSchemaInput<TInputSchema>, readonly input: TInputSchema }
export function defineEndpoint<TInputSchema extends StandardSchemaV1, TOutput>(
  _config: {
    schema: TInputSchema
    handle: (_req: EnhancedRequest, _input: StandardSchemaOutput<TInputSchema>) => TOutput | Promise<TOutput>
  },
): ((_req: EnhancedRequest) => Promise<TOutput>) & { __input?: StandardSchemaInput<TInputSchema>, readonly schema: TInputSchema }
export function defineEndpoint(
  handleOrConfig:
    | ((..._args: any[]) => any)
    | StandardEndpointConfig<StandardSchemaV1, any>,
): any {
  if (typeof handleOrConfig === 'function') {
    return handleOrConfig
  }

  const validator = handleOrConfig.input ?? handleOrConfig.schema
  if (!isStandardSchema(validator)) {
    return handleOrConfig.handle
  }

  const wrapped = async (req: any): Promise<any> => {
    const raw = await parseEndpointInput(req)
    const result = await validator['~standard'].validate(raw)
    if (result.issues) {
      return new Response(
        JSON.stringify({
          error: 'Validation failed',
          issues: result.issues,
        }),
        {
          status: 422,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        },
      )
    }
    return handleOrConfig.handle(req, result.value)
  }

  if (handleOrConfig.input) {
    ;(wrapped as any).input = handleOrConfig.input
  }
  if (handleOrConfig.schema) {
    ;(wrapped as any).schema = handleOrConfig.schema
  }
  return wrapped
}
