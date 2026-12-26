import { ErrorCode, ServiceError } from '@deepcrm/schemas'

type JsonPrimitive = boolean | number | string | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type CanonicalValue = { value: JsonValue; text: string }

const MAX_DEPTH = 100
const NON_ASCII = /[^\x00-\x7f]/

function nfc(value: string): string {
  return NON_ASCII.test(value) ? value.normalize('NFC') : value
}

function invalidJson(): never {
  throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Invalid JSON value')
}

function arrayIndex(key: string, length: number): boolean {
  const index = Number(key)
  return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key
}

function checkArrayOwnKeys(value: unknown[]): void {
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.length !== value.length + 1) {
    for (const key of ownKeys) {
      if (key === 'length') continue
      if (typeof key !== 'string' || !arrayIndex(key, value.length)) invalidJson()
    }
  } else {
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i]
      if (key === 'length') continue
      if (typeof key !== 'string' || !arrayIndex(key, value.length)) invalidJson()
    }
  }
}

function extractPlainObjectEntries(value: object): Array<readonly [string, unknown]> {
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) invalidJson()
  const rawKeys = Reflect.ownKeys(value)
  const entries: Array<readonly [string, unknown]> = []
  let seen: Set<string> | undefined
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i]
    if (typeof key !== 'string') invalidJson()
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) invalidJson()
    if (NON_ASCII.test(key)) {
      const normalizedKey = key.normalize('NFC')
      if (seen === undefined) {
        seen = new Set()
        for (let j = 0; j < entries.length; j += 1) {
          const prior = entries[j]
          if (prior !== undefined) seen.add(prior[0])
        }
      }
      if (seen.has(normalizedKey)) invalidJson()
      seen.add(normalizedKey)
      entries.push([normalizedKey, descriptor.value])
    } else {
      if (seen !== undefined) {
        if (seen.has(key)) invalidJson()
        seen.add(key)
      }
      entries.push([key, descriptor.value])
    }
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return entries
}

function assignSafe(target: { [key: string]: JsonValue }, key: string, value: JsonValue): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  } else {
    target[key] = value
  }
}

function canonicalizeText(value: unknown, ancestors: WeakSet<object>, depth: number): string {
  if (depth > MAX_DEPTH) invalidJson()
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(nfc(value))
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidJson()
    return JSON.stringify(value)
  }
  if (typeof value !== 'object') invalidJson()
  if (ancestors.has(value)) invalidJson()
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      checkArrayOwnKeys(value)
      let out = '['
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) invalidJson()
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (descriptor === undefined || !('value' in descriptor)) invalidJson()
        if (index > 0) out += ','
        out += canonicalizeText(descriptor.value, ancestors, depth + 1)
      }
      return `${out}]`
    }
    const entries = extractPlainObjectEntries(value)
    let out = '{'
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]
      if (entry === undefined) continue
      if (i > 0) out += ','
      out += `${JSON.stringify(entry[0])}:${canonicalizeText(entry[1], ancestors, depth + 1)}`
    }
    return `${out}}`
  } finally {
    ancestors.delete(value)
  }
}

function canonicalizeValue(value: unknown, ancestors: WeakSet<object>, depth: number): JsonValue {
  if (depth > MAX_DEPTH) invalidJson()
  if (value === null) return null
  if (typeof value === 'string') return nfc(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidJson()
    return value
  }
  if (typeof value !== 'object') invalidJson()
  if (ancestors.has(value)) invalidJson()
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      checkArrayOwnKeys(value)
      const result: JsonValue[] = new Array<JsonValue>(value.length)
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) invalidJson()
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (descriptor === undefined || !('value' in descriptor)) invalidJson()
        result[index] = canonicalizeValue(descriptor.value, ancestors, depth + 1)
      }
      return result
    }
    const entries = extractPlainObjectEntries(value)
    const result: { [key: string]: JsonValue } = {}
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]
      if (entry === undefined) continue
      assignSafe(result, entry[0], canonicalizeValue(entry[1], ancestors, depth + 1))
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}

function canonicalizeBoth(value: unknown, ancestors: WeakSet<object>, depth: number): CanonicalValue {
  if (depth > MAX_DEPTH) invalidJson()
  if (value === null) return { value: null, text: 'null' }
  if (typeof value === 'string') {
    const normalized = nfc(value)
    return { value: normalized, text: JSON.stringify(normalized) }
  }
  if (typeof value === 'boolean') return { value, text: value ? 'true' : 'false' }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidJson()
    return { value, text: JSON.stringify(value) }
  }
  if (typeof value !== 'object') invalidJson()
  if (ancestors.has(value)) invalidJson()
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      checkArrayOwnKeys(value)
      const result: JsonValue[] = new Array<JsonValue>(value.length)
      let out = '['
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) invalidJson()
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (descriptor === undefined || !('value' in descriptor)) invalidJson()
        const child = canonicalizeBoth(descriptor.value, ancestors, depth + 1)
        result[index] = child.value
        if (index > 0) out += ','
        out += child.text
      }
      return { value: result, text: `${out}]` }
    }
    const entries = extractPlainObjectEntries(value)
    const result: { [key: string]: JsonValue } = {}
    let out = '{'
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]
      if (entry === undefined) continue
      const child = canonicalizeBoth(entry[1], ancestors, depth + 1)
      assignSafe(result, entry[0], child.value)
      if (i > 0) out += ','
      out += `${JSON.stringify(entry[0])}:${child.text}`
    }
    return { value: result, text: `${out}}` }
  } finally {
    ancestors.delete(value)
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(nfc(value))
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidJson()
    return JSON.stringify(value)
  }
  try {
    return canonicalizeText(value, new WeakSet(), 0)
  } catch (error) {
    if (error instanceof ServiceError) throw error
    return invalidJson()
  }
}

export function canonicalJsonValue(value: unknown): JsonValue {
  if (value === null) return null
  if (typeof value === 'string') return nfc(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidJson()
    return value
  }
  try {
    return canonicalizeValue(value, new WeakSet(), 0)
  } catch (error) {
    if (error instanceof ServiceError) throw error
    return invalidJson()
  }
}

export function canonicalJsonWithText(value: unknown): CanonicalValue {
  if (value === null) return { value: null, text: 'null' }
  if (typeof value === 'string') {
    const normalized = nfc(value)
    return { value: normalized, text: JSON.stringify(normalized) }
  }
  if (typeof value === 'boolean') return { value, text: value ? 'true' : 'false' }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidJson()
    return { value, text: JSON.stringify(value) }
  }
  try {
    return canonicalizeBoth(value, new WeakSet(), 0)
  } catch (error) {
    if (error instanceof ServiceError) throw error
    return invalidJson()
  }
}
