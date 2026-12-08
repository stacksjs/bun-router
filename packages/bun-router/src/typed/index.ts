/**
 * Typed routes and the client that reads them.
 *
 * Three modules, deliberately separate: the contract both halves agree on, the
 * builder that produces it, and the client that consumes it. The client
 * imports only the contract, so it stays bundleable for a browser.
 */

export { typedJson } from './contract'
export type { PathsForMethod, RouteMapOf, TypedMethod, TypedResponse, TypedRoute, TypedRouteMap } from './contract'
export { createTypedClient, TypedClientError } from './client'
export type {
  TypedClient,
  TypedClientOptions,
  TypedDeleteRequestOptions,
  TypedDeleteRequestOptionsWithParams,
  TypedQueryValue,
  TypedRequestOptions,
  TypedRequestOptionsWithParams,
} from './client'
export { defineEndpoint, isStandardSchema } from './endpoint'
export type {
  InputOf,
  InputOfValidations,
  OutputOf,
  StandardEndpointConfig,
  StandardSchemaInput,
  StandardSchemaOutput,
  StandardSchemaV1,
  StandardSchemaV1Issue,
  StandardSchemaV1Result,
  TypedHandlerLike,
  TypedRule,
  TypedValidations,
} from './endpoint'
export { createTypedRouter } from './router'
export type {
  JoinRoutePath,
  RoutesOf,
  TypedHandlerRequest,
  TypedRegistrar,
  TypedRouteHandlerFor,
  TypedRouteOptions,
  TypedRouteParams,
  TypedRouter,
} from './router'
