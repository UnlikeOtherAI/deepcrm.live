import { describe, expect, it } from 'vitest'

import { applyDefaultPoolParams } from '../src/client.js'

describe('applyDefaultPoolParams', () => {
  it('preserves unencoded # and ? in userinfo passwords when appending connection_limit', () => {
    expect(applyDefaultPoolParams('postgresql://user:p#ss@db.internal:5432/crm'))
      .toBe('postgresql://user:p#ss@db.internal:5432/crm?connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://user:p?a#b@db.internal:5432/crm?sslmode=require'))
      .toBe('postgresql://user:p?a#b@db.internal:5432/crm?sslmode=require&connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://user:p#ss@db.internal:5432/crm?sslmode=require#frag'))
      .toBe('postgresql://user:p#ss@db.internal:5432/crm?sslmode=require&connection_limit=10#frag')
  })

  it('keeps an explicit connection_limit and leaves non-postgres URLs untouched', () => {
    const explicit = 'postgresql://user:p#ss@db.internal:5432/crm?sslmode=require&connection_limit=4'
    expect(applyDefaultPoolParams(explicit)).toBe(explicit)
    expect(applyDefaultPoolParams('postgresql://localhost:5432/crm?'))
      .toBe('postgresql://localhost:5432/crm?connection_limit=10')
    expect(applyDefaultPoolParams('not-a-postgres-url')).toBe('not-a-postgres-url')
  })
})
