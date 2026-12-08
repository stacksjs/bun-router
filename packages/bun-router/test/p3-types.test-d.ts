import type {
  EnhancedRequest,
  ExtractRouteParams,
  JwtHeader,
  JwtPayload,
  MiddlewareGroup,
  ResourceConfig,
  RouteDefinition,
  ServerOptions,
  StreamCallbackGenerator,
} from '../src/types'
import type { ValidateControllerParams } from '../src/types/controller-types'
import type {
  AsyncMiddleware,
  AuthMiddleware,
  LoggingMiddleware,
  MiddlewareChain,
  RateLimitMiddleware,
  TypedMiddleware,
} from '../src/types/middleware-types'
import type {
  AccumulateContext,
  EnhancedRequest as AugmentedEnhancedRequest,
  HasAuthMiddleware,
} from '../src/types/request-response-augmentation'
import type {
  ExtractRouteParams as InferenceExtractRouteParams,
  TypedRequest,
} from '../src/types/route-inference'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false
type Simplify<T> = { [K in keyof T]: T[K] } & {}

// C21: Phantom TContext on TypedMiddleware is structurally anchored
type _NoAuth = Expect<Equal<HasAuthMiddleware<[LoggingMiddleware]>, false>>
type _HasAuth = Expect<Equal<HasAuthMiddleware<[LoggingMiddleware, AuthMiddleware<{ id: number }>]>, true>>

// H38.2: 3+ middleware chain preserves accumulated context & returns Response
type Chained3 = MiddlewareChain<[LoggingMiddleware, AuthMiddleware<{ id: number }>, RateLimitMiddleware]>
type Chained3Ctx = Chained3 extends TypedMiddleware<any, any, infer Ctx, any> ? Ctx : never
type _Chained3Check = Expect<Equal<Chained3Ctx['auth']['user'], { id: number }>>
type _Chained3HasLogging = Expect<Equal<Chained3Ctx['logging']['requestId'], string>>
type _Chained3HasRateLimit = Expect<Equal<Chained3Ctx['rateLimit']['limit'], number>>

type _AsyncNotDoubleWrapped = Expect<Equal<ReturnType<AsyncMiddleware<Request, Response>>, Promise<Response>>>

// H38.1: ValidateControllerParams compiles cleanly without template-interpolating symbols
type ValidatedCtrlParams = ValidateControllerParams<[TypedRequest<'/users'>, string, undefined]>
type _CtrlParam0 = Expect<Equal<ValidatedCtrlParams[0], TypedRequest<'/users'>>>
type _CtrlParam2 = Expect<Equal<ValidatedCtrlParams[2], 'Invalid parameter type at index 2'>>

// H38.3: Augmented request fields are required (non-optional) once middleware is applied
type AuthedReq = AugmentedEnhancedRequest<
  '/users/{id}',
  Record<string, never>,
  unknown,
  Record<string, never>,
  AccumulateContext<[AuthMiddleware<{ id: number, email: string }>]>
>
type _RequiredUser = Expect<Equal<AuthedReq['user'], { id: number, email: string }>>
type _RequiredIsAuth = Expect<Equal<AuthedReq['isAuthenticated'], true>>

// H38.4: MiddlewareReference works on RouteDefinition, MiddlewareGroup, ResourceConfig
const _customRoute: RouteDefinition = {
  path: '/custom',
  method: 'GET',
  handler: () => new Response('ok'),
  middleware: ['custom-alias', 'throttle:60,1'],
}
const _customGroup: MiddlewareGroup = {
  name: 'custom',
  middleware: ['custom-alias', 'auth:api'],
  priority: 1,
}
const _customResource: ResourceConfig = {
  controller: 'UserController',
  middleware: ['custom-alias'],
}

// H38.5: ExtractRouteParams non-greedy regex, optional constrained, and wildcard parity
type _NonGreedyRequired = Expect<Equal<Simplify<ExtractRouteParams<'/users/{id:[a-z]+?}'> >, { id: string }>>
type _OptConstrained = Expect<Equal<Simplify<ExtractRouteParams<'/users/{id?:[0-9]+}'> >, { id?: string }>>
type _WildcardParity = Expect<Equal<
  Simplify<ExtractRouteParams<'/files/*'>>,
  Simplify<InferenceExtractRouteParams<'/files/*'>>
>>

// H38.5: JwtHeader forbids 'none', JwtPayload supports nested objects
type _NoAlgNone = Expect<Equal<'none' extends JwtHeader['alg'] ? true : false, false>>
const _nestedJwtPayload: JwtPayload = {
  sub: 'user-1',
  realm_access: { roles: ['admin'] },
}

// H38.5: StreamCallbackGenerator accepts sync generators
const _syncGen: StreamCallbackGenerator<string> = function* () {
  yield 'chunk'
}

// H38.5: ServerOptions does not leak running Server instance methods like stop/pendingRequests
type _NoServerStop = Expect<Equal<'stop' extends keyof ServerOptions ? true : false, false>>

// H38.5: EnhancedRequest.getParam overloads & jsonBody supporting arrays/primitives
declare const sampleReq: EnhancedRequest
const _paramOpt: string | undefined = sampleReq.getParam('id')
const _paramDefault: string = sampleReq.getParam('id', 'fallback')
const _arrayJsonBody: EnhancedRequest['jsonBody'] = [1, 2, 3]

export type {
  _AsyncNotDoubleWrapped,
  _Chained3Check,
  _Chained3HasLogging,
  _Chained3HasRateLimit,
  _CtrlParam0,
  _CtrlParam2,
  _HasAuth,
  _NoAlgNone,
  _NoAuth,
  _NonGreedyRequired,
  _NoServerStop,
  _OptConstrained,
  _RequiredIsAuth,
  _RequiredUser,
  _WildcardParity,
}
export {
  _arrayJsonBody,
  _customGroup,
  _customResource,
  _customRoute,
  _nestedJwtPayload,
  _paramDefault,
  _paramOpt,
  _syncGen,
}
