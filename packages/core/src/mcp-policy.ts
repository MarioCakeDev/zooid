import { createHash } from 'node:crypto'
import type { Classification } from './approval-types.js'

/**
 * MCP risk policy. Classification is driven by an explicit per-server table of
 * reviewed tool names (and explicit `action` enums for action-multiplexed
 * tools). Regular expressions are deliberately never used to infer a
 * read-only tier: a mutation can only become L0 by being listed here.
 *
 * Rules:
 * - L0: explicit read-only allowlist -> auto-allow + audit, no prompt/grant.
 * - L1: explicit reversible mutation -> Matrix prompt with 👍 once / 🔁 grant / 👎 deny.
 * - L2: explicit destructive/high-impact action -> one-shot 🔥 prompt, never grant-covered.
 * - deny: hard-deny list -> policy denial without prompt.
 * - Anything unknown/unlisted, missing/invalid action, or sensitive argument
 *   (`reveal: true`) fails closed to an unclassified one-shot prompt (👍/👎).
 */
export const MCP_ARGUMENTS_MAX_BYTES = 32_768
/** Pretty-printed arguments that would exceed this are denied before prompting. */
export const MCP_ARGUMENTS_PROMPT_MAX_CHARS = 16_000
/** HTML-escaped prompt budget so a Matrix m.text stays under the 64 KiB event cap. */
export const MCP_ARGUMENTS_PROMPT_ESCAPED_MAX_CHARS = 32_000
/** Audit records bound the stored arguments with an explicit truncation marker. */
export const MCP_AUDIT_ARGS_MAX_CHARS = 4_096

export type McpPolicyTier = 'L0' | 'L1' | 'L2' | 'deny' | 'unknown'

export interface McpActionPolicy {
  tier: 'L0' | 'L1' | 'L2' | 'deny' | 'unknown'
  reason?: string
}

export interface McpToolPolicy extends McpActionPolicy {
  /** Per-action tiers for action-multiplexed tools; unknown/missing action -> unknown prompt. */
  actions?: Record<string, McpActionPolicy>
  /** If any listed boolean argument is true, escalate to an unclassified one-shot prompt. */
  escalateIfTrue?: string[]
}

export type McpServerPolicy = Record<string, McpToolPolicy>

const L0: McpActionPolicy = { tier: 'L0' }
const L1: McpActionPolicy = { tier: 'L1' }
const L2: McpActionPolicy = { tier: 'L2' }
const UNKNOWN: McpActionPolicy = { tier: 'unknown' }
const DENY_DISABLE_API: McpActionPolicy = {
  tier: 'deny',
  reason: 'disabling the Coolify API would lock the autonomous workforce out of its own control plane',
}

function tool(
  tier: 'L0' | 'L1' | 'L2' | 'deny' | 'unknown',
  options: Omit<McpToolPolicy, 'tier'> = {},
): McpToolPolicy {
  return { tier, ...options }
}

function actions(map: Record<string, McpActionPolicy>, extra: Omit<McpToolPolicy, 'tier' | 'actions'> = {}): McpToolPolicy {
  return { tier: 'unknown', actions: map, ...extra }
}

