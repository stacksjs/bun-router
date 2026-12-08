/**
 * Compile-time type checks for Pass 2 typed router/client upgrades:
 * - Standard Schema v1 (`~standard`) input/output inference
 * - `TypedResponse` / `typedJson` payload unwrapping vs raw `Response` -> `unknown`
 * - `TypedRouter.prefix()`, `TypedRouter.merge()`, `.head()`, `.options()`, `delete` body
 * - Narrowed inline `req.params` without manual annotation
 * - `ExtractTypedParams` brace syntax `{id}`, `{slug?}`, `{id<number>}`
 */

import type { StandardSchemaV1 } from '../src/typed'
import type { ExtractTypedParams } from '../src/types/route-inference'
import { Router } from '../src/router'
import { createTypedClient, createTypedRouter, defineEndpoint, typedJson } from '../src/typed'

type Equal<TLeft, TRight>
  = (<T>() => T extends TLeft ? 1 : 2) extends (<T>() => T extends TRight ? 1 : 2) ? true : false
type Expect<T extends true> = T

declare const createItemSchema: StandardSchemaV1<{ title: string, count: string }, { title: string, count: number }>

const router = new Router()
const subRouter = new Router()

const createItem = defineEndpoint({
  input: createItemSchema,
  handle: (_req, data) => {
    const _count: number = data.count
    void _count
    return typedJson({ id: 1, title: data.title, count: data.count }, 201)
  },
})

const deleteItem = defineEndpoint<{ reason: string }, { deleted: boolean }>(() => ({ deleted: true }))

const billing = createTypedRouter(subRouter)
  .prefix('/v2/billing')
  .get('/invoices/{id}', req => ({ invoiceId: req.params.id }))

const api = createTypedRouter(router)
  .prefix('/v2')
  .get('/items/{id}', req => typedJson({ id: req.params.id, ok: true }, 200))
  .post('/items', createItem)
  .delete('/items/{id}', deleteItem)
  .head('/items/{id}', () => new Response(null, { status: 200 }))
  .options('/items', () => typedJson({ methods: ['GET', 'POST'] }))
  .merge(billing)

type AppV2 = typeof api

const client = createTypedClient<AppV2>({ baseUrl: 'https://api.example.com' })

// Standard Schema wire input is `{ title: string, count: string }` (the schema's TInput)
type CreateItemInput = Parameters<typeof client.post<'/v2/items'>>[1]
type _CheckCreateInput = Expect<Equal<CreateItemInput, { title: string, count: string }>>

// TypedResponse output is unwrapped to `{ id: number, title: string, count: number }`
type CreateItemOutput = Awaited<ReturnType<typeof client.post<'/v2/items'>>>
type _CheckCreateOutput = Expect<Equal<CreateItemOutput, { id: number, title: string, count: number }>>

// Prefix + typedJson GET output
type GetItemOutput = Awaited<ReturnType<typeof client.get<'/v2/items/{id}'>>>
type _CheckGetOutput = Expect<Equal<GetItemOutput, { id: string, ok: boolean }>>

// Merged sub-router route is present with full prefix
type InvoiceOutput = Awaited<ReturnType<typeof client.get<'/v2/billing/invoices/{id}'>>>
type _CheckInvoiceOutput = Expect<Equal<InvoiceOutput, { invoiceId: string }>>

// ExtractTypedParams supports brace syntax
type _CheckBraceTyped = Expect<Equal<
  ExtractTypedParams<'/users/{id<number>}/posts/{slug?}'>,
  { id: number } & { slug?: string } & Record<string, never>
>>

export async function p2TypedChecks(): Promise<void> {
  const created = await client.post('/v2/items', { title: 'a', count: '3' })
  const n: number = created.count
  const headers: Headers = await client.head('/v2/items/{id}', { params: { id: '1' } })
  const opts = await client.options('/v2/items')
  const del = await client.delete('/v2/items/{id}', { params: { id: '1' }, body: { reason: 'done' } })
  const inv = await client.get('/v2/billing/invoices/{id}', { params: { id: '9' } })
  void n
  void headers
  void opts
  void del
  void inv

  // @ts-expect-error count must be string (wire input type), not boolean
  await client.post('/v2/items', { title: 'a', count: true })

  // @ts-expect-error delete body reason must be string
  await client.delete('/v2/items/{id}', { params: { id: '1' }, body: { reason: 123 } })
}
