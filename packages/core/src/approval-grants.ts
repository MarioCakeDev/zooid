import type { ApprovalConfig, ApprovalGrant, SessionTokenBinding } from './approval-types.js'

export interface GrantScope {
  /** Grant namespace; absent means legacy/ssh. MCP grants are isolated from SSH. */
  kind?: 'ssh' | 'mcp'
  roomId: string
  threadRoot: string
  agentName: string
  /** SSH profile for ssh grants; MCP server name for mcp grants. */
  profile: string
  /** MCP server name (kind='mcp') so grants are isolated per server. */
  server?: string
}

export function grantScopeKey(scope: GrantScope): string {
  const kind = scope.kind ?? 'ssh'
  const subject = kind === 'mcp' ? (scope.server ?? scope.profile) : scope.profile
  return [kind, scope.roomId, scope.threadRoot, scope.agentName, subject].join('\u0000')
}

/**
 * In-memory, thread-scoped, auto-expiring L1 grants. One active grant per
 * (room, thread, agent, profile) scope; a new grant replaces the previous one.
 * Never persisted — a daemon restart loses all grants (fail closed).
 */
export class GrantStore {
  private readonly grants = new Map<string, ApprovalGrant>()
  private readonly byId = new Map<string, ApprovalGrant>()

  constructor(private readonly now: () => number = Date.now) {}

  private purgeExpired(now = this.now()): void {
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.grants.delete(key)
        this.byId.delete(grant.id)
      }
    }
  }

  create(input: {
    id: string
    kind?: 'ssh' | 'mcp'
    roomId: string
    threadRoot: string
    agentName: string
    profile: string
    server?: string
    ttlMs: number
    now?: number
  }): ApprovalGrant {
    this.purgeExpired()
    const now = input.now ?? this.now()
    const kind = input.kind ?? 'ssh'
    const scope: GrantScope = {
      kind,
      roomId: input.roomId,
      threadRoot: input.threadRoot,
      agentName: input.agentName,
      profile: input.profile,
      ...(input.server !== undefined ? { server: input.server } : {}),
    }
    const key = grantScopeKey(scope)
    const previous = this.grants.get(key)
    if (previous) {
      this.grants.delete(key)
      this.byId.delete(previous.id)
    }
    const grant: ApprovalGrant = {
      id: input.id,
      kind,
      roomId: input.roomId,
      threadRoot: input.threadRoot,
      agentName: input.agentName,
      profile: input.profile,
      ...(input.server !== undefined ? { server: input.server } : {}),
      createdAt: now,
      expiresAt: now + input.ttlMs,
    }
    if (input.ttlMs > 0) {
      this.grants.set(key, grant)
      this.byId.set(grant.id, grant)
    }
    return { ...grant }
  }

  find(scope: GrantScope): ApprovalGrant | undefined {
    this.purgeExpired()
    const key = grantScopeKey(scope)
    const grant = this.grants.get(key)
    return grant ? { ...grant } : undefined
  }

  getById(id: string): ApprovalGrant | undefined {
    this.purgeExpired()
    const grant = this.byId.get(id)
    return grant ? { ...grant } : undefined
  }

  setReceiptEventId(id: string, receiptEventId: string): void {
    this.purgeExpired()
    const grant = this.byId.get(id)
    if (!grant) return
    grant.receiptEventId = receiptEventId
    this.grants.set(grantScopeKey(grant), grant)
  }

  revoke(id: string): ApprovalGrant | undefined {
    this.purgeExpired()
    const grant = this.byId.get(id)
    if (!grant) return undefined
    this.byId.delete(id)
    const key = grantScopeKey(grant)
    if (this.grants.get(key)?.id === id) this.grants.delete(key)
    return { ...grant }
  }

  revokeThread(roomId: string, threadRoot: string): ApprovalGrant[] {
    this.purgeExpired()
    const revoked: ApprovalGrant[] = []
    for (const [key, grant] of [...this.grants]) {
      if (grant.roomId === roomId && grant.threadRoot === threadRoot) {
        this.grants.delete(key)
        this.byId.delete(grant.id)
        revoked.push({ ...grant })
      }
    }
    return revoked
  }

  list(): ApprovalGrant[] {
    this.purgeExpired()
    return [...this.grants.values()].map((grant) => ({ ...grant }))
  }

  clear(): void {
    this.grants.clear()
    this.byId.clear()
  }
}

