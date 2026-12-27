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

  it('handles path-less URLs, @/query slashes, IPv6, multi-host, and unix socket URIs', () => {
    expect(applyDefaultPoolParams('postgresql://user:p?ss@host:5432'))
      .toBe('postgresql://user:p?ss@host:5432?connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://user:p?ss@host:5432?sslmode=require'))
      .toBe('postgresql://user:p?ss@host:5432?sslmode=require&connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://user:p@ss@host:5432?app=a@b'))
      .toBe('postgresql://user:p@ss@host:5432?app=a@b&connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://user:p?s#s@host:5432#frag'))
      .toBe('postgresql://user:p?s#s@host:5432?connection_limit=10#frag')
    expect(applyDefaultPoolParams('postgresql://user:p?ss@[::1]:5432?sslmode=require'))
      .toBe('postgresql://user:p?ss@[::1]:5432?sslmode=require&connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://user:p?ss@host1:5432,host2:5432?sslmode=require'))
      .toBe('postgresql://user:p?ss@host1:5432,host2:5432?sslmode=require&connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://user:p?ss@host:5432?sslrootcert=/etc/ssl/ca.pem'))
      .toBe('postgresql://user:p?ss@host:5432?sslrootcert=/etc/ssl/ca.pem&connection_limit=10')
    expect(applyDefaultPoolParams('postgresql://host:5432?app=a@b'))
      .toBe('postgresql://host:5432?app=a@b&connection_limit=10')
    expect(applyDefaultPoolParams('postgresql:///mydb'))
      .toBe('postgresql:///mydb?connection_limit=10')
  })

  it('keeps an explicit connection_limit and leaves non-postgres URLs untouched', () => {
    const explicit = 'postgresql://user:p#ss@db.internal:5432/crm?sslmode=require&connection_limit=4'
    expect(applyDefaultPoolParams(explicit)).toBe(explicit)
    expect(applyDefaultPoolParams('postgresql://localhost:5432/crm?'))
      .toBe('postgresql://localhost:5432/crm?connection_limit=10')
    expect(applyDefaultPoolParams('not-a-postgres-url')).toBe('not-a-postgres-url')
  })
})
