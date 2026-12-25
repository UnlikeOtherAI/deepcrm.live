import { createHash } from 'node:crypto'
import { canonicalJson, tenantWhere, type Db } from '@deepcrm/db'
import {
  Candidate,
  ErrorCode,
  RecordOut as RecordOutSchema,
  requireOnBehalfOf,
  ServiceError,
  type ActorContext,
} from '@deepcrm/schemas'

import type { PresentedDuplicates } from './record-results.js'

export type RecordServiceResult = {
  record: ReturnType<typeof RecordOutSchema.parse>
  created: boolean
  changed: boolean
  duplicates?: PresentedDuplicates
}

export type Reservation =
  | { kind: 'none' }
  | { kind: 'replay'; result: RecordServiceResult }
  | { kind: 'reserved'; id: string }

type IdempotencyTx = Pick<Db, 'idempotencyReplay'> & {
  $queryRaw: <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function replayResult(value: unknown): RecordServiceResult {
  if (!isObject(value)) throw new ServiceError(ErrorCode.INTERNAL, 'Stored replay result is invalid')
  const record = value['record']
  if (
    !isObject(record)
    || typeof value['created'] !== 'boolean'
    || typeof value['changed'] !== 'boolean'
  ) {
    throw new ServiceError(ErrorCode.INTERNAL, 'Stored replay result is invalid')
  }
  const duplicates = value['duplicates'] === undefined
    ? undefined
    : Candidate.array().parse(value['duplicates'])
  const recordOut = RecordOutSchema.parse(record)
  return {
    record: recordOut,
    created: value['created'],
    changed: value['changed'],
    ...(duplicates === undefined ? {} : { duplicates }),
  }
}

export function argumentHash(args: Record<string, unknown>): string {
  try {
    return createHash('sha256').update(canonicalJson(args), 'utf8').digest('hex')
  } catch {
    throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Record arguments are invalid', {
      issues: [{ path: '', message: 'Arguments must be valid JSON' }],
    })
  }
}

function idempotencyLock(ctx: ActorContext, tool: string, key: string): string {
  return [ctx.tenant.teamId, requireOnBehalfOf(ctx).uoaUserId, tool, key].join(':')
}

export async function reserveIdempotency(
  tx: IdempotencyTx,
  ctx: ActorContext,
  descriptor: { tool: string; idempotencyKey: string | undefined },
  hash: string,
): Promise<Reservation> {
  const key = descriptor.idempotencyKey
  if (key === undefined) return { kind: 'none' }
  const locks = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(6::integer, hashtext(${idempotencyLock(ctx, descriptor.tool, key)})) AS locked
  `
  if (locks[0]?.locked !== true) {
    throw new ServiceError(ErrorCode.IDEMPOTENCY_IN_PROGRESS, 'Idempotent operation is in progress')
  }
  const existing = await tx.idempotencyReplay.findFirst({
    where: {
      ...tenantWhere(ctx.tenant),
      principalUserId: requireOnBehalfOf(ctx).uoaUserId,
      tool: descriptor.tool,
      key,
    },
  })
  if (existing !== null) {
    if (existing.argumentsHash !== hash) {
      throw new ServiceError(ErrorCode.IDEMPOTENCY_MISMATCH, 'Idempotency key arguments do not match')
    }
    if (existing.result === null) {
      throw new ServiceError(ErrorCode.IDEMPOTENCY_IN_PROGRESS, 'Idempotent operation is in progress')
    }
    return { kind: 'replay', result: replayResult(existing.result) }
  }
  const created = await tx.idempotencyReplay.create({
    data: {
      ...tenantWhere(ctx.tenant),
      principalUserId: requireOnBehalfOf(ctx).uoaUserId,
      tool: descriptor.tool,
      key,
      argumentsHash: hash,
    },
    select: { id: true },
  })
  return { kind: 'reserved', id: created.id }
}

export async function storeIdempotencyReplay(
  tx: IdempotencyTx,
  ctx: ActorContext,
  reservation: Reservation,
  result: RecordServiceResult,
): Promise<void> {
  if (reservation.kind !== 'reserved') return
  const updated = await tx.idempotencyReplay.updateMany({
    where: {
      ...tenantWhere(ctx.tenant),
      id: reservation.id,
    },
    data: { result },
  })
  if (updated.count !== 1) throw new ServiceError(ErrorCode.INTERNAL, 'Idempotency result was not stored')
}
