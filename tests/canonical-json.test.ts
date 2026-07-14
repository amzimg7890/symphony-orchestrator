import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/server/symphony/canonicalJson'

describe('canonical JSON', () => {
  it('sorts object keys while preserving array order', () => {
    expect(canonicalJson({ z: 1, a: [{ y: true, x: false }] })).toBe(
      '{"a":[{"x":false,"y":true}],"z":1}',
    )
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, undefined, 1n])(
    'rejects non-JSON value %s',
    (value) => {
      expect(() => canonicalJson({ value })).toThrow(TypeError)
    },
  )

  it('rejects cycles and sparse arrays', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const sparse = new Array<unknown>(1)

    expect(() => canonicalJson(cyclic)).toThrow(/acyclic/)
    expect(() => canonicalJson(sparse)).toThrow(/must not contain holes/)
  })
})