export const MCP_POLICY: Record<string, McpServerPolicy> = {
  coolify: {
    // Action-multiplexed tools: every known action is explicit; unknown action fails closed.
    application: actions({
      create_public: L1,
      create_github: L1,
      create_key: L1,
      create_dockerimage: L1,
      create_dockerfile: L1,
      update: L1,
      move: L1,
      delete: L2,
      delete_preview: L2,
    }),
    application_logs: tool('L0'),
    bulk_env_update: tool('L1'),
    cloud_tokens: actions({
      list: L0,
      get: L0,
      validate: L0,
      create: L1,
      update: L1,
      delete: L2,
    }),
    control: actions({ start: L1, restart: L1, stop: L2 }),
    coolify_url: tool('L0'),
    database: actions({ create: L1, update: L1, move: L1, delete: L2 }),
    database_backups: actions({
      list_schedules: L0,
      get_schedule: L0,
      list_executions: L0,
      get_execution: L0,
      create: L1,
      update: L1,
      delete: L2,
      delete_execution: L2,
    }),
    deploy: tool('L1'),
    deployment: actions({
      get: L0,
      list_for_app: L0,
      cancel: L2,
      rollback_images: L1,
    }),
    diagnose_app: tool('L0'),
    diagnose_server: tool('L0'),
    env_vars: actions(
      { list: L0, create: L1, update: L1, delete: L2, bulk_update: L1 },
      { escalateIfTrue: ['reveal'] },
    ),
    environments: actions({
      list: L0,
      get: L0,
      verify_app: L0,
      create: L1,
      delete: L2,
    }),
    find_issues: tool('L0'),
    get_application: tool('L0', { escalateIfTrue: ['reveal'] }),
    get_database: tool('L0', { escalateIfTrue: ['reveal'] }),
    get_infrastructure_overview: tool('L0'),
    get_mcp_version: tool('L0'),
    get_server: tool('L0'),
    get_service: tool('L0', { escalateIfTrue: ['reveal'] }),
    get_version: tool('L0'),
    github_apps: actions({
      list: L0,
      get: L0,
      list_repos: L0,
      list_branches: L0,
      create: L1,
      update: L1,
      delete: L2,
    }),
    hetzner: actions({
      list_locations: L0,
      list_server_types: L0,
      list_images: L0,
      list_ssh_keys: L0,
      create_server: L2,
    }),
    list_applications: tool('L0'),
    list_databases: tool('L0'),
    list_deployments: tool('L0'),
    list_destinations: tool('L0'),
    list_servers: tool('L0'),
    list_services: tool('L0'),
    logs: tool('L0'),
    private_keys: actions({
      list: L0,
      get: L0,
      create: L1,
      update: L1,
      delete: L2,
    }),
    projects: actions({
      list: L0,
      get: L0,
      create: L1,
      update: L1,
      delete: L2,
    }),
    redeploy_project: tool('L1'),
    restart_project_apps: tool('L1'),
    scheduled_tasks: actions({
      list: L0,
      list_executions: L0,
      create: L1,
      update: L1,
      delete: L2,
      run_once: L2,
    }),
    search_docs: tool('L0'),
    server_domains: tool('L0'),
    server_resources: tool('L0'),
    service: actions({
      list_containers: L0,
      create: L1,
      update: L1,
      move: L1,
      update_application: L1,
      start_application: L1,
      restart_application: L1,
      stop_application: L2,
      delete: L2,
    }),
    stop_all_apps: tool('L2'),
    storages: actions({
      list: L0,
      create: L1,
      update: L1,
      backup_set: L1,
      backup_run: L1,
      delete: L2,
      backup_delete: L2,
    }),
    system: actions(
      {
        health: L0,
        list_resources: L0,
        enable_api: L1,
        disable_api: DENY_DISABLE_API,
      },
      { escalateIfTrue: ['reveal'] },
    ),
    tags: actions({ list: L0, attach: L1, detach: L1 }),
    teams: actions({
      list: L0,
      get: L0,
      get_members: L0,
      get_current: L0,
      get_current_members: L0,
    }),
    validate_server: tool('L0'),
    // Flat tool names from older @masonator/coolify-mcp builds (kept explicit).
    create_application: tool('L1'),
    deploy_application: tool('L1'),
    restart_application: tool('L1'),
    stop_application: tool('L2'),
    delete_application: tool('L2'),
    delete_preview: tool('L2'),
    get_logs: tool('L0'),
    list_unhealthy_resources: tool('L0'),
  },
  ha: {
    // Home Assistant Device control (/api/mcp/assist) tools are domain-prefixed.
    homeassistant__GetLiveContext: tool('L0'),
    intent__GetLiveContext: tool('L0'),
    llm__GetDateTime: tool('L0'),
    'todo__get_items': tool('L0'),
    intent__HassGetState: tool('L0'),
    intent__HassTurnOn: tool('L1'),
    intent__HassTurnOff: tool('L1'),
    intent__HassSetPosition: tool('L1'),
    light__HassLightSet: tool('L1'),
    climate__HassClimateSetTemperature: tool('L1'),
    climate__HassSetTemperature: tool('L1'),
    todo__HassListAddItem: tool('L1'),
    media_player__HassMediaPause: tool('L1'),
    media_player__HassMediaUnpause: tool('L1'),
    media_player__HassMediaPlay: tool('L1'),
    media_player__HassMediaNext: tool('L1'),
    media_player__HassMediaPrevious: tool('L1'),
    media_player__HassMediaVolumeSet: tool('L1'),
    media_player__HassMediaVolumeMute: tool('L1'),
    media_player__HassMediaVolumeUnmute: tool('L1'),
    fan__HassFanSetSpeed: tool('L1'),
    vacuum__HassVacuumStart: tool('L1'),
    vacuum__HassVacuumReturnToBase: tool('L1'),
    vacuum__HassVacuumCleanArea: tool('L1'),
    vacuum__HassVacuumStop: tool('L2'),
    cover__HassOpenCover: tool('L2'),
    cover__HassCloseCover: tool('L2'),
    cover__HassSetPosition: tool('L2'),
    lock__HassLock: tool('L2'),
    lock__HassUnlock: tool('L2'),
  },
  truenas: {
    list_users: tool('L0'),
    get_user: tool('L0'),
    list_pools: tool('L0'),
    get_pool_status: tool('L0'),
    list_datasets: tool('L0'),
    get_dataset_permissions: tool('L0'),
    get_dataset_properties: tool('L0'),
    list_smb_shares: tool('L0'),
    list_nfs_exports: tool('L0'),
    list_iscsi_targets: tool('L0'),
    list_snapshots: tool('L0'),
    list_apps: tool('L0'),
    get_app: tool('L0'),
    get_app_config: tool('L0'),
    list_instances: tool('L0'),
    get_instance: tool('L0'),
    list_instance_devices: tool('L0'),
    list_legacy_vms: tool('L0'),
    get_legacy_vm: tool('L0'),
    get_legacy_vm_status: tool('L0'),
    get_system_info: tool('L0'),
    debug_connection: tool('L0'),
    test_connection: tool('L0'),
    get_server_stats: tool('L0'),
    create_user: tool('L1'),
    update_user: tool('L1'),
    modify_dataset_permissions: tool('L1'),
    modify_dataset_properties: tool('L1'),
    create_dataset: tool('L1'),
    update_dataset: tool('L1'),
    create_smb_share: tool('L1'),
    create_nfs_export: tool('L1'),
    create_iscsi_target: tool('L1'),
    create_snapshot: tool('L1'),
    clone_snapshot: tool('L1'),
    create_snapshot_task: tool('L1'),
    start_app: tool('L1'),
    restart_app: tool('L1'),
    redeploy_app: tool('L1'),
    update_app_config: tool('L1'),
    start_instance: tool('L1'),
    restart_instance: tool('L1'),
    update_instance: tool('L1'),
    start_legacy_vm: tool('L1'),
    restart_legacy_vm: tool('L1'),
    update_legacy_vm: tool('L1'),
    reset_connection: tool('L1'),
    delete_user: tool('L2'),
    delete_dataset: tool('L2'),
    delete_snapshot: tool('L2'),
    rollback_snapshot: tool('L2'),
    delete_smb_share: tool('L2'),
    delete_nfs_export: tool('L2'),
    delete_iscsi_target: tool('L2'),
    delete_snapshot_task: tool('L2'),
    stop_app: tool('L2'),
    stop_instance: tool('L2'),
    stop_legacy_vm: tool('L2'),
  },
  pocketid: {
    user_list: tool('L0'),
    user_get: tool('L0'),
    user_groups: tool('L0'),
    user_group_list: tool('L0'),
    user_group_get: tool('L0'),
    oidc_client_list: tool('L0'),
    oidc_client_get: tool('L0'),
    oidc_client_preview_claims: tool('L0'),
    oidc_client_authorized_list: tool('L0'),
    api_key_list: tool('L0'),
    audit_log_list: tool('L0'),
    audit_log_list_all: tool('L0'),
    audit_log_filter_clients: tool('L0'),
    audit_log_filter_users: tool('L0'),
    custom_claim_suggestions: tool('L0'),
    app_config_get: tool('L0'),
    app_config_get_all: tool('L0'),
    signup_token_list: tool('L0'),
    oidc_discovery: tool('L0'),
    oidc_jwks: tool('L0'),
    health_check: tool('L0'),
    version_latest: tool('L0'),
    user_create: tool('L1'),
    user_update: tool('L1'),
    user_update_groups: tool('L1'),
    user_create_one_time_access_token: tool('L1'),
    user_send_access_email: tool('L1'),
    user_group_create: tool('L1'),
    user_group_update: tool('L1'),
    user_group_update_users: tool('L1'),
    user_group_update_allowed_clients: tool('L1'),
    oidc_client_create: tool('L1'),
    oidc_client_update: tool('L1'),
    oidc_client_create_secret: tool('L1'),
    oidc_client_update_allowed_groups: tool('L1'),
    oidc_client_revoke_authorization: tool('L1'),
    api_key_create: tool('L1'),
    api_key_renew: tool('L1'),
    custom_claim_set_user: tool('L1'),
    custom_claim_set_group: tool('L1'),
    app_config_update: tool('L1'),
    app_config_test_email: tool('L1'),
    app_config_sync_ldap: tool('L1'),
    signup_token_create: tool('L1'),
    scim_provider_create: tool('L1'),
    scim_provider_update: tool('L1'),
    scim_provider_sync: tool('L1'),
    app_image_update_logo: tool('L1'),
    app_image_update_favicon: tool('L1'),
    app_image_update_background: tool('L1'),
    user_delete: tool('L2'),
    user_group_delete: tool('L2'),
    oidc_client_delete: tool('L2'),
    api_key_delete: tool('L2'),
    signup_token_delete: tool('L2'),
    scim_provider_delete: tool('L2'),
    app_image_delete_default_profile_picture: tool('L2'),
  },
  homelable: {
    list_nodes: tool('L0'),
    list_node_summaries: tool('L0'),
    get_node: tool('L0'),
    get_canvas: tool('L0'),
    list_designs: tool('L0'),
    list_edges: tool('L0'),
    list_zones: tool('L0'),
    list_documentation: tool('L0'),
    read_document: tool('L0'),
    search_documentation: tool('L0'),
    list_document_revisions: tool('L0'),
    read_document_revision: tool('L0'),
    create_node: tool('L1'),
    update_node: tool('L1'),
    add_to_zone: tool('L1'),
    create_edge: tool('L1'),
    update_edge: tool('L1'),
    create_document: tool('L1'),
    update_document: tool('L1'),
    create_zone: tool('L1'),
    update_zone: tool('L1'),
    create_design: tool('L1'),
    update_design: tool('L1'),
    approve_device: tool('L1'),
    bulk_approve_devices: tool('L1'),
    delete_node: tool('L2'),
    delete_edge: tool('L2'),
    delete_document: tool('L2'),
    delete_zone: tool('L2'),
    delete_design: tool('L2'),
  },
  github: {
    get_commit: tool('L0'),
    get_file_contents: tool('L0'),
    get_label: tool('L0'),
    get_latest_release: tool('L0'),
    get_me: tool('L0'),
    get_release_by_tag: tool('L0'),
    get_tag: tool('L0'),
    get_team_members: tool('L0'),
    get_teams: tool('L0'),
    issue_read: tool('L0'),
    list_branches: tool('L0'),
    list_commits: tool('L0'),
    list_issue_fields: tool('L0'),
    list_issue_types: tool('L0'),
    list_issues: tool('L0'),
    list_pull_requests: tool('L0'),
    list_releases: tool('L0'),
    list_repository_collaborators: tool('L0'),
    list_tags: tool('L0'),
    pull_request_read: tool('L0'),
    run_secret_scanning: tool('L0'),
    search_code: tool('L0'),
    search_commits: tool('L0'),
    search_issues: tool('L0'),
    search_pull_requests: tool('L0'),
    search_repositories: tool('L0'),
    search_users: tool('L0'),
    ui_get: tool('L0'),
    add_comment_to_pending_review: tool('L1'),
    add_issue_comment: tool('L1'),
    add_reply_to_pull_request_comment: tool('L1'),
    create_branch: tool('L1'),
    create_or_update_file: tool('L1'),
    create_pull_request: tool('L1'),
    create_repository: tool('L1'),
    fork_repository: tool('L1'),
    issue_write: tool('L1'),
    pull_request_review_write: tool('L1'),
    push_files: tool('L1'),
    request_copilot_review: tool('L1'),
    sub_issue_write: tool('L1'),
    update_issue_comment: tool('L1'),
    update_issue_status: tool('L1'),
    update_pull_request: tool('L1'),
    update_pull_request_branch: tool('L1'),
    delete_file: tool('L2'),
    merge_pull_request: tool('L2'),
  },
  crowdsec: {
    crowdsec_decisions: tool('L0'),
    crowdsec_alerts: tool('L0'),
    crowdsec_alert: tool('L0'),
    crowdsec_allowlists: tool('L0'),
    crowdsec_add_decision: tool('L1'),
    crowdsec_delete_decision: tool('L2'),
  },
}

