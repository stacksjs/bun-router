import type { ExtractRouteParams, Router, TypedHandlerRequest } from '../src'
import { createTypedClient, createTypedRouter, response } from '../src'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Expect<T extends true> = T

// 1. ExtractRouteParams handles mixed colon + brace params and named wildcards without spurious keys
type Mixed = ExtractRouteParams<'/users/:id/posts/{postId}'>
type _M1 = Expect<Equal<Mixed['id'], string>>
type _M2 = Expect<Equal<Mixed['postId'], string>>

type NamedWild = ExtractRouteParams<'/files/{path}*'>
type _NW1 = Expect<Equal<NamedWild['path'], string>>
type _NW2 = Expect<Equal<'wildcard' extends keyof NamedWild ? true : false, false>>

type BareColon = ExtractRouteParams<':slug'>
type _BC1 = Expect<Equal<BareColon['slug'], string>>

// 2. TypedHandlerRequest omits EnhancedRequest['params'] so unknown param keys are rejected
declare const typedReq: TypedHandlerRequest<'/users/{id}'>
const _validParam: string = typedReq.params.id
// @ts-expect-error — unknown route param must not widen to string
const _badParam = typedReq.params.nonexistent
void [_validParam, _badParam]

// 3. response.json / response.paginate preserve payload types into createTypedClient
declare const rawRouter: Router
const api = createTypedRouter(rawRouter)
  .get('/users/{id}', (req) => {
    const id: string = req.params.id
    // @ts-expect-error — unknown param key on TypedHandlerRequest
    req.params.typo
    return response.json({ id, active: true }, 200)
  })
  .get('/posts', () => response.paginate([{ title: 'Hello' }], { page: 1, perPage: 10, total: 1, path: '/posts' }))

const client = createTypedClient<typeof api>({ baseUrl: 'http://localhost' })
async function _checkClient() {
  const user = await client.get('/users/{id}', { params: { id: '42' } })
  const _uId: string = user.id
  const _uActive: boolean = user.active
  // @ts-expect-error — non-existent field on response.json() inferred body
  user.missingField

  const page = await client.get('/posts')
  const _firstTitle: string = page.data[0].title
  const _total: number = page.meta.total
  void [_uId, _uActive, _firstTitle, _total]
}
void _checkClient

// 4. Router.get / match / head narrow getParam and HTTPMethod
rawRouter.get('/teams/{teamId}/members/{memberId}', (req) => {
  const teamId: string = req.getParam('teamId')
  const memberNum: number | undefined = req.getParamAsInt('memberId')
  const fallback: string = req.header('x-token', 'default')
  const maybeHeader: string | null = req.header('x-token')
  const cookieVal: string = req.cookie('sid', 'none')
  // @ts-expect-error — unknown path param key on getParam
  req.getParam('bogus')
  // @ts-expect-error — unknown path param key on getParamAsInt
  req.getParamAsInt('bogus')
  void [teamId, memberNum, fallback, maybeHeader, cookieVal]
  return response.json({ ok: true })
})

rawRouter.match(['GET', 'POST'], '/items/{itemId}', (req) => {
  const _itemId: string = req.params.itemId
  void _itemId
  return response.json({ ok: true })
})

// @ts-expect-error — invalid HTTP method rejected by match()
rawRouter.match(['BOGUS'], '/items/{itemId}', () => response.json({ ok: true }))
