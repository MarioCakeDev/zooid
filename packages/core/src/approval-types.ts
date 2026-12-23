/** Risk tiers used by the daemon-side approval gate. */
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
  /** L1 reusable grant lifetime in seconds (default 900 = 15 min). */
  grant_ttl_seconds: number
  /** How long a Matrix approval prompt waits before failing closed. */
  prompt_timeout_seconds: number
  profiles: Record<string, ApprovalPolicyRuleConfig>
  agents: Record<string, ApprovalPolicyRuleConfig>
}

export type ShellClassificationDecision = 'auto-allow' | 'prompt' | 'deny'

/** Result of classifying a concrete command string (or non-shell action). */
export interface Classification {
  tier: ApprovalTier
  decision: ShellClassificationDecision
  /** Stable machine-readable rule id, e.g. `L0:ls`, `L2:rm`, `deny:rm-root`. */
  rule: string
  reason: string
  /** True for the hard-deny list (no prompt, rejected immediately). */
  denied: boolean
  /** True when the command could not be fully understood (fail closed). */
  unclassified: boolean
}

export interface SessionTokenBinding {
  agentName: string
  roomId: string
  threadRoot: string
  sessionKey: string
  expiresAt?: number
}

export interface ApprovalGrant {
  id: string
  roomId: string
  threadRoot: string
  agentName: string
  profile: string
  createdAt: number
  expiresAt: number
  receiptEventId?: string
}

export type GatePromptAnswer = 'allow-once' | 'grant' | 'deny' | 'timeout'

export interface ApprovalPromptRequest {
  id: string
  tier: Exclude<ApprovalTier, 'L0'>
  tool: string
  /** Tool namespace shown to the owner, e.g. `ssh`. */
  brokerName: string
  profile: string
  agentName: string
  roomId: string
  threadRoot: string
  command?: string
  /** Human description of the guarded action (command or sftp operation). */
  action: string
  rule: string
  reason: string
  grantTtlMs: number
  expiresAt: number
}

export interface ApprovalPromptOutcome {
  request: ApprovalPromptRequest
  outcome: 'allow-once' | 'deny' | 'timeout'
}

export interface ApprovalGateHooks {
  /** Post the prompt in the session thread and resolve on an owner reaction. */
  prompt(request: ApprovalPromptRequest): Promise<GatePromptAnswer>
  /** Remove a pending prompt (timeout / shutdown). */
  cancelPrompt?(requestId: string): void
  /** Post the one-line outcome for allow-once / deny / timeout. */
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
  | 'l0'
  | 'grant'
  | 'prompt'
  | 'hard-deny'
  | 'timeout'
  | 'fail-closed'

export interface ApprovalGrantAuditRecord {
  event: 'approval.grant'
  ts: string
  action: 'created' | 'revoked'
  grant_id: string
  profile: string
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
  tier?: ApprovalTier
  rule?: string
  reason?: string
  tool: string
  profile: string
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

/** Body posted by the broker to `POST /v1/approvals/authorize`. */
export interface AuthorizeRequest {
  session_token?: unknown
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
  request_id?: unknown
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