export const KNOWN_MCP_SERVERS = Object.keys(MCP_POLICY)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function canonicalizeValue(value: unknown, depth: number, seen: Set<object>): unknown {
  if (depth > 100) throw new Error('MCP arguments are nested too deeply')
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') {
    if (!Number.isFinite(value as number)) throw new Error('MCP arguments contain a non-finite number')
    return value
  }
  if (t !== 'object') throw new Error(`MCP arguments contain a non-JSON value (${t})`)
  const obj = value as object
  if (seen.has(obj)) throw new Error('MCP arguments contain a cycle')
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => canonicalizeValue(item, depth + 1, seen))
    }
    if (!isPlainObject(obj)) throw new Error('MCP arguments contain a non-plain object')
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('MCP arguments contain a non-plain object')
    }
    const out: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(obj).sort()) {
      if (key === '__proto__') {
        throw new Error('MCP arguments contain the forbidden "__proto__" key')
      }
      const v = (obj as Record<string, unknown>)[key]
      if (v === undefined) throw new Error(`MCP arguments contain undefined at key "${key}"`)
      out[key] = canonicalizeValue(v, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(obj)
  }
}

/** Deterministic JSON (sorted object keys) for hashing and display. */
export function canonicalizeMcpArguments(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error('MCP arguments must be a JSON object')
  return canonicalizeValue(value, 0, new Set()) as Record<string, unknown>
}

