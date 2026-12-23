import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { GrantStore, SessionTokenStore } from './approval-grants.js'
import { classifyGateAction, resolveApprovalPosture } from './approval-policy.js'
import { APPROVAL_PROMPT_ACTION_LIMIT_CHARS } from './approval-types.js'
import type {
  ApprovalAuditRecord,
  ApprovalConfig,
  ApprovalGateHooks,
  ApprovalGateOptions,
  ApprovalGrant,
  ApprovalGrantAuditRecord,
  ApprovalPromptRequest,
  AuthorizeRequest,
  Classification,
  GateDecision,
  GatePromptAnswer,
  SessionTokenBinding,
} from './approval-types.js'

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function actionSummary(action: {
  tool: string
  command?: string
  remotePath?: string
  bytes?: number
  overwrite?: boolean
  sessionName?: string
}): string {
  if (action.command !== undefined) return action.command
  if (action.remotePath !== undefined) {
    const extra: string[] = []
    if (action.bytes !== undefined) extra.push(`${action.bytes} bytes`)
    if (action.overwrite !== undefined) extra.push(action.overwrite ? 'overwrite' : 'no-overwrite')
    return `${action.tool} ${action.remotePath}${extra.length ? ` (${extra.join(', ')})` : ''}`
  }
  if (action.sessionName) return `${action.tool} ${action.sessionName}`
  return action.tool
}

/**
 * Daemon-resident approval gate. It owns classification policy, session-token
 * bindings, the in-memory grant store and the audit trail. Matrix prompt
 * delivery is supplied through hooks by the Matrix transport; the broker only
 * sees the allow/deny answer. Every failure path denies.
 */
export class ApprovalGate {
  readonly config: ApprovalConfig
  readonly grants: GrantStore
  private readonly sessions: SessionTokenStore
  private hooks: ApprovalGateHooks | null = null
  private readonly owners: Set<string>
  private readonly classifyShell: ApprovalGateOptions['classifyShell']
  private readonly auditSink: (record: ApprovalAuditRecord | ApprovalGrantAuditRecord) => void
  private readonly now: () => number
  private readonly uuid: () => string

  constructor(opts: ApprovalGateOptions) {
    this.config = opts.config
    this.classifyShell = opts.classifyShell
    this.owners = new Set(opts.config.owners)
    this.now = opts.now ?? Date.now
    this.uuid = opts.randomUUID ?? randomUUID
    this.auditSink = opts.audit ?? ((record) => console.log(JSON.stringify(record)))
    const randomToken =
      opts.randomToken ?? (() => randomBytes(32).toString('base64url'))
    this.sessions = new SessionTokenStore({
      now: this.now,
      randomToken,
      ttlMs: opts.sessionTokenTtlMs ?? 24 * 60 * 60 * 1000,
    })
    this.grants = new GrantStore(this.now)
  }

  attachHooks(hooks: ApprovalGateHooks): void {
    this.hooks = hooks
  }

  isOwner(userId: string | undefined | null): boolean {
    return typeof userId === 'string' && this.owners.has(userId)
  }

  issueSessionToken(input: Omit<SessionTokenBinding, 'expiresAt'>): string {
    return this.sessions.issue(input)
  }

  revokeSessionTokens(agentName: string, sessionKey: string): number {
    return this.sessions.revokeSession(agentName, sessionKey)
  }

  sessionTokenCount(): number {
    return this.sessions.size()
  }

