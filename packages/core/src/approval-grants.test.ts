import { describe, expect, it } from 'vitest'
import { GrantStore, SessionTokenStore } from './approval-grants.js'

describe('GrantStore', () => {
  it('creates, finds and expires L1 grants in memory', () => {
    let now = 1_000
    const store = new GrantStore(() => now)
    const scope = {
      roomId: '!r:example.org',
      threadRoot: '$thread',
      agentName: 'infra',
      profile: 'coolify',
    }
    const g = store.create({ id: 'g1', ...scope, ttlMs: 900_000 })
    expect(g.expiresAt).toBe(901_000)
    expect(store.find(scope)?.id).toBe('g1')
    now = 901_000
    expect(store.find(scope)).toBeUndefined()
    expect(store.getById('g1')).toBeUndefined()
  })

  it('keeps one active grant per (room, thread, agent, profile) scope', () => {
    let now = 1_000
    const store = new GrantStore(() => now)
    const scope = {
      roomId: '!r:example.org',
      threadRoot: '$thread',
      agentName: 'infra',
      profile: 'coolify',
    }
    store.create({ id: 'g1', ...scope, ttlMs: 900_000 })
    store.create({ id: 'g2', ...scope, ttlMs: 900_000 })
    expect(store.find(scope)?.id).toBe('g2')
    expect(store.getById('g1')).toBeUndefined()
    expect(store.list()).toHaveLength(1)
  })

  it('scopes grants by thread, room, agent and profile', () => {
    const store = new GrantStore(() => 1_000)
    const scope = {
      roomId: '!r:example.org',
      threadRoot: '$thread',
      agentName: 'infra',
      profile: 'coolify',
    }
    store.create({ id: 'g1', ...scope, ttlMs: 900_000 })
    expect(store.find({ ...scope, threadRoot: '$other' })).toBeUndefined()
    expect(store.find({ ...scope, roomId: '!other:example.org' })).toBeUndefined()
    expect(store.find({ ...scope, agentName: 'dev' })).toBeUndefined()
    expect(store.find({ ...scope, profile: 'oracle' })).toBeUndefined()
    expect(store.find(scope)?.id).toBe('g1')
  })

  it('revokes by id and by thread', () => {
    const store = new GrantStore(() => 1_000)
    const base = { roomId: '!r:example.org', threadRoot: '$t1', agentName: 'infra' }
    store.create({ id: 'g1', ...base, profile: 'coolify', ttlMs: 900_000 })
    store.create({ id: 'g2', ...base, profile: 'oracle', ttlMs: 900_000 })
    store.create({ id: 'g3', ...base, threadRoot: '$t2', profile: 'coolify', ttlMs: 900_000 })
    expect(store.revoke('g1')?.id).toBe('g1')
    expect(store.revoke('g1')).toBeUndefined()
    const revoked = store.revokeThread('!r:example.org', '$t1')
    expect(revoked.map((g) => g.id)).toEqual(['g2'])
    expect(store.list().map((g) => g.id)).toEqual(['g3'])
  })

  it('isolates MCP grants per server and from SSH grants with the same profile name', () => {
    const store = new GrantStore(() => 1_000)
    const base = { roomId: '!r:x', threadRoot: '$t', agentName: 'infra' }
    store.create({ id: 'ssh-coolify', ...base, profile: 'coolify', kind: 'ssh', ttlMs: 900_000 })
    store.create({ id: 'mcp-coolify', ...base, profile: 'coolify', server: 'coolify', kind: 'mcp', ttlMs: 900_000 })
    store.create({ id: 'mcp-ha', ...base, profile: 'ha', server: 'ha', kind: 'mcp', ttlMs: 900_000 })
    expect(store.find({ ...base, profile: 'coolify', kind: 'ssh' })?.id).toBe('ssh-coolify')
    expect(store.find({ ...base, profile: 'coolify', server: 'coolify', kind: 'mcp' })?.id).toBe('mcp-coolify')
    expect(store.find({ ...base, profile: 'ha', server: 'ha', kind: 'mcp' })?.id).toBe('mcp-ha')
    expect(store.find({ ...base, profile: 'ha', server: 'unknown', kind: 'mcp' })).toBeUndefined()
    expect(store.list()).toHaveLength(3)
  })

  it('tracks the receipt event id per grant', () => {
    const store = new GrantStore(() => 1_000)
    const scope = { roomId: '!r:x', threadRoot: '$t', agentName: 'infra', profile: 'coolify' }
    store.create({ id: 'g1', ...scope, ttlMs: 1_000 })
    store.setReceiptEventId('g1', '$receipt')
    expect(store.getById('g1')?.receiptEventId).toBe('$receipt')
  })

  it('drops grants on clear (daemon restart semantics)', () => {
    const store = new GrantStore()
    store.create({
      id: 'g1',
      roomId: '!r:x',
      threadRoot: '$t',
      agentName: 'infra',
      profile: 'coolify',
      ttlMs: 1_000,
    })
    store.clear()
    expect(store.list()).toEqual([])
  })
})

describe('SessionTokenStore', () => {
  it('issues opaque tokens bound to session/thread metadata and resolves them', () => {
    let now = 1_000
    let n = 0
    const store = new SessionTokenStore({
      now: () => now,
      randomToken: () => `opaque-session-${++n}`,
      ttlMs: 10_000,
    })
    const tok = store.issue({
      agentName: 'infra',
      roomId: '!r:example.org',
      threadRoot: '$thread',
      sessionKey: '$thread|$call',
    })
    expect(tok).toBe('opaque-session-1')
    expect(store.resolve(tok)).toEqual({
      agentName: 'infra',
      roomId: '!r:example.org',
      threadRoot: '$thread',
      sessionKey: '$thread|$call',
      expiresAt: 11_000,
    })
    expect(store.resolve('short')).toBeUndefined()
    expect(store.resolve('not-a-token')).toBeUndefined()
  })

  it('expires tokens and revokes by session', () => {
    let now = 1_000
    let n = 0
    const store = new SessionTokenStore({
      now: () => now,
      randomToken: () => `opaque-session-${++n}`,
      ttlMs: 1_000,
    })
    const a = store.issue({ agentName: 'infra', roomId: '!r', threadRoot: '$t', sessionKey: '$t' })
    const b = store.issue({ agentName: 'dev', roomId: '!r', threadRoot: '$t', sessionKey: '$t' })
    expect(store.revokeSession('infra', '$t')).toBe(1)
    expect(store.resolve(a)).toBeUndefined()
    expect(store.resolve(b)).toBeDefined()
    now = 2_000
    expect(store.resolve(b)).toBeUndefined()
  })

  it('revokes a single token and clears all', () => {
    let n = 0
    const store = new SessionTokenStore({ randomToken: () => `opaque-session-${++n}` })
    const a = store.issue({ agentName: 'a', roomId: '!r', threadRoot: '$t', sessionKey: '$t' })
    const b = store.issue({ agentName: 'b', roomId: '!r', threadRoot: '$t', sessionKey: '$t' })
    expect(store.revoke(a)).toBe(true)
    expect(store.resolve(a)).toBeUndefined()
    expect(store.resolve(b)).toBeDefined()
    store.clear()
    expect(store.size()).toBe(0)
  })
})
