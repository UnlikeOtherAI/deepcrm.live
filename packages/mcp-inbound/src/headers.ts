const BEARER_REGEX = /^Bearer\s+(\S+)$/i

export type InboundHeaders = {
  bearer?: string
  delegation?: string
  appContext?: string
  nessieContext?: string
}

function singleHeader(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') return value[0].trim()
  return undefined
}

export function readInboundHeaders(headers: Record<string, unknown>): InboundHeaders {
  let authorization: string | undefined
  let delegation: string | undefined
  let appContext: string | undefined
  let nessieContext: string | undefined

  for (const name in headers) {
    if (!Object.prototype.hasOwnProperty.call(headers, name)) continue
    const lower = name.toLowerCase()
    if (lower === 'authorization') {
      const value = singleHeader(headers[name])
      if (value !== undefined) authorization = value
    } else if (lower === 'x-uoa-delegation') {
      const value = singleHeader(headers[name])
      if (value !== undefined) delegation = value
    } else if (lower === 'x-app-context') {
      const value = singleHeader(headers[name])
      if (value !== undefined) appContext = value
    } else if (lower === 'x-nessie-context') {
      const value = singleHeader(headers[name])
      if (value !== undefined) nessieContext = value
    }
  }

  const bearerMatch = authorization === undefined ? null : BEARER_REGEX.exec(authorization)
  return {
    bearer: bearerMatch === null ? undefined : bearerMatch[1],
    delegation,
    appContext,
    nessieContext,
  }
}