  async authorize(raw: AuthorizeRequest): Promise<GateDecision> {
    const startedAt = this.now()
    const requestId =
      typeof raw.request_id === 'string' && raw.request_id.trim().length > 0
        ? raw.request_id.trim().slice(0, 200)
        : this.uuid()
    const tool = asOptionalString(raw.tool)
    const profile = asOptionalString(raw.profile)
    const sessionToken = asOptionalString(raw.session_token)

    const invalid = (reason: string): GateDecision => {
      this.audit({
        event: 'approval.audit',
        ts: new Date(this.now()).toISOString(),
        request_id: requestId,
        decision: 'deny',
        code: 'INVALID_REQUEST',
        source: 'fail-closed',
        tool: tool ?? '(missing)',
        profile: profile ?? '(missing)',
        reason,
        duration_ms: this.now() - startedAt,
      })
      return {
        decision: 'deny',
        code: 'INVALID_REQUEST',
        reason,
        tier: 'unknown',
        rule: 'invalid-request',
        request_id: requestId,
      }
    }

    if (!tool || !profile) return invalid('tool and profile are required')
    if (!sessionToken) return invalid('session_token is required')
    const optionalFields: Array<[string, unknown, 'string' | 'number' | 'boolean']> = [
      ['command', raw.command, 'string'],
      ['remote_path', raw.remote_path, 'string'],
      ['sha256', raw.sha256, 'string'],
      ['session_name', raw.session_name, 'string'],
      ['session_type', raw.session_type, 'string'],
      ['bytes', raw.bytes, 'number'],
      ['mode', raw.mode, 'number'],
      ['overwrite', raw.overwrite, 'boolean'],
    ]
    for (const [name, value, expected] of optionalFields) {
      if (value === undefined) continue
      if (typeof value !== expected || (expected === 'number' && !Number.isFinite(value as number))) {
        return invalid(`${name} must be a ${expected}`)
      }
    }

    const binding = this.sessions.resolve(sessionToken)
    if (!binding) {
      this.audit({
        event: 'approval.audit',
        ts: new Date(this.now()).toISOString(),
        request_id: requestId,
        decision: 'deny',
        code: 'UNAUTHENTICATED_SESSION',
        source: 'fail-closed',
        tool,
        profile,
        reason: 'unknown, expired or revoked session token',
        duration_ms: this.now() - startedAt,
      })
      return {
        decision: 'deny',
        code: 'UNAUTHENTICATED_SESSION',
        reason: 'unknown, expired or revoked session token',
        tier: 'unknown',
        rule: 'session-token',
        request_id: requestId,
      }
    }

    const action = {
      tool,
      profile,
      command: asOptionalString(raw.command),
      remotePath: asOptionalString(raw.remote_path),
      bytes: typeof raw.bytes === 'number' ? raw.bytes : undefined,
      sha256: asOptionalString(raw.sha256),
      overwrite: typeof raw.overwrite === 'boolean' ? raw.overwrite : undefined,
      mode: typeof raw.mode === 'number' ? raw.mode : undefined,
      sessionName: asOptionalString(raw.session_name),
      sessionType: asOptionalString(raw.session_type),
    }
    const policy = resolveApprovalPosture(this.config, binding.agentName, profile)
    const commandTooLong =
      action.command !== undefined && action.command.length > APPROVAL_PROMPT_ACTION_LIMIT_CHARS
    const classification: Classification = commandTooLong
      ? {
          tier: 'unknown',
          decision: 'prompt',
          rule: 'unknown:command-too-long',
          reason: `command exceeds the ${APPROVAL_PROMPT_ACTION_LIMIT_CHARS}-character approval prompt limit and cannot be displayed in full`,
          denied: false,
          unclassified: true,
        }
      : classifyGateAction(action, policy, (command, opts) => this.classifyShell(command, opts))
    const summary = actionSummary(action)
    const brokerName = this.config.broker_name || 'ssh'
    const promptExpiresAt = this.now() + this.config.prompt_timeout_seconds * 1000
    const makePrompt = (tier: 'L1' | 'L2' | 'unknown'): ApprovalPromptRequest => ({
      id: this.uuid(),
      tier,
      tool,
      brokerName,
      profile,
      agentName: binding.agentName,
      roomId: binding.roomId,
      threadRoot: binding.threadRoot,
      ...(action.command !== undefined ? { command: action.command } : {}),
      action: summary,
      rule: classification.rule,
      reason: classification.reason,
      grantTtlMs: this.config.grant_ttl_seconds * 1000,
      expiresAt: promptExpiresAt,
    })

    const auditBase = {
      event: 'approval.audit' as const,
      ts: new Date(this.now()).toISOString(),
      request_id: requestId,
      tool,
      profile,
      agent: binding.agentName,
      room_id: binding.roomId,
      thread_root: binding.threadRoot,
      ...(action.command !== undefined
        ? { command: action.command, command_sha256: sha256Hex(action.command) }
        : {}),
      ...(action.command === undefined ? { action: summary } : {}),
      duration_ms: 0,
    }

    const finalize = (
      decision: GateDecision,
      source: ApprovalAuditRecord['source'],
      record: Partial<ApprovalAuditRecord> = {},
    ): GateDecision => {
      this.audit({
        ...auditBase,
        decision: decision.decision,
        code: decision.code,
        source,
        tier: decision.tier,
        rule: decision.rule,
        reason: decision.reason,
        ...(decision.grant_id ? { grant_id: decision.grant_id } : {}),
        ...(decision.grant_expires_at ? { grant_expires_at: decision.grant_expires_at } : {}),
        ...record,
        duration_ms: this.now() - startedAt,
      })
      return { ...decision, classification, request_id: requestId }
    }

    // Commands over the Matrix prompt display cap are refused before any
    // prompt: the owner must never approve a command whose tail is hidden.
    if (commandTooLong) {
      await this.safeHardDeny(makePrompt('unknown'), classification)
      return finalize(
        {
          decision: 'deny',
          code: 'COMMAND_TOO_LONG',
          reason: classification.reason,
          tier: 'unknown',
          rule: classification.rule,
          classification,
        },
        'fail-closed',
      )
    }

    // No-prompt policy denials (hard-deny list / read-command contract).
    if (classification.decision === 'deny') {
      const decision: GateDecision = {
        decision: 'deny',
        code: 'POLICY_DENIED',
        reason: `${classification.rule}: ${classification.reason}`,
        tier: classification.tier,
        rule: classification.rule,
        classification,
        request_id: requestId,
      }
      const tier = classification.tier === 'unknown' ? 'unknown' : 'L2'
      await this.safeHardDeny(makePrompt(tier), classification)
      return finalize(decision, 'hard-deny')
    }

    // L0: auto-allow, audit only.
    if (classification.tier === 'L0') {
      return finalize(
        {
          decision: 'allow',
          code: 'ALLOWED',
          reason: classification.reason,
          tier: 'L0',
          rule: classification.rule,
          classification,
        },
        'l0',
      )
    }

    // L1: an active grant for this (room, thread, agent, profile) auto-allows.
    if (classification.tier === 'L1') {
      const grant = this.grants.find({
        roomId: binding.roomId,
        threadRoot: binding.threadRoot,
        agentName: binding.agentName,
        profile,
      })
      if (grant) {
        return finalize(
          {
            decision: 'allow',
            code: 'ALLOWED',
            reason: `${classification.reason} (active L1 grant ${grant.id})`,
            tier: 'L1',
            rule: classification.rule,
            grant_id: grant.id,
            grant_expires_at: new Date(grant.expiresAt).toISOString(),
            classification,
          },
          'grant',
        )
      }
    }

    // L1 / L2 / unknown require an owner decision in the session thread.
    const promptTier = classification.tier as 'L1' | 'L2' | 'unknown'
    const prompt = makePrompt(promptTier)
    if (!this.hooks) {
      return finalize(
        {
          decision: 'deny',
          code: 'GATE_UNAVAILABLE',
          reason: 'approval prompt transport is not attached',
          tier: classification.tier,
          rule: classification.rule,
        },
        'fail-closed',
      )
    }
    const answer = await this.askPrompt(prompt, promptTier)
    if (answer === 'timeout') {
      await this.safeOutcome(prompt, 'timeout')
      return finalize(
        {
          decision: 'deny',
          code: 'APPROVAL_TIMEOUT',
          reason: 'owner did not answer before the approval prompt timed out',
          tier: classification.tier,
          rule: classification.rule,
        },
        'timeout',
      )
    }
    if (answer === 'deny' || answer === 'error') {
      await this.safeOutcome(prompt, 'deny')
      return finalize(
        {
          decision: 'deny',
          code: 'APPROVAL_DENIED',
          reason: answer === 'error' ? 'approval prompt failed; failing closed' : 'owner denied the request',
          tier: classification.tier,
          rule: classification.rule,
        },
        answer === 'error' ? 'fail-closed' : 'prompt',
      )
    }
    if (answer === 'grant') {
      if (classification.tier !== 'L1') {
        // A grant answer is only valid for L1. Anything else is a protocol
        // error and fails closed.
        await this.safeOutcome(prompt, 'deny')
        return finalize(
          {
            decision: 'deny',
            code: 'INVALID_GRANT',
            reason: 'a reusable grant is only valid for L1 mutations',
            tier: classification.tier,
            rule: classification.rule,
          },
          'fail-closed',
        )
      }
      const grant = this.grants.create({
        id: this.uuid(),
        roomId: binding.roomId,
        threadRoot: binding.threadRoot,
        agentName: binding.agentName,
        profile,
        ttlMs: this.config.grant_ttl_seconds * 1000,
        now: this.now(),
      })
      this.auditGrant('created', grant)
      if (this.hooks.postGrantReceipt) {
        try {
          const receiptEventId = await this.hooks.postGrantReceipt(grant, brokerName)
          if (receiptEventId) this.grants.setReceiptEventId(grant.id, receiptEventId)
        } catch (err) {
          console.warn('[approval-gate] grant receipt post failed:', err)
        }
      }
      return finalize(
        {
          decision: 'allow',
          code: 'ALLOWED',
          reason: `${classification.reason} (granted L1 for ${Math.max(0, Math.round((grant.expiresAt - this.now()) / 1000))}s)`,
          tier: 'L1',
          rule: classification.rule,
          grant_id: grant.id,
          grant_expires_at: new Date(grant.expiresAt).toISOString(),
          classification,
        },
        'prompt',
        { grant_id: grant.id, grant_expires_at: new Date(grant.expiresAt).toISOString() },
      )
    }
    // allow-once
    await this.safeOutcome(prompt, 'allow-once')
    return finalize(
      {
        decision: 'allow',
        code: 'ALLOWED',
        reason: `${classification.reason} (owner approved once)`,
        tier: classification.tier,
        rule: classification.rule,
        classification,
      },
      'prompt',
    )
  }

