/**
 * Risk tiers used by the daemon-side approval gate. L0/L1/unknown are all
 * auto-allowed by default; L2 is the destructive ask list (one-shot owner
 * confirmation). Tiers are kept in audit records for observability.
 */
export type ApprovalTier = 'L0' | 'L1' | 'L2' | 'unknown'

/**
 * Per-profile / per-agent allowlist posture. `strict` is the default and is
 * what an unrecognised profile gets; `permissive` widens L0 for trusted dev
 * hosts (e.g. maripop) without ever changing L1/L2/deny semantics.
 */
export type ApprovalPosture = 'strict' | 'standard' | 'permissive'

export interface ApprovalPolicyRuleConfig {
  posture?: ApprovalPosture
  /**
   * Extra command basenames treated as L0 simple read-only commands for this
   * profile/agent. Still subject to hard-deny checks, write redirections and
   * dynamic-argument fail-closed rules.
   */
  extra_l0?: string[]
}

/**
 * Maximum action/command length shown in full in a Matrix approval prompt.
 * The gate refuses longer commands before prompting so the owner can never
 * approve a truncated command that executes more than what was displayed.
 */
export const APPROVAL_PROMPT_ACTION_LIMIT_CHARS = 40_000

export interface ApprovalMcpConfig {
  /**
   * Base URL of the LAN-only mcp-broker, e.g. `http://mcp-broker.coolify.lan`.
   * Per-server endpoints are derived as `<broker_url>/mcp/<server>`.
   */
  broker_url?: string
  /**
   * Per-agent allowlist of MCP server names injected into the agent's ACP
   * session. Only listed agents get a session token and remote MCP specs.
   */
  agents: Record<string, string[]>
}

export interface ApprovalConfig {
  /** Matrix MXIDs allowed to resolve prompts and revoke grants. */
  owners: string[]
  /** Remote MCP endpoint injected into each ACP session as a per-session server. */
  broker_url?: string
  /** MCP server/tool namespace shown in prompts (default `ssh`). */
  broker_name: string
  /**
   * Agents allowed to receive the remote broker MCP injection. Defaults to
   * empty: when omitted no agent gets the broker server or a session token.
   * Names must be declared matrix-bound agents in `agents`.
   */
  broker_agents: string[]
  /** L1 reusable grant lifetime in seconds (default 900 = 15 min). Legacy field; no L1 grants are created. */
  grant_ttl_seconds: number
  profiles: Record<string, ApprovalPolicyRuleConfig>
  agents: Record<string, ApprovalPolicyRuleConfig>
  /** Phase 2 per-agent MCP broker injection (absent/empty = disabled). */
  mcp?: ApprovalMcpConfig
}

export type ShellClassificationDecision = 'auto-allow' | 'prompt' | 'deny'

/** Result of classifying a concrete command string (or non-shell action). */
export interface Classification {
  tier: ApprovalTier
  decision: ShellClassificationDecision
  /** Stable machine-readable rule id, e.g. `L0:ls`, `L2:rm`, `deny:rm-root`. */
  rule: string
  reason: string
  /** Kept for compatibility; destructive classifier rules now ask instead of denying. */
  denied: boolean
  /** True when the command could not be fully understood (auto-allowed by default). */
  unclassified: boolean
}

export interface SessionTokenBinding {
  agentName: string
  roomId: string
  threadRoot: string
  sessionKey: string
  /** False when the daemon minted this token only for MCP broker injection. */
  sshBroker?: boolean
  /** MCP servers this token is scoped to (defense in depth with config allowlist). */
  mcpServers?: string[]
  expiresAt?: number
}

export interface ApprovalGrant {
  id: string
  /** Gate kind; absent means legacy/ssh. */
  kind?: 'ssh' | 'mcp'
  roomId: string
  threadRoot: string
  agentName: string
  /** SSH profile for ssh grants; MCP server name for mcp grants. */
  profile: string
  /** MCP upstream server name for kind='mcp'. */
  server?: string
  createdAt: number
  expiresAt: number
  receiptEventId?: string
}

export type GatePromptAnswer = 'allow-once' | 'deny'