export function canonicalizeJson(value: unknown): unknown {
  return canonicalizeValue(value, 0, new Set())
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value, 0, new Set()))
}

export function prettyMcpJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value, 0, new Set()), null, 2)
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Bound text with an explicit truncation marker. */
export function htmlEscapeLength(value: string): number {
  let length = value.length
  for (const ch of value) {
    if (ch === '&') length += 4
    else if (ch === '<' || ch === '>') length += 3
    else if (ch === '"') length += 5
  }
  return length
}

export function boundText(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (value.length <= maxChars) return value
  const marker = `\n… [truncated: ${value.length - maxChars} of ${value.length} characters omitted]`
  if (marker.length >= maxChars) return value.slice(0, maxChars)
  const keep = maxChars - marker.length
  return `${value.slice(0, keep)}${marker}`
}

export interface ValidMcpArguments {
  ok: true
  value: Record<string, unknown>
  canonical: string
  pretty: string
  bytes: number
  sha256: string
}

export interface InvalidMcpArguments {
  ok: false
  code: 'INVALID_ARGUMENTS' | 'ARGUMENTS_TOO_LONG'
  reason: string
  canonical?: string
  pretty?: string
  bytes?: number
  sha256?: string
}

export function validateMcpArguments(raw: unknown): ValidMcpArguments | InvalidMcpArguments {
  let value: Record<string, unknown>
  let canonical: string
  let pretty: string
  try {
    if (!isPlainObject(raw)) {
      return { ok: false, code: 'INVALID_ARGUMENTS', reason: 'MCP arguments must be a JSON object' }
    }
    value = canonicalizeMcpArguments(raw)
    canonical = JSON.stringify(value)
    pretty = JSON.stringify(value, null, 2)
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      reason: err instanceof Error ? err.message : 'MCP arguments are not valid JSON',
    }
  }
  const bytes = Buffer.byteLength(canonical, 'utf8')
  const sha256 = sha256Hex(canonical)
  if (bytes > MCP_ARGUMENTS_MAX_BYTES) {
    return {
      ok: false,
      code: 'ARGUMENTS_TOO_LONG',
      reason: `MCP arguments are ${bytes} bytes, exceeding the ${MCP_ARGUMENTS_MAX_BYTES}-byte limit`,
      canonical,
      pretty,
      bytes,
      sha256,
    }
  }
  if (pretty.length > MCP_ARGUMENTS_PROMPT_MAX_CHARS) {
    return {
      ok: false,
      code: 'ARGUMENTS_TOO_LONG',
      reason: `MCP arguments render as ${pretty.length} characters, exceeding the ${MCP_ARGUMENTS_PROMPT_MAX_CHARS}-character approval prompt limit; the owner must see the complete arguments`,
      canonical,
      pretty,
      bytes,
      sha256,
    }
  }
  if (htmlEscapeLength(pretty) > MCP_ARGUMENTS_PROMPT_ESCAPED_MAX_CHARS) {
    return {
      ok: false,
      code: 'ARGUMENTS_TOO_LONG',
      reason: `MCP arguments expand past the ${MCP_ARGUMENTS_PROMPT_ESCAPED_MAX_CHARS}-character escaped Matrix prompt budget; the owner must see the complete arguments`,
      canonical,
      pretty,
      bytes,
      sha256,
    }
  }
  return { ok: true, value, canonical, pretty, bytes, sha256 }
}

