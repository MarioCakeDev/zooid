import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { GrantStore, SessionTokenStore } from './approval-grants.js'
import { classifyGateAction, resolveApprovalPosture } from './approval-policy.js'
import {
  MCP_AUDIT_ARGS_MAX_CHARS,
  boundText,
  classifyMcpAction,
  validateMcpArguments,
} from './mcp-policy.js'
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
  SessionValidationResult,
} from './approval-types.js'

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

const MCP_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function validMcpToolName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.trim().length === 0 || value.length > 256) return undefined
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined
  return value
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
  private readonly mcpAgents: Map<string, ReadonlySet<string>>

  constructor(opts: ApprovalGateOptions) {
    this.config = opts.config
    this.classifyShell = opts.classifyShell
    this.owners = new Set(opts.config.owners)
    this.mcpAgents = new Map(
      Object.entries(opts.config.mcp?.agents ?? {}).map(([name, servers]) => [
        name,
        new Set(servers),
      ]),
    )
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

  /** True when the configured per-agent MCP allowlist includes this server. */
  isMcpServerAllowed(agentName: string, server: string): boolean {
    return this.mcpAgents.get(agentName)?.has(server) === true
  }

  /**
   * Validate a session bearer for broker requests that need authentication
   * without a policy decision (e.g. MCP tools/list + initialize). When server
   * is supplied, the agent's MCP allowlist must include it. Fail closed.
   */
  validateSession(raw: unknown): SessionValidationResult {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'INVALID_REQUEST', reason: 'validation body must be a JSON object' }
    }
    const body = raw as Record<string, unknown>
    const cred = asOptionalString(body.session_token)
    if (!cred) {
      return { ok: false, code: 'INVALID_REQUEST', reason: 'session_token is required' }
    }
    const binding = this.sessions.resolve(cred)
    if (!binding) {
      return {
        ok: false,
        code: 'UNAUTHENTICATED_SESSION',
        reason: 'unknown, expired or revoked session token',
      }
    }
    const serverRaw = body.server
    if (serverRaw === undefined) {
      return { ok: true, agent: binding.agentName }
    }
    if (typeof serverRaw !== 'string' || !MCP_SERVER_NAME_RE.test(serverRaw)) {
      return { ok: false, code: 'INVALID_REQUEST', reason: 'server must be a valid MCP server name' }
    }
    if (
      !this.isMcpServerAllowed(binding.agentName, serverRaw) ||
      (binding.mcpServers !== undefined && !binding.mcpServers.includes(serverRaw))
    ) {
      return {
        ok: false,
        code: 'MCP_SERVER_NOT_ALLOWED',
        reason: `agent "${binding.agentName}" is not allowlisted for MCP server "${serverRaw}"`,
      }
    }
    return { ok: true, agent: binding.agentName, server: serverRaw }
  }

  private async authorizeMcp(raw: AuthorizeRequest, startedAt: number): Promise<GateDecision> {
    const requestId =
      typeof raw.request_id === 'string' && raw.request_id.trim().length > 0
        ? raw.request_id.trim().slice(0, 200)
        : this.uuid()
    const sessCred = asOptionalString(raw.session_token)
    const serverRaw = asOptionalString(raw.server)
    const server =
      serverRaw !== undefined && MCP_SERVER_NAME_RE.test(serverRaw) ? serverRaw : undefined
    const tool = validMcpToolName(raw.tool)
    const toolAuditLabel =
      tool ?? (typeof raw.tool === 'string' && raw.tool.trim().length > 0 ? raw.tool.slice(0, 256) : '(missing)')

    const rawArgsInfo =
      raw.arguments !== undefined ? validateMcpArguments(raw.arguments) : undefined
    const argsAudit =
      rawArgsInfo && typeof rawArgsInfo.pretty === 'string'
        ? boundText(rawArgsInfo.pretty, MCP_AUDIT_ARGS_MAX_CHARS)
        : undefined
    const argsHash =
      rawArgsInfo && typeof rawArgsInfo.sha256 === 'string' ? rawArgsInfo.sha256 : undefined

    const emit = (
      decision: 'allow' | 'deny',
      code: string,
      source: ApprovalAuditRecord['source'],
      fields: {
        tier?: ApprovalAuditRecord['tier']
        rule?: string
        reason?: string
        agent?: string
        room_id?: string
        thread_root?: string
        grant_id?: string
        grant_expires_at?: string
        server?: string
        tool?: string
        args?: string
        args_sha256?: string
      },
    ): void => {
      this.audit({
        event: 'approval.audit',
        ts: new Date(this.now()).toISOString(),
        request_id: requestId,
        kind: 'mcp',
        server: fields.server ?? server ?? '(invalid)',
        tool: fields.tool ?? toolAuditLabel,
        ...(fields.args !== undefined ? { args: fields.args } : argsAudit !== undefined ? { args: argsAudit } : {}),
        ...(fields.args_sha256 !== undefined
          ? { args_sha256: fields.args_sha256 }
          : argsHash !== undefined
            ? { args_sha256: argsHash }
            : {}),
        decision,
        code,
        source,
        ...(fields.tier !== undefined ? { tier: fields.tier } : {}),
        ...(fields.rule !== undefined ? { rule: fields.rule } : {}),
        ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
        ...(fields.agent !== undefined ? { agent: fields.agent } : {}),
        ...(fields.room_id !== undefined ? { room_id: fields.room_id } : {}),
        ...(fields.thread_root !== undefined ? { thread_root: fields.thread_root } : {}),
        ...(fields.grant_id !== undefined ? { grant_id: fields.grant_id } : {}),
        ...(fields.grant_expires_at !== undefined
          ? { grant_expires_at: fields.grant_expires_at }
          : {}),
        duration_ms: this.now() - startedAt,
      })
    }

    const deny = (
      code: string,
      reason: string,
      rule: string,
      extra: { tier?: GateDecision['tier']; classification?: Classification; server?: string; tool?: string; agent?: string; room_id?: string; thread_root?: string } = {},
    ): GateDecision => {
      emit('deny', code, 'fail-closed', {
        tier: extra.tier ?? 'unknown',
        rule,
        reason,
        ...(extra.agent !== undefined ? { agent: extra.agent } : {}),
        ...(extra.room_id !== undefined ? { room_id: extra.room_id } : {}),
        ...(extra.thread_root !== undefined ? { thread_root: extra.thread_root } : {}),
        ...(extra.server !== undefined ? { server: extra.server } : {}),
        ...(extra.tool !== undefined ? { tool: extra.tool } : {}),
      })
      return {
        decision: 'deny',
        code,
        reason,
        tier: extra.tier ?? 'unknown',
        rule,
        ...(extra.classification ? { classification: extra.classification } : {}),
        request_id: requestId,
      }
    }

    if (!sessCred) return deny('INVALID_REQUEST', 'session_token is required', 'invalid-request')
    if (!server) {
      return deny(
        'INVALID_REQUEST',
        'server must be a valid MCP server name',
        'invalid-request',
      )
    }
    if (!tool) return deny('INVALID_REQUEST', 'tool is required', 'invalid-request', { server })
    if (raw.arguments === undefined) {
      return deny('INVALID_REQUEST', 'arguments is required', 'invalid-request', { server, tool })
    }

    const binding = this.sessions.resolve(sessCred)
    if (!binding) {
      return deny(
        'UNAUTHENTICATED_SESSION',
        'unknown, expired or revoked session token',
        'session-token',
        { server, tool },
      )
    }
    if (
      !this.isMcpServerAllowed(binding.agentName, server) ||
      (binding.mcpServers !== undefined && !binding.mcpServers.includes(server))
    ) {
      const reason = `agent "${binding.agentName}" is not allowlisted for MCP server "${server}"`
      return deny('MCP_SERVER_NOT_ALLOWED', reason, 'mcp-server-allowlist', {
        server,
        tool,
        agent: binding.agentName,
        room_id: binding.roomId,
        thread_root: binding.threadRoot,
      })
    }
    if (!rawArgsInfo || !rawArgsInfo.ok) {
      const code = rawArgsInfo?.code ?? 'INVALID_ARGUMENTS'
      const reason = rawArgsInfo?.reason ?? 'MCP arguments are not valid JSON'
      const rule = code === 'ARGUMENTS_TOO_LONG' ? 'unknown:arguments-too-long' : 'invalid:arguments'
      return deny(code, reason, rule, {
        server,
        tool,
        agent: binding.agentName,
        room_id: binding.roomId,
        thread_root: binding.threadRoot,
      })
    }
    const args = rawArgsInfo
    const classification = classifyMcpAction({ server, tool, arguments: args.value })
    const promptExpiresAt = this.now() + this.config.prompt_timeout_seconds * 1000
    const makePrompt = (tier: 'L1' | 'L2' | 'unknown'): ApprovalPromptRequest => ({
      id: this.uuid(),
      kind: 'mcp',
      tier,
      tool,
      brokerName: 'mcp',
      server,
      arguments: args.value,
      agentName: binding.agentName,
      roomId: binding.roomId,
      threadRoot: binding.threadRoot,
      action: `${server}.${tool}`,
      rule: classification.rule,
      reason: classification.reason,
      grantTtlMs: this.config.grant_ttl_seconds * 1000,
      expiresAt: promptExpiresAt,
    })

    const finalize = (
      decision: GateDecision,
      source: ApprovalAuditRecord['source'],
      record: Partial<ApprovalAuditRecord> = {},
    ): GateDecision => {
      emit(decision.decision, decision.code, source, {
        tier: decision.tier,
        rule: decision.rule,
        reason: decision.reason,
        agent: binding.agentName,
        room_id: binding.roomId,
        thread_root: binding.threadRoot,
        ...(decision.grant_id ? { grant_id: decision.grant_id } : {}),
        ...(decision.grant_expires_at ? { grant_expires_at: decision.grant_expires_at } : {}),
        ...(record.args !== undefined ? { args: record.args } : {}),
        ...(record.args_sha256 !== undefined ? { args_sha256: record.args_sha256 } : {}),
      })
      return { ...decision, classification, request_id: requestId }
    }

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

    if (classification.tier === 'L0') {
      return finalize(
        {
          decision: 'allow',
          code: 'ALLOWED',
          reason: classification.reason,
          tier: 'L0',
          rule: classification.rule,
          classification,
          request_id: requestId,
        },
        'l0',
      )
    }

    if (classification.tier === 'L1') {
      const grant = this.grants.find({
        kind: 'mcp',
        roomId: binding.roomId,
        threadRoot: binding.threadRoot,
        agentName: binding.agentName,
        profile: server,
        server,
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
            request_id: requestId,
          },
          'grant',
        )
      }
    }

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
          request_id: requestId,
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
          request_id: requestId,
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
          reason:
            answer === 'error' ? 'approval prompt failed; failing closed' : 'owner denied the request',
          tier: classification.tier,
          rule: classification.rule,
          request_id: requestId,
        },
        answer === 'error' ? 'fail-closed' : 'prompt',
      )
    }
    if (answer === 'grant') {
      if (classification.tier !== 'L1') {
        await this.safeOutcome(prompt, 'deny')
        return finalize(
          {
            decision: 'deny',
            code: 'INVALID_GRANT',
            reason: 'a reusable grant is only valid for L1 mutations',
            tier: classification.tier,
            rule: classification.rule,
            request_id: requestId,
          },
          'fail-closed',
        )
      }
      const grant = this.grants.create({
        id: this.uuid(),
        kind: 'mcp',
        roomId: binding.roomId,
        threadRoot: binding.threadRoot,
        agentName: binding.agentName,
        profile: server,
        server,
        ttlMs: this.config.grant_ttl_seconds * 1000,
        now: this.now(),
      })
      this.auditGrant('created', grant)
      if (this.hooks.postGrantReceipt) {
        try {
          const receiptEventId = await this.hooks.postGrantReceipt(grant, 'mcp')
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
          request_id: requestId,
        },
        'prompt',
        { grant_id: grant.id, grant_expires_at: new Date(grant.expiresAt).toISOString() },
      )
    }
    await this.safeOutcome(prompt, 'allow-once')
    return finalize(
      {
        decision: 'allow',
        code: 'ALLOWED',
        reason: `${classification.reason} (owner approved once)`,
        tier: classification.tier,
        rule: classification.rule,
        classification,
        request_id: requestId,
      },
      'prompt',
    )
  }

  async authorize(raw: AuthorizeRequest): Promise<GateDecision> {
    const startedAt = this.now()
    const rawKind = (raw as { kind?: unknown }).kind
    if (rawKind === 'mcp') return this.authorizeMcp(raw, startedAt)
    if (rawKind !== undefined && rawKind !== 'ssh') {
      const requestId =
        typeof raw.request_id === 'string' && raw.request_id.trim().length > 0
          ? raw.request_id.trim().slice(0, 200)
          : this.uuid()
      const reason = 'kind must be "ssh" or "mcp"'
      this.audit({
        event: 'approval.audit',
        ts: new Date(this.now()).toISOString(),
        request_id: requestId,
        decision: 'deny',
        code: 'INVALID_REQUEST',
        source: 'fail-closed',
        tool: typeof raw.tool === 'string' ? raw.tool : '(missing)',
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
    const requestId =
      typeof raw.request_id === 'string' && raw.request_id.trim().length > 0
        ? raw.request_id.trim().slice(0, 200)
        : this.uuid()
    const tool = asOptionalString(raw.tool)
    const profile = asOptionalString(raw.profile)
    const sessCred = asOptionalString(raw.session_token)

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
    if (!sessCred) return invalid('session_token is required')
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

    const binding = this.sessions.resolve(sessCred)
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

    if (binding.sshBroker === false) {
      const reason = 'session token is not scoped to the SSH broker'
      this.audit({
        event: 'approval.audit',
        ts: new Date(this.now()).toISOString(),
        request_id: requestId,
        decision: 'deny',
        code: 'UNAUTHORIZED_SESSION_SCOPE',
        source: 'fail-closed',
        tool,
        profile,
        agent: binding.agentName,
        room_id: binding.roomId,
        thread_root: binding.threadRoot,
        reason,
        duration_ms: this.now() - startedAt,
      })
      return {
        decision: 'deny',
        code: 'UNAUTHORIZED_SESSION_SCOPE',
        reason,
        tier: 'unknown',
        rule: 'session-token-scope',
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
      kind: grant.kind ?? 'ssh',
      profile: grant.profile,
      ...(grant.server !== undefined ? { server: grant.server } : {}),
      agent: grant.agentName,
      room_id: grant.roomId,
      thread_root: grant.threadRoot,
      expires_at: new Date(grant.expiresAt).toISOString(),
      ...(by ? { by } : {}),
    })
  }
}