export interface ApprovalPromptRequest {
  id: string
  kind?: 'ssh' | 'mcp'
  /** Prompts are only shown for the destructive ask list (one-shot 🔥). */
  tier: 'L2'
  tool: string
  /** Tool namespace shown to the owner, e.g. `ssh` (or `mcp` for MCP). */
  brokerName: string
  /** SSH profile (ssh kind only). */
  profile?: string
  /** MCP upstream server name (mcp kind only). */
  server?: string
  /** Exact MCP call arguments (mcp kind only). */
  arguments?: Record<string, unknown>
  agentName: string
  roomId: string
  threadRoot: string
  command?: string
  /** Human description of the guarded action (command, sftp or MCP call). */
  action: string
  rule: string
  reason: string
}

export interface ApprovalPromptOutcome {
  request: ApprovalPromptRequest
  outcome: 'allow-once' | 'deny'
}

export interface ApprovalGateHooks {
  /** Post the prompt in the session thread and resolve on an owner reaction. */
  prompt(request: ApprovalPromptRequest): Promise<GatePromptAnswer>
  /** Remove a pending prompt (protocol error / shutdown). */
  cancelPrompt?(requestId: string): void
  /** Post the one-line outcome for allow-once / deny. */
  postOutcome?(outcome: ApprovalPromptOutcome): Promise<void>
  /** Post the grant receipt; returns its Matrix event id for the 🛑 revocation. */
  postGrantReceipt?(grant: ApprovalGrant, brokerName: string): Promise<string | undefined>
  /** Post a revoked-grant receipt. */
  postGrantRevoked?(grant: ApprovalGrant, by: string): Promise<void>
  /** Post the hard-deny statement (no prompt was shown). */
  postHardDeny?(
    request: ApprovalPromptRequest,
    classification: Classification,
  ): Promise<void>
}

export interface ApprovalGateOptions {
  config: ApprovalConfig
  /** Synchronous classifier; create with `createShellClassifier()` first. */
  classifyShell: (command: string, opts: { posture: ApprovalPosture; extraL0: ReadonlySet<string> }) => Classification
  audit?: (record: ApprovalAuditRecord | ApprovalGrantAuditRecord) => void
  now?: () => number
  randomUUID?: () => string
  randomToken?: () => string
  sessionTokenTtlMs?: number
}

export type ApprovalDecisionSource =
  | 'auto-allow'
  | 'prompt'
  | 'hard-deny'
  | 'fail-closed'

export interface ApprovalGrantAuditRecord {
  event: 'approval.grant'
  ts: string
  action: 'created' | 'revoked'
  grant_id: string
  kind?: 'ssh' | 'mcp'
  profile: string
  server?: string
  agent?: string
  room_id?: string
  thread_root?: string
  expires_at: string
  by?: string
}

export interface ApprovalAuditRecord {
  event: 'approval.audit'
  ts: string
  request_id: string
  decision: 'allow' | 'deny'
  code: string
  source: ApprovalDecisionSource
  kind?: 'ssh' | 'mcp'
  tier?: ApprovalTier
  rule?: string
  reason?: string
  tool: string
  /** SSH profile; absent for MCP records (use server). */
  profile?: string
  /** MCP upstream server name. */
  server?: string
  /** Bounded pretty-printed MCP arguments. */
  args?: string
  /** SHA-256 of canonical MCP arguments JSON. */
  args_sha256?: string
  agent?: string
  room_id?: string
  thread_root?: string
  command?: string
  command_sha256?: string
  action?: string
  grant_id?: string
  grant_expires_at?: string
  duration_ms: number
}

/** Body posted by a broker to `POST /v1/approvals/authorize`. */
export interface AuthorizeRequest {
  /** Absent or 'ssh' keeps the Phase 1 SSH contract; 'mcp' selects MCP. */
  kind?: unknown
  session_token?: unknown
  request_id?: unknown
  // SSH fields
  tool?: unknown
  profile?: unknown
  command?: unknown
  remote_path?: unknown
  bytes?: unknown
  sha256?: unknown
  overwrite?: unknown
  mode?: unknown
  session_name?: unknown
  session_type?: unknown
  // MCP fields
  server?: unknown
  arguments?: unknown
}

export interface GateDecision {
  decision: 'allow' | 'deny'
  code: string
  reason: string
  tier?: ApprovalTier
  rule?: string
  classification?: Classification
  request_id?: string
  grant_id?: string
  grant_expires_at?: string
}

export interface SessionValidationResult {
  ok: boolean
  code?: string
  reason?: string
  agent?: string
  server?: string
}
