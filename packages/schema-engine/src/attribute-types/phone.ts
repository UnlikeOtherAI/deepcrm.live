import { createRequire } from 'node:module'
import { z } from 'zod'

import { equalityFilterOps, type AttributeTypeDef } from './types.js'

type PhoneParser = typeof import('libphonenumber-js').parsePhoneNumberFromString
let cachedPhoneParser: PhoneParser | undefined
const localRequire = createRequire(import.meta.url)

function parsePhone(value: string) {
  if (cachedPhoneParser === undefined) {
    const mod = localRequire('libphonenumber-js') as { parsePhoneNumberFromString: PhoneParser }
    cachedPhoneParser = mod.parsePhoneNumberFromString
  }
  return cachedPhoneParser(value)
}

const configSchema = z.object({}).strict()
const internationalPhone = /^\+[0-9](?:[0-9\s]*[0-9])?$/u

function canonicalPhone(value: string): string {
  const trimmed = value.trim()
  if (!internationalPhone.test(trimmed)) {
    throw new Error('phone input must contain only +, international digits, and formatting whitespace')
  }
  const parsed = parsePhone(trimmed)
  if (parsed === undefined || !parsed.isValid()) throw new Error('must be a valid E.164 phone number')
  return parsed.number
}

const phoneValueSchema = z.string().transform((value, context) => {
  try {
    return canonicalPhone(value)
  } catch (error) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: error instanceof Error ? error.message : 'invalid phone' })
    return z.NEVER
  }
})

export const phone: AttributeTypeDef = {
  type: 'phone',
  configSchema,
  valueSchema: () => phoneValueSchema,
  example: () => '+442071838750',
  normalize: (value) => phoneValueSchema.parse(value),
  toSearchText: (value) => phoneValueSchema.parse(value),
  supportsMulti: true,
  supportsUnique: true,
  supportsIndexed: true,
  filterOps: equalityFilterOps,
}
