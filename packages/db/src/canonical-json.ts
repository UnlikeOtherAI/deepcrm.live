const NON_ASCII = /[^\x00-\x7f]/

function nfc(value: string): string {
  return NON_ASCII.test(value) ? value.normalize('NFC') : value
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonical(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(nfc(value))
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return JSON.stringify(value)
  if (Array.isArray(value)) {
    let out = '['
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ','
      out += canonical(value[i])
    }
    return `${out}]`
  }
  if (isJsonObject(value)) {
    const keys = Object.keys(value).sort()
    let out = '{'
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]
      if (key === undefined) continue
      if (i > 0) out += ','
      out += `${JSON.stringify(nfc(key))}:${canonical(value[key])}`
    }
    return `${out}}`
  }
  throw new Error('canonicalJson accepts JSON values only')
}

export function canonicalJson(value: unknown): string {
  return canonical(value)
}