/**
 * Opaque per-session tokens minted by the daemon for the remote SSH broker
 * MCP server. They map a bearer token back to the Matrix room/thread/agent
 * binding; never persisted, revoked when the session ends, expire on their own.
 */
export class SessionTokenStore {
  private readonly tokens = new Map<string, SessionTokenBinding>()

  constructor(
    private readonly opts: {
      now?: () => number
      randomToken?: () => string
      ttlMs?: number
    } = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }

  private ttlMs(): number {
    return this.opts.ttlMs ?? 24 * 60 * 60 * 1000
  }

  private purgeExpired(): void {
    const now = this.now()
    for (const [tok, binding] of this.tokens) {
      if (binding.expiresAt !== undefined && binding.expiresAt <= now) {
        this.tokens.delete(tok)
      }
    }
  }

  issue(input: Omit<SessionTokenBinding, 'expiresAt'> & { expiresAt?: number }): string {
    this.purgeExpired()
    const tok = this.opts.randomToken
      ? this.opts.randomToken()
      : (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`) +
        (globalThis.crypto?.randomUUID?.() ?? '')
    const expiresAt = input.expiresAt ?? this.now() + this.ttlMs()
    this.tokens.set(tok, {
      agentName: input.agentName,
      roomId: input.roomId,
      threadRoot: input.threadRoot,
      sessionKey: input.sessionKey,
      ...(input.sshBroker !== undefined ? { sshBroker: input.sshBroker } : {}),
      ...(input.mcpServers !== undefined ? { mcpServers: [...input.mcpServers] } : {}),
      expiresAt,
    })
    return tok
  }

  resolve(candidate: string): SessionTokenBinding | undefined {
    if (typeof candidate !== 'string' || candidate.length < 8) return undefined
    this.purgeExpired()
    const binding = this.tokens.get(candidate)
    if (!binding) return undefined
    return {
      ...binding,
      ...(binding.mcpServers !== undefined ? { mcpServers: [...binding.mcpServers] } : {}),
    }
  }

  revoke(candidate: string): boolean {
    return this.tokens.delete(candidate)
  }

  revokeSession(agentName: string, sessionKey: string): number {
    let revoked = 0
    for (const [tok, binding] of [...this.tokens]) {
      if (binding.agentName === agentName && binding.sessionKey === sessionKey) {
        this.tokens.delete(tok)
        revoked++
      }
    }
    return revoked
  }

  size(): number {
    this.purgeExpired()
    return this.tokens.size
  }

  clear(): void {
    this.tokens.clear()
  }
}

export function resolveApprovalConfig(input: Partial<ApprovalConfig> | undefined): ApprovalConfig {
  return {
    owners: input?.owners ?? [],
    ...(input?.broker_url !== undefined ? { broker_url: input.broker_url } : {}),
    broker_name: input?.broker_name ?? 'ssh',
    broker_agents: input?.broker_agents ?? [],
    grant_ttl_seconds: input?.grant_ttl_seconds ?? 900,
    prompt_timeout_seconds: input?.prompt_timeout_seconds ?? 120,
    profiles: input?.profiles ?? {},
    agents: input?.agents ?? {},
    ...(input?.mcp !== undefined
      ? {
          mcp: {
            ...(input.mcp.broker_url !== undefined ? { broker_url: input.mcp.broker_url } : {}),
            agents: Object.fromEntries(
              Object.entries(input.mcp.agents ?? {}).map(([name, servers]) => [name, [...servers]]),
            ),
          },
        }
      : {}),
  }
}