function result(
  tier: 'L0' | 'L1' | 'L2' | 'unknown',
  decision: Classification['decision'],
  rule: string,
  reason: string,
): Classification {
  return {
    tier,
    decision,
    rule,
    reason,
    denied: decision === 'deny',
    unclassified: tier === 'unknown',
  }
}

function classifyDecision(
  entry: McpActionPolicy,
  server: string,
  toolName: string,
  action: string | undefined,
): Classification {
  const suffix = action !== undefined ? `.${action}` : ''
  const target = `${server}.${toolName}${suffix}`
  const ruleBase = `mcp:${target}`
  if (entry.tier === 'L0') {
    return result('L0', 'auto-allow', `L0:${ruleBase}`, `read-only MCP tool ${target} is explicitly allowlisted as L0`)
  }
  if (entry.tier === 'L1') {
    return result('L1', 'prompt', `L1:${ruleBase}`, `reversible MCP mutation ${target} requires owner approval`)
  }
  if (entry.tier === 'L2') {
    return result('L2', 'prompt', `L2:${ruleBase}`, `destructive/high-impact MCP action ${target} requires one-shot confirmation`)
  }
  if (entry.tier === 'deny') {
    return {
      tier: 'L2',
      decision: 'deny',
      rule: `deny:${ruleBase}`,
      reason: entry.reason ?? `MCP action ${target} is hard-denied by policy`,
      denied: true,
      unclassified: false,
    }
  }
  return result(
    'unknown',
    'prompt',
    `unknown:${ruleBase}`,
    entry.reason ?? `MCP action ${target} is not explicitly in the policy table; owner approval is required once (no grant)`,
  )
}

