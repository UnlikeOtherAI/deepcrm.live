import { createRequire } from 'node:module'
import type Ajv2020Type from 'ajv/dist/2020.js'
import type { ValidateFunction } from 'ajv'
import { z } from 'zod'

import { GregorianDateSchema } from './date.js'
import { instanceOf } from './json-example.js'
import { type AttributeTypeDef, type ExampleValue } from './types.js'

type JsonPrimitive = boolean | number | string | null
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
type Ajv2020Constructor = typeof Ajv2020Type

const MAX_JSON_BYTES = 65_536
const MAX_JSON_DEPTH = 100
const MAX_VALIDATORS = 100
const validators = new Map<string, ValidateFunction>()
let compilationCount = 0
let cachedAjv2020Ctor: Ajv2020Constructor | undefined
const require = createRequire(import.meta.url)

function loadAjv2020Constructor(): Ajv2020Constructor {
  if (cachedAjv2020Ctor !== undefined) return cachedAjv2020Ctor
  const loaded: unknown = require('ajv/dist/2020.js')
  if (typeof loaded === 'function') {
    cachedAjv2020Ctor = loaded as Ajv2020Constructor
    return cachedAjv2020Ctor
  }
  if (typeof loaded === 'object' && loaded !== null && 'default' in loaded) {
    const def = (loaded as { default: unknown }).default
    if (typeof def === 'function') {
      cachedAjv2020Ctor = def as Ajv2020Constructor
      return cachedAjv2020Ctor
    }
  }
  throw new Error('Failed to load Ajv2020 constructor')
}

function createDisposableAjv(): Ajv2020Type {
  const Ajv2020Ctor = loadAjv2020Constructor()
  return new Ajv2020Ctor({
    allErrors: true,
    strict: true,
    loadSchema: undefined,
    addUsedSchema: false,
  }).addFormat('date', (value: string) => GregorianDateSchema.safeParse(value).success)
}

type Inspection = { value: JsonValue; canonical: string } | { reason: string }

function isFailure(inspection: Inspection): inspection is { reason: string } {
  return 'reason' in inspection
}

function inspectJsonUnsafe(value: unknown): Inspection {
  const ancestors = new WeakSet<object>()
  const stack: Array<{ value: unknown; depth: number; leave: boolean }> = [{ value, depth: 0, leave: false }]

  while (stack.length > 0) {
    const frame = stack.pop()
    if (frame === undefined) continue
    const current = frame.value
    if (current === null || typeof current === 'string' || typeof current === 'boolean') continue
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return { reason: 'must contain only finite JSON numbers' }
      continue
    }
    if (typeof current !== 'object') return { reason: 'must be a JSON value' }
    if (frame.leave) {
      ancestors.delete(current)
      continue
    }
    if (frame.depth > MAX_JSON_DEPTH) return { reason: 'must not exceed the JSON nesting limit' }
    if (ancestors.has(current)) return { reason: 'must not contain a cycle' }
    ancestors.add(current)
    stack.push({ value: current, depth: frame.depth, leave: true })

    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        if (!Object.hasOwn(current, index)) return { reason: 'must not contain sparse arrays' }
        const descriptor = Object.getOwnPropertyDescriptor(current, String(index))
        if (descriptor === undefined || !('value' in descriptor)) return { reason: 'must not contain accessors' }
        stack.push({ value: descriptor.value, depth: frame.depth + 1, leave: false })
      }
      if (Reflect.ownKeys(current).some((key) => key !== 'length' && !/^\d+$/u.test(String(key)))) {
        return { reason: 'must not contain non-JSON array properties' }
      }
      continue
    }
    const prototype = Object.getPrototypeOf(current)
    if (prototype !== Object.prototype && prototype !== null) return { reason: 'must contain plain objects only' }
    for (const key of Reflect.ownKeys(current)) {
      if (typeof key !== 'string') return { reason: 'must not contain symbol keys' }
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
        return { reason: 'must not contain accessors or hidden properties' }
      }
      stack.push({ value: descriptor.value, depth: frame.depth + 1, leave: false })
    }
  }

  const json = value as JsonValue
  const canonical = canonicalJson(json)
  if (Buffer.byteLength(canonical, 'utf8') > MAX_JSON_BYTES) return { reason: 'must not exceed 64 KiB' }
  return { value: json, canonical }
}

