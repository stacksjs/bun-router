import { describe, expect, test } from 'bun:test'
import type { EnhancedRequest } from '../src/types'
import { Router } from '../src/router'
import { createHandlerInvoker } from '../src/router/handler-resolver'
import { MiddlewareGroupRegistry, middlewareGroups } from '../src/router/middleware-groups'
import { RouteCompiler } from '../src/router/route-compiler'

describe('P3-4: resource, nested/async groups, MiddlewareGroupRegistry, mount, 405, compiler & handler-resolver', () => {
  test('router.resource(...).middleware() protects ALL generated resource routes (not just DELETE)', async () => {
    const router = new Router({ apiPrefix: '' })
    ;(router as any).namedMiddleware.set('guard', () => async (req: EnhancedRequest, next: any) => {
      if (req.headers.get('x-auth') !== 'ok')
        return new Response('Unauthorized', { status: 401 })
      return next()
    })

    ;(router.resource('users', {
      index: () => new Response('list'),
      store: () => new Response('stored', { status: 201 }),
      show: (req: EnhancedRequest) => new Response(`show:${req.params.id}`),
      update: (req: EnhancedRequest) => new Response(`upd:${req.params.id}`),
      destroy: (req: EnhancedRequest) => new Response(`del:${req.params.id}`),
    }) as any).middleware('guard').whereNumber('id')

    for (const [method, path] of [
      ['GET', '/users'],
      ['POST', '/users'],
      ['GET', '/users/1'],
      ['PUT', '/users/1'],
      ['PATCH', '/users/1'],
      ['DELETE', '/users/1'],
    ] as const) {
      const denied = await router.fetch(new Request(`http://localhost${path}`, { method }))
      expect(denied.status).toBe(401)

      const allowed = await router.fetch(new Request(`http://localhost${path}`, {
        method,
        headers: { 'x-auth': 'ok' },
      }))
      expect(allowed.status).toBeLessThan(300)
    }

    // whereNumber applied to resource show/update/destroy
    const nonNumeric = await router.fetch(new Request('http://localhost/users/abc', { headers: { 'x-auth': 'ok' } }))
    expect(nonNumeric.status).toBe(404)
  })

  test('nested group() clones middleware array so inner router.middleware() does not leak to outer siblings', async () => {
    const router = new Router()
    const hits: string[] = []
    ;(router as any).namedMiddleware.set('outer', () => async (_req: EnhancedRequest, next: any) => {
      hits.push('outer')
      return next()
    })
    ;(router as any).namedMiddleware.set('inner', () => async (_req: EnhancedRequest, next: any) => {
      hits.push('inner')
      return next()
    })

    router.group({ middleware: ['outer'] }, () => {
      router.group({ prefix: '/sub' }, () => {
        ;(router as any).middleware('inner')
        router.get('/inside', () => new Response('inside'))
      })
      router.get('/sibling', () => new Response('sibling'))
    })

    hits.length = 0
    await router.fetch(new Request('http://localhost/sub/inside'))
    expect(hits).toEqual(['outer', 'inner'])

    hits.length = 0
    await router.fetch(new Request('http://localhost/sibling'))
    expect(hits).toEqual(['outer'])
  })

  test('async callbacks in name(), controller(), and domain() preserve context across await', async () => {
    const router = new Router()
    await (router.name('admin', async () => {
      await Promise.resolve()
      router.get('/panel', () => new Response('panel'), 'web', 'panel')
    }) as any)
    expect(router.route('admin.panel')).toBe('/panel')

    await (router.domain('{tenant}.example.com', async () => {
      await Promise.resolve()
      router.get('/info', (req: EnhancedRequest) => new Response(req.params.tenant))
    }) as any)

    const res = await router.fetch(new Request('http://acme.example.com/info'))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('acme')

    // Wrong method on wildcard/param domain returns 405 (not 404)
    const wrongMethod = await router.fetch(new Request('http://acme.example.com/info', { method: 'POST' }))
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toContain('GET')
  })

  test('MiddlewareGroupRegistry expands nested groups recursively with cycle detection & integrates with router.group()', async () => {
    const registry = new MiddlewareGroupRegistry()
    registry.define('base', ['cors'])
    registry.define('admin', ['base', 'auth'])
    expect(registry.resolve('admin')).toEqual(['cors', 'auth'])

    // Defensive copy prevents external mutation
    const copy = registry.get('base')
    copy.push('evil')
    expect(registry.get('base')).toEqual(['cors'])

    // Cycle detection
    registry.define('a', ['b'])
    registry.define('b', ['a'])
    expect(() => registry.resolve('a')).toThrow('Circular middleware group reference')

    // Filter combines only + except and handles function names
    const fnKeep = function myKeep() { return new Response('ok') }
    const fnDrop = function myDrop() { return new Response('no') }
    expect(registry.filter(['auth', 'cors', fnKeep, fnDrop], { only: ['auth', 'myKeep', 'myDrop'], except: ['myDrop'] }))
      .toEqual(['auth', fnKeep])

    // String group name in router.group({ middleware: 'p3group' })
    middlewareGroups.define('p3group', ['cors'])
    const router = new Router()
    router.group({ middleware: 'p3group' as any }, () => {
      router.get('/g', () => new Response('ok'))
    })
    const res = await router.fetch(new Request('http://localhost/g'))
    expect(res.status).toBe(200)
    middlewareGroups.remove('p3group')
  })

  test('mount() preserves nativeDispatch and avoids double-applying parent webPrefix', async () => {
    const parent = new Router({ webPrefix: '/app' })
    const sub = new Router()
    sub.get('/ping', () => new Response('pong')).withoutNativeDispatch()

    parent.mount('/v1', sub)
    const ok = await parent.fetch(new Request('http://localhost/v1/ping'))
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe('pong')
    expect(parent.routes[0]?.nativeDispatch).toBe(false)
  })

  test('registerRoute supports both 6-arg and RouteDefinition (including HEAD), buildBunServeRoutes handles {id:\\d{2}} & first-wins', async () => {
    const router = new Router()
    ;(router as any).registerRoute({ method: 'HEAD', path: '/status', handler: () => new Response(null, { status: 204 }) }, 'api')
    ;(router as any).registerRoute('GET', '/code/{id:\\d{2}}', () => new Response('first'))
    ;(router as any).registerRoute('GET', '/code/{id:\\d{2}}', () => new Response('second'))

    const headRes = await router.fetch(new Request('http://localhost/api/status', { method: 'HEAD' }))
    expect(headRes.status).toBe(204)

    const bunRoutes = router.buildBunServeRoutes()
    expect(bunRoutes['/code/:id']).toBeDefined()
    const res = await bunRoutes['/code/:id'].GET(new Request('http://localhost/code/42'))
    expect(await res.text()).toBe('first')
  })

  test('RouteCompiler supports hyphenated param names, does not cache 404 misses, and fallbackMatchRoute clones params', () => {
    const compiler = new RouteCompiler({ cacheSize: 4 })
    compiler.addRoute({
      method: 'GET',
      path: '/org/{org-id}/user/{user-id}',
      handler: () => new Response('ok'),
      middleware: [],
      params: {},
    })

    const m = compiler.match('/org/acme/user/42', 'GET')
    expect(m?.params).toEqual({ 'org-id': 'acme', 'user-id': '42' })

    // 404 flood does not pollute or evict hot matched entries from matchCache
    for (let i = 0; i < 20; i++) {
      expect(compiler.match(`/missing/${i}`, 'GET')).toBeNull()
    }
    expect(compiler.getCacheStats().size).toBe(1)

    // Duplicate route does NOT degrade Router 404s to linear scan
    const router = new Router()
    router.get('/dup', () => new Response('1'))
    router.get('/dup', () => new Response('2'))
    expect((router as any)._duplicateGlobalRouteCount).toBe(1)
  })

  test('createHandlerInvoker supports object { handle } handlers and custom thenables', async () => {
    const objHandler = {
      handle: () => ({ then: (resolve: (v: unknown) => void) => resolve('from-thenable') }),
    }
    const invoke = createHandlerInvoker(objHandler, { verbose: false })
    const res = await invoke(new Request('http://localhost/') as EnhancedRequest)
    expect(await res.text()).toBe('from-thenable')
  })
})