/**
 * Classify one MCP tool call. Unknown servers/tools/actions, invalid arguments
 * and sensitive reveal flags all fail closed to an unclassified one-shot prompt.
 */
export function classifyMcpAction(input: {
  server: string
  tool: string
  arguments: unknown
}): Classification {
  const server = input.server
  const toolName = input.tool
  if (!isPlainObject(input.arguments)) {
    return result('unknown', 'prompt', 'unknown:mcp:arguments', 'MCP arguments must be a JSON object')
  }
  const serverPolicy = Object.hasOwn(MCP_POLICY, server) ? MCP_POLICY[server] : undefined
  if (!serverPolicy) {
    return result(
      'unknown',
      'prompt',
      `unknown:mcp:server:${server}`,
      `MCP server "${server}" has no explicit policy table; owner approval is required once (no grant)`,
    )
  }
  const toolPolicy = Object.hasOwn(serverPolicy, toolName) ? serverPolicy[toolName] : undefined
  if (!toolPolicy) {
    return result(
      'unknown',
      'prompt',
      `unknown:mcp:tool:${server}.${toolName}`,
      `MCP tool ${server}.${toolName} is not explicitly allowlisted; owner approval is required once (no grant)`,
    )
  }
  for (const flag of toolPolicy.escalateIfTrue ?? []) {
    if (Object.hasOwn(input.arguments, flag) && input.arguments[flag] === true) {
      return result(
        'unknown',
        'prompt',
        `unknown:mcp:sensitive:${server}.${toolName}.${flag}`,
        `${server}.${toolName} with ${flag}=true can expose credentials or sensitive data; one-shot owner approval is required`,
      )
    }
  }
  if (toolPolicy.actions) {
    const action = Object.hasOwn(input.arguments, 'action') ? input.arguments.action : undefined
    if (typeof action !== 'string' || action.length === 0) {
      return result(
        'unknown',
        'prompt',
        `unknown:mcp:action:${server}.${toolName}`,
        `${server}.${toolName} requires an explicit action; missing/unparseable action fails closed to one-shot approval`,
      )
    }
    const entry = Object.hasOwn(toolPolicy.actions, action) ? toolPolicy.actions[action] : undefined
    if (!entry) {
      return result(
        'unknown',
        'prompt',
        `unknown:mcp:action:${server}.${toolName}.${action}`,
        `${server}.${toolName} action "${action}" is not explicitly allowlisted; one-shot owner approval is required`,
      )
    }
    return classifyDecision(entry, server, toolName, action)
  }
  return classifyDecision(toolPolicy, server, toolName, undefined)
}

/** Known real tool names for tests/docs; the policy covers all of these. */
export const KNOWN_MCP_TOOL_CATALOGS: Record<string, string[]> = {
  coolify: Object.keys(MCP_POLICY.coolify ?? {}),
  ha: Object.keys(MCP_POLICY.ha ?? {}),
  truenas: Object.keys(MCP_POLICY.truenas ?? {}),
  pocketid: Object.keys(MCP_POLICY.pocketid ?? {}),
  homelable: Object.keys(MCP_POLICY.homelable ?? {}),
  github: Object.keys(MCP_POLICY.github ?? {}),
  crowdsec: Object.keys(MCP_POLICY.crowdsec ?? {}),
}