function inspectJson(value: unknown): Inspection {
  try {
    return inspectJsonUnsafe(value)
  } catch {
    return { reason: 'must be a safe JSON value' }
  }
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => {
    const child = value[key]
    if (child === undefined) throw new Error('validated JSON object property is missing')
    return `${JSON.stringify(key)}:${canonicalJson(child)}`
  }).join(',')}}`
}

function validateReference(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('#')
}

function schemaHasExternalReference(schema: JsonValue): boolean {
  const schemaObjectKeys = new Set(['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas'])
  const singleSchemaKeys = new Set([
    'additionalProperties', 'unevaluatedProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else', 'items',
  ])
  const schemaArrayKeys = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
  const stack: JsonValue[] = [schema]

  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined || current === null || Array.isArray(current) || typeof current !== 'object') continue
    for (const refKey of ['$ref', '$dynamicRef', '$recursiveRef']) {
      if (Object.hasOwn(current, refKey) && !validateReference(current[refKey])) return true
    }
    if (Object.hasOwn(current, '$id') && !validateReference(current.$id)) return true
    for (const [key, child] of Object.entries(current)) {
      if (schemaObjectKeys.has(key) && child !== null && !Array.isArray(child) && typeof child === 'object') {
        for (const candidate of Object.values(child)) stack.push(candidate)
      } else if (singleSchemaKeys.has(key)) {
        stack.push(child)
      } else if (schemaArrayKeys.has(key) && Array.isArray(child)) {
        stack.push(...child)
      }
    }
  }
  return false
}

function compiledValidator(canonical: string): ValidateFunction {
  const cached = validators.get(canonical)
  if (cached !== undefined) {
    validators.delete(canonical)
    validators.set(canonical, cached)
    return cached
  }
  const clonedSchema: unknown = JSON.parse(canonical)
  if (typeof clonedSchema !== 'object' || clonedSchema === null || Array.isArray(clonedSchema)) {
    throw new Error('JSON Schema must be an object')
  }
  // Use a disposable Ajv instance per cache miss so evicted validators and
  // their code-generation scopes become GC-eligible instead of accumulating
  // inside a singleton compiler's scope.
  const validator = createDisposableAjv().compile(clonedSchema)
  compilationCount += 1
  validators.set(canonical, validator)
  if (validators.size > MAX_VALIDATORS) {
    const oldest = validators.keys().next().value
    if (oldest !== undefined) validators.delete(oldest)
  }
  return validator
}

const jsonSchema = z.unknown().superRefine((value, context) => {
  const inspected = inspectJson(value)
  if (isFailure(inspected) || inspected.value === null || Array.isArray(inspected.value) || typeof inspected.value !== 'object') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: isFailure(inspected) ? inspected.reason : 'JSON Schema must be an object',
    })
    return
  }
  try {
    if (schemaHasExternalReference(inspected.value)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'JSON Schema must not contain external references' })
      return
    }
    compiledValidator(inspected.canonical)
  } catch {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid Draft 2020-12 JSON Schema' })
  }
})

const configSchema = z.object({ schema: jsonSchema.optional() }).strict()

function jsonValueSchema(config: unknown) {
  const parsedConfig = configSchema.parse(config)
  const inspectedSchema = parsedConfig.schema === undefined ? undefined : inspectJson(parsedConfig.schema)
  const validate = inspectedSchema === undefined || isFailure(inspectedSchema)
    ? undefined
    : compiledValidator(inspectedSchema.canonical)

  return z.unknown().superRefine((value, context) => {
    const inspected = inspectJson(value)
    if (isFailure(inspected)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: inspected.reason })
      return
    }
    if (validate !== undefined && !validate(inspected.value)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'JSON Schema validation failed' })
    }
  })
}

function jsonExample(config: unknown): ExampleValue {
  const parsedConfig = configSchema.parse(config)
  if (parsedConfig.schema === undefined) return { key: 'value' }
  const inspected = inspectJson(parsedConfig.schema)
  if (isFailure(inspected)) throw new Error('JSON Schema config is not inspectable')
  const example = instanceOf(inspected.value)
  if (!compiledValidator(inspected.canonical)(example)) throw new Error('no small instance satisfies the JSON Schema')
  return example
}

export function jsonValidatorCacheStats(): { size: number; compilations: number } {
  return { size: validators.size, compilations: compilationCount }
}

export function resetJsonValidatorCacheForTests(): void {
  validators.clear()
  compilationCount = 0
}

export const json: AttributeTypeDef = {
  type: 'json',
  configSchema,
  valueSchema: jsonValueSchema,
  example: jsonExample,
  normalize: () => null,
  toSearchText: () => null,
  supportsMulti: true,
  supportsUnique: false,
  supportsIndexed: false,
  filterOps: [],
}
