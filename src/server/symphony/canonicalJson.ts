import { createHash } from 'node:crypto'

export function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(sortObjectKeys(value, new WeakSet<object>(), '$'))

  if (serialized === undefined) {
    throw new TypeError('Canonical JSON value must be JSON-serializable')
  }

  return serialized
}

export function sha256Digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`
}

function sortObjectKeys(value: unknown, ancestors: WeakSet<object>, location: string): unknown {
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
  ) {
    return value
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Canonical JSON value at ${location} must be a finite number`)
    }

    return value
  }

  if (Array.isArray(value)) {
    assertAcyclic(value, ancestors, location)
    try {
      return Array.from({ length: value.length }, (_, index) => {
        if (!Object.hasOwn(value, index)) {
          throw new TypeError(`Canonical JSON array at ${location} must not contain holes`)
        }

        return sortObjectKeys(value[index], ancestors, `${location}[${index}]`)
      })
    } finally {
      ancestors.delete(value)
    }
  }

  if (!isPlainRecord(value)) {
    throw new TypeError(`Canonical JSON value at ${location} is not JSON-compatible`)
  }

  assertAcyclic(value, ancestors, location)
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError(`Canonical JSON object at ${location} must not contain symbol keys`)
    }

    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortObjectKeys(value[key], ancestors, `${location}.${key}`)]),
    )
  } finally {
    ancestors.delete(value)
  }
}

function assertAcyclic(value: object, ancestors: WeakSet<object>, location: string): void {
  if (ancestors.has(value)) {
    throw new TypeError(`Canonical JSON value at ${location} must be acyclic`)
  }

  ancestors.add(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false
  }

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
