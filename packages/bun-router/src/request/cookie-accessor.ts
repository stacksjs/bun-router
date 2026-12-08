/**
 * One `request.cookies`, built one way.
 *
 * There were three constructions of this object - one in the router, one in
 * `testing/test-request`, one in `testing/auth-testing` - and the server built
 * a fourth, different one through a macro accessor. Only the macro's was the
 * real shape: callable, carrying the name→value entries directly, AND holding
 * `get`/`set`/`delete`/`getAll`. The other three were plain method bags, so a
 * handler written against a real request (`req.cookies()`, `req.cookies.session`)
 * broke the moment it met a test request, and the declared type described none
 * of them completely.
 *
 * This is the one builder. The differences that are real - where a read comes
 * from, where a write goes - are parameters.
 */

import type { CookieAccessor, CookieOptions } from '../types'

export interface CookieAccessorSinks {
  /** The current cookie map. Called on every read, so it can stay lazy. */
  read: () => Record<string, string>
  /** Where a `set` goes. Omitted, `set` is a no-op. */
  write?: (name: string, value: string, options: CookieOptions) => void
  /** Where a `delete` goes. Omitted, `delete` is a no-op. */
  remove?: (name: string, options: CookieOptions) => void
}

const RESERVED_ACCESSOR_PROPS = new Set([
  'get',
  'set',
  'delete',
  'getAll',
  'call',
  'apply',
  'bind',
  'prototype',
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
])

// eslint-disable-next-line pickier/no-unused-vars -- sinks is read by the destructuring assignment below
export function createCookieAccessor(sinks: CookieAccessorSinks): CookieAccessor {
  const { read, write, remove } = sinks
  const writes = new Map<string, string>()
  const deletes = new Set<string>()

  const isUnsafeKey = (name: string): boolean =>
    name === '__proto__' || name === 'constructor' || name === 'prototype'

  const mergedSnapshot = (): Record<string, string> => {
    const out: Record<string, string> = {}
    const base = read()
    for (const [k, v] of Object.entries(base)) {
      if (!isUnsafeKey(k) && !deletes.has(k)) {
        out[k] = v
      }
    }
    for (const [k, v] of writes) {
      out[k] = v
    }
    return out
  }

  const accessor = ((): Record<string, string> => mergedSnapshot()) as CookieAccessor

  const defineDirectProp = (key: string, value: string): void => {
    if (RESERVED_ACCESSOR_PROPS.has(key))
      return
    Object.defineProperty(accessor, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }

  /*
   * `defineProperty` rather than `Object.assign`, because the target is a
   * function: a cookie literally named `name`, `length` or `caller` would
   * collide with the function's own non-writable properties and throw.
   */
  for (const [key, value] of Object.entries(read())) {
    if (!isUnsafeKey(key)) {
      defineDirectProp(key, value)
    }
  }

  accessor.get = (name: string) => {
    if (isUnsafeKey(name) || deletes.has(name))
      return undefined
    if (writes.has(name))
      return writes.get(name)
    const map = read()
    return Object.hasOwn(map, name) ? map[name] : undefined
  }
  accessor.set = (name: string, value: string, options: CookieOptions = {}) => {
    if (isUnsafeKey(name))
      return
    deletes.delete(name)
    writes.set(name, value)
    write?.(name, value, options)
    defineDirectProp(name, value)
  }
  accessor.delete = (name: string, options: CookieOptions = {}) => {
    if (isUnsafeKey(name))
      return
    writes.delete(name)
    deletes.add(name)
    remove?.(name, options)
    if (!RESERVED_ACCESSOR_PROPS.has(name))
      delete (accessor as unknown as Record<string, unknown>)[name]
  }
  accessor.getAll = () => mergedSnapshot()

  return accessor
}

/**
 * A cookie accessor backed by a mutable in-memory map.
 *
 * What a test request wants: `set` and `delete` take effect immediately and are
 * visible to the next read, rather than being queued onto a response that does
 * not exist.
 */
export function createInMemoryCookieAccessor(initial: Record<string, string> = {}): CookieAccessor {
  const store = Object.assign(Object.create(null), initial) as Record<string, string>

  return createCookieAccessor({
    read: () => store,
    write: (name, value) => {
      if (name !== '__proto__' && name !== 'constructor' && name !== 'prototype')
        store[name] = value
    },
    remove: (name) => {
      delete store[name]
    },
  })
}
