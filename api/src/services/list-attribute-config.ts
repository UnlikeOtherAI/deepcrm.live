import { Prisma } from '@deepcrm/db'
import { getAttributeType } from '@deepcrm/schema-engine'
import {
  ErrorCode,
  ServiceError,
  type AttributeSpec as AttributeSpecValue,
} from '@deepcrm/schemas'

type MutableJsonObject = { [key: string]: Prisma.InputJsonValue | null }

function conflict(message: string): never {
  throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, message)
}

export function nestedJson(value: unknown): Prisma.InputJsonValue | null {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(nestedJson)
  if (typeof value === 'object') {
    const result: MutableJsonObject = {}
    for (const [key, child] of Object.entries(value)) result[key] = nestedJson(child)
    return result
  }
  throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'List attribute JSON is invalid')
}

export function jsonInput(value: unknown): MutableJsonObject {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'List attribute config is invalid')
  }
  const result: MutableJsonObject = {}
  for (const [key, child] of Object.entries(value)) result[key] = nestedJson(child)
  return result
}

export function defaultJson(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  const result = nestedJson(value)
  return result === null ? Prisma.JsonNull : result
}

export function configInput(spec: AttributeSpecValue): Prisma.InputJsonObject {
  const definition = getAttributeType(spec.type)
  const raw = Object.fromEntries(Object.entries(spec.config ?? {}).filter(([key]) => key !== 'type'))
  const config = definition.configSchema.safeParse(raw)
  if (!config.success) {
    throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'List attribute config is invalid', {
      issues: [{ path: `/attributes/${spec.slug}/config`, message: 'Invalid attribute config' }],
    })
  }
  if (spec.is_multi && !definition.supportsMulti) {
    conflict('List attribute cannot be multi-valued')
  }
  if (spec.is_unique || spec.is_indexed) {
    conflict('List entry attributes cannot be unique or indexed')
  }
  if (spec.type === 'record_reference' || spec.type === 'timestamp_system') {
    conflict('List entry attribute type is not supported')
  }
  if (spec.default_value !== undefined) {
    const values = spec.is_multi && Array.isArray(spec.default_value)
      ? spec.default_value
      : [spec.default_value]
    if (values.some((value) => !definition.valueSchema(config.data).safeParse(value).success)) {
      throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'List attribute default is invalid')
    }
  }
  return jsonInput(config.data)
}