  private async askPrompt(
    prompt: ApprovalPromptRequest,
    tier: 'L1' | 'L2' | 'unknown',
  ): Promise<GatePromptAnswer | 'error'> {
    const hooks = this.hooks
    if (!hooks) return 'error'
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutMs = Math.max(1, Math.round(this.config.prompt_timeout_seconds * 1000))
    const promptPromise = Promise.resolve()
      .then(() => hooks.prompt(prompt))
      .catch((err) => {
        console.warn('[approval-gate] prompt delivery failed:', err)
        return 'error' as const
      })
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
      timer.unref?.()
    })
    let answer: GatePromptAnswer | 'error'
    try {
      answer = await Promise.race([promptPromise, timeoutPromise])
    } catch {
      answer = 'error'
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (answer === 'timeout' || answer === 'error') {
      try {
        hooks.cancelPrompt?.(prompt.id)
      } catch {
        // ignore cleanup failure
      }
    }
    if (answer === 'grant' && tier !== 'L1') {
      // The prompter should never offer grant outside L1; still fail closed.
      return 'error'
    }
    if (answer !== 'allow-once' && answer !== 'grant' && answer !== 'deny' && answer !== 'timeout' && answer !== 'error') {
      return 'error'
    }
    return answer
  }

  private async safeOutcome(
    prompt: ApprovalPromptRequest,
    outcome: 'allow-once' | 'deny' | 'timeout',
  ): Promise<void> {
    try {
      await this.hooks?.postOutcome?.({ request: prompt, outcome })
    } catch (err) {
      console.warn('[approval-gate] outcome notice failed:', err)
    }
  }

  private async safeHardDeny(
    prompt: ApprovalPromptRequest,
    classification: Classification,
  ): Promise<void> {
    try {
      await this.hooks?.postHardDeny?.(prompt, classification)
    } catch (err) {
      console.warn('[approval-gate] hard-deny notice failed:', err)
    }
  }

  async revokeGrantByReceipt(receiptEventId: string, by: string): Promise<boolean> {
    if (!this.isOwner(by)) return false
    const found = this.grants.list().find((grant) => grant.receiptEventId === receiptEventId)
    if (!found) return false
    const revoked = this.grants.revoke(found.id)
    if (!revoked) return false
    this.auditGrant('revoked', revoked, by)
    try {
      await this.hooks?.postGrantRevoked?.(revoked, by)
    } catch (err) {
      console.warn('[approval-gate] grant revocation notice failed:', err)
    }
    return true
  }

  async revokeGrantsInThread(
    roomId: string,
    threadRoot: string,
    by: string,
  ): Promise<ApprovalGrant[]> {
    if (!this.isOwner(by)) return []
    const revoked = this.grants.revokeThread(roomId, threadRoot)
    for (const grant of revoked) {
      this.auditGrant('revoked', grant, by)
      try {
        await this.hooks?.postGrantRevoked?.(grant, by)
      } catch (err) {
        console.warn('[approval-gate] grant revocation notice failed:', err)
      }
    }
    return revoked
  }

  private audit(record: ApprovalAuditRecord | ApprovalGrantAuditRecord): void {
    try {
      this.auditSink(record)
    } catch (err) {
      console.warn('[approval-gate] audit sink failed:', err)
    }
  }

  private auditGrant(action: 'created' | 'revoked', grant: ApprovalGrant, by?: string): void {
    this.audit({
      event: 'approval.grant',
      ts: new Date(this.now()).toISOString(),
      action,
      grant_id: grant.id,
      profile: grant.profile,
      agent: grant.agentName,
      room_id: grant.roomId,
      thread_root: grant.threadRoot,
      expires_at: new Date(grant.expiresAt).toISOString(),
      ...(by ? { by } : {}),
    })
  }
}
