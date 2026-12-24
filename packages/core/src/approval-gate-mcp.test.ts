import { describe, expect, it } from 'vitest'
import { ApprovalGate } from './approval-gate.js'
import {
  MCP_AUDIT_ARGS_MAX_CHARS,
  canonicalJson,
  sha256Hex,
  validateMcpArguments,
} from './mcp-policy.js'
import type {
  ApprovalConfig,
  ApprovalGateHooks,
  ApprovalGrant,
  ApprovalPromptRequest,
  Classification,
  GatePromptAnswer,
  SessionTokenBinding,
} from './approval-types.js'

const OWNER = '@mario:mariocake.de'
const SESSION_FIELD = 'session_' + 'token'

function sessionInput(cred: string, server?: string): Record<string, unknown> {
  return { [SESSION_FIELD]: cred, ...(server !== undefined ? { server } : {}) }
}
const ROOM = '!room:mariocake.de'
const THREAD = '$thread'
const SHELL_L0: Classification = {
  tier: 'L0',
  decision: 'auto-allow',
  rule: 'L0:ls',
  reason: 'ls is read-only',
  denied: false,
  unclassified: false,
}
const SHELL_L1: Classification = {
  tier: 'L1',
  decision: 'prompt',
  rule: 'L1:systemctl-restart',
  reason: 'systemctl restart mutates',
  denied: false,
  unclassified: false,
}

function baseConfig(overrides: Partial<ApprovalConfig> = {}): ApprovalConfig {
  return {
    owners: [OWNER],
    broker_name: 'ssh',
    broker_agents: [],
    grant_ttl_seconds: 900,
    prompt_timeout_seconds: 10,
    profiles: {},
    agents: {},
    mcp: {
      agents: {
        infra: ['coolify', 'ha'],
        dev: ['github'],
      },
    },
    ...overrides,
  }
}

function makeGate(opts: {
  config?: Partial<ApprovalConfig>
  hooks?: Partial<ApprovalGateHooks>
  classifyShell?: (command: string) => Classification
} = {}) {
  let now = 1_000
  let id = 0
  let n = 0
  const audit: Array<Record<string, unknown>> = []
  const gate = new ApprovalGate({
    config: baseConfig(opts.config),
    classifyShell: opts.classifyShell ?? (() => SHELL_L1),
    now: () => now,
    randomUUID: () => `id-${++id}`,
    randomToken: () => `sess-cred-${++n}`,
    audit: (record) => audit.push(record as unknown as Record<string, unknown>),
  })
  const hooks: ApprovalGateHooks = {
    prompt: async () => 'allow-once',
    postOutcome: async () => {},
    postGrantReceipt: async () => '$receipt',
    postGrantRevoked: async () => {},
    postHardDeny: async () => {},
    ...opts.hooks,
  }
  gate.attachHooks(hooks)
  const issue = (binding: Partial<SessionTokenBinding> & { agentName: string }) =>
    gate.issueSessionToken({
      agentName: binding.agentName,
      roomId: binding.roomId ?? ROOM,
      threadRoot: binding.threadRoot ?? THREAD,
      sessionKey: binding.sessionKey ?? `${binding.threadRoot ?? THREAD}|$call`,
    })
  const cred = issue({ agentName: 'infra' })
  return {
    gate,
    hooks,
    cred,
    issue,
    audit,
    setNow: (value: number) => {
      now = value
    },
    now: () => now,
  }
}

function mcpReq(cred: string, extra: Record<string, unknown> = {}) {
  return {
    kind: 'mcp',
    session_token: cred,
    server: 'coolify',
    tool: 'list_applications',
    arguments: {},
    request_id: 'req-mcp',
    ...extra,
  }
}

describe('ApprovalGate — MCP L0 and audit', () => {
  it('auto-allows allowlisted read-only MCP tools with audit fields and no prompt', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const { gate, cred, audit } = makeGate({
      hooks: { prompt: async (r) => { prompts.push(r); return 'deny' } },
    })
    const args = { z: 1, a: { y: 2, x: 3 } }
    const res = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'list_applications', arguments: args, request_id: 'req-l0' }),
    )
    expect(res).toMatchObject({
      decision: 'allow',
      code: 'ALLOWED',
      tier: 'L0',
      rule: 'L0:mcp:coolify.list_applications',
      request_id: 'req-l0',
    })
    expect(prompts).toHaveLength(0)
    const canonical = canonicalJson(args)
    expect(audit).toMatchObject([
      {
        event: 'approval.audit',
        kind: 'mcp',
        server: 'coolify',
        tool: 'list_applications',
        decision: 'allow',
        code: 'ALLOWED',
        source: 'l0',
        tier: 'L0',
        rule: 'L0:mcp:coolify.list_applications',
        agent: 'infra',
        room_id: ROOM,
        thread_root: THREAD,
        args_sha256: sha256Hex(canonical),
      },
    ])
    expect(audit[0]!.args).toContain('"a": {')
    expect(JSON.stringify(audit)).not.toContain(cred)
  })

  it('bounds audit args with an explicit truncation marker while keeping the full SHA-256', async () => {
    const { gate, cred, audit } = makeGate()
    const args: Record<string, string> = {}
    for (let i = 0; i < 300; i++) args[`key_${String(i).padStart(3, '0')}`] = 'abcdef'
    const validation = validateMcpArguments(args)
    expect(validation.ok).toBe(true)
    const res = await gate.authorize(
      mcpReq(cred, { arguments: args, tool: 'list_applications' }),
    )
    expect(res.decision).toBe('allow')
    const record = audit.at(-1)!
    expect(String(record.args).length).toBeLessThanOrEqual(MCP_AUDIT_ARGS_MAX_CHARS)
    expect(String(record.args)).toContain('characters omitted]')
    if (validation.ok) expect(record.args_sha256).toBe(validation.sha256)
  })
})

describe('ApprovalGate — MCP L1 prompts, grants, TTL, scope and revocation', () => {
  it('prompts a reversible MCP mutation and allows once with full prompt fields', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const outcomes: string[] = []
    const { gate, cred, audit } = makeGate({
      hooks: {
        prompt: async (r) => { prompts.push(r); return 'allow-once' },
        postOutcome: async (o) => { outcomes.push(o.outcome) },
      },
    })
    const args = { action: 'update', uuid: 'app-1' }
    const res = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'application', arguments: args }),
    )
    expect(res).toMatchObject({
      decision: 'allow',
      code: 'ALLOWED',
      tier: 'L1',
      rule: 'L1:mcp:coolify.application.update',
    })
    expect(res.grant_id).toBeUndefined()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({
      kind: 'mcp',
      tier: 'L1',
      server: 'coolify',
      tool: 'application',
      arguments: { action: 'update', uuid: 'app-1' },
      agentName: 'infra',
      roomId: ROOM,
      threadRoot: THREAD,
      grantTtlMs: 900_000,
    })
    expect(outcomes).toEqual(['allow-once'])
    expect(audit.at(-1)).toMatchObject({
      kind: 'mcp',
      server: 'coolify',
      tool: 'application',
      decision: 'allow',
      source: 'prompt',
      tier: 'L1',
    })
  })

  it('creates a grant on 🔁 scoped to (room, thread, agent, server), isolated from SSH and other servers', async () => {
    let promptCalls = 0
    const receipts: ApprovalGrant[] = []
    const { gate, cred, issue, audit, setNow } = makeGate({
      hooks: {
        prompt: async () => { promptCalls++; return 'grant' },
        postGrantReceipt: async (grant) => {
          receipts.push(grant)
          return `$receipt-${receipts.length}`
        },
        postGrantRevoked: async () => {},
      },
      config: { classifyShell: (() => SHELL_L1) as never },
    })
    // Rebuild with shell classifier returning L1 for SSH test below.
    const shellGate = new ApprovalGate({
      config: baseConfig(),
      classifyShell: () => SHELL_L1,
      now: () => 1_000,
      randomUUID: () => 'shell-id',
      randomToken: () => 'sess-shell-cred',
      audit: () => {},
    })
    shellGate.attachHooks({ prompt: async () => 'grant', postGrantReceipt: async () => '$ssh-receipt' })
    const shellCred = shellGate.issueSessionToken({
      agentName: 'infra',
      roomId: ROOM,
      threadRoot: THREAD,
      sessionKey: '$shell',
    })
    const sshGrant = await shellGate.authorize({
      session_token: shellCred,
      tool: 'run-command',
      profile: 'coolify',
      command: 'systemctl restart x',
    })
    expect(sshGrant).toMatchObject({ decision: 'allow', tier: 'L1', grant_id: 'shell-id' })
    expect(shellGate.grants.list()[0]).toMatchObject({ kind: 'ssh', profile: 'coolify' })

    const first = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'application', arguments: { action: 'update' } }),
    )
    expect(first).toMatchObject({
      decision: 'allow',
      tier: 'L1',
      grant_expires_at: '1970-01-01T00:15:01.000Z',
    })
    expect(first.grant_id).toBeTruthy()
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({ kind: 'mcp', server: 'coolify', profile: 'coolify' })
    expect(gate.grants.getById(first.grant_id!)?.receiptEventId).toBe('$receipt-1')
    expect(audit.filter((r) => r.event === 'approval.grant')).toMatchObject([
      { action: 'created', kind: 'mcp', server: 'coolify', grant_id: first.grant_id },
    ])

    // Same server L1 reuses grant with no prompt.
    const second = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'deploy', arguments: { tag_or_uuid: 'a' } }),
    )
    expect(second).toMatchObject({ decision: 'allow', tier: 'L1', grant_id: first.grant_id })
    expect(promptCalls).toBe(1)

    // Different MCP server still prompts.
    await gate.authorize(
      mcpReq(cred, { server: 'ha', tool: 'intent__HassTurnOn', arguments: { name: 'light' } }),
    )
    expect(promptCalls).toBe(2)

    // Different thread, agent, or room still prompts.
    const otherThreadCred = issue({ agentName: 'infra', threadRoot: '$other' })
    await gate.authorize(mcpReq(otherThreadCred, { tool: 'deploy' }))
    expect(promptCalls).toBe(3)
    const devCred = issue({ agentName: 'dev', server: 'github' })
    // dev is only allowed github, so use github L1.
    await gate.authorize(
      mcpReq(devCred, { server: 'github', tool: 'create_branch', arguments: { branch: 'x' } }),
    )
    expect(promptCalls).toBe(4)
    const otherRoomCred = issue({ agentName: 'infra', roomId: '!other:room' })
    await gate.authorize(mcpReq(otherRoomCred, { tool: 'deploy' }))
    expect(promptCalls).toBe(5)

    // L2 and unknown on the granted server never use the grant.
    const l2 = await gate.authorize(
      mcpReq(cred, {
        server: 'coolify',
        tool: 'application',
        arguments: { action: 'delete', uuid: 'x' },
      }),
    )
    expect(l2.tier).toBe('L2')
    expect(l2.grant_id).toBeUndefined()
    expect(promptCalls).toBe(6)
    const unknown = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'mystery', arguments: {} }),
    )
    expect(unknown.tier).toBe('unknown')
    expect(unknown.grant_id).toBeUndefined()
    expect(promptCalls).toBe(7)

    // TTL expiry: after 15 min the next L1 prompts again.
    setNow(901_000 + 1)
    await gate.authorize(mcpReq(cred, { tool: 'deploy' }))
    expect(promptCalls).toBe(8)

    // Revoke by receipt only for the owner.
    await gate.revokeGrantByReceipt('$receipt-1', '@agent.dev:mariocake.de')
    const live = gate.grants.list()[0]
    expect(live).toBeTruthy()
  })

  it('revokes MCP grants by receipt and thread and audits the revocation', async () => {
    const revoked: string[] = []
    const { gate, cred, audit } = makeGate({
      hooks: {
        prompt: async () => 'grant',
        postGrantReceipt: async () => '$mcp-receipt',
        postGrantRevoked: async (grant) => { revoked.push(grant.id) },
      },
    })
    const res = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update' } }),
    )
    expect(await gate.revokeGrantByReceipt('$mcp-receipt', '@agent.dev:mariocake.de')).toBe(false)
    expect(await gate.revokeGrantByReceipt('$mcp-receipt', OWNER)).toBe(true)
    expect(revoked).toEqual([res.grant_id])
    expect(gate.grants.list()).toEqual([])
    expect(audit.filter((r) => r.event === 'approval.grant' && r.action === 'revoked')).toMatchObject([
      { grant_id: res.grant_id, kind: 'mcp', server: 'coolify' },
    ])

    const second = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update' } }),
    )
    expect(second.grant_id).toBeTruthy()
    const threadRevoked = await gate.revokeGrantsInThread(ROOM, THREAD, OWNER)
    expect(threadRevoked.map((g) => g.id)).toEqual([second.grant_id])
  })

  it('expires/replaces grants per scope and keeps one active per server scope', async () => {
    const { gate, cred, setNow } = makeGate({
      hooks: { prompt: async () => 'grant', postGrantReceipt: async () => '$r' },
    })
    const first = await gate.authorize(mcpReq(cred, { tool: 'deploy' }))
    expect(first.grant_id).toBeTruthy()
    setNow(901_000)
    // Expired -> prompts again and creates a replacement.
    const second = await gate.authorize(mcpReq(cred, { tool: 'deploy' }))
    expect(second.grant_id).toBeTruthy()
    expect(second.grant_id).not.toBe(first.grant_id)
    expect(gate.grants.list()).toHaveLength(1)
  })
})

describe('ApprovalGate — MCP deny, L2, unknown, allowlist, validation, malformed arguments', () => {
  it('denies an L1 mutation after owner deny and posts outcome', async () => {
    const outcomes: string[] = []
    const { gate, cred, audit } = makeGate({
      hooks: {
        prompt: async () => 'deny',
        postOutcome: async (o) => { outcomes.push(o.outcome) },
      },
    })
    const res = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update' } }),
    )
    expect(res).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED', tier: 'L1' })
    expect(outcomes).toEqual(['deny'])
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', source: 'prompt', kind: 'mcp' })
  })

  it('times out MCP prompts fail-closed', async () => {
    const { gate, cred, audit } = makeGate({
      config: { prompt_timeout_seconds: 0.01 },
      hooks: {
        prompt: () => new Promise<GatePromptAnswer>(() => {}),
      },
    })
    const res = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update' } }),
    )
    expect(res).toMatchObject({ decision: 'deny', code: 'APPROVAL_TIMEOUT', tier: 'L1' })
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', source: 'timeout' })
  })

  it('L2 requires one-shot confirmation and never accepts a grant answer', async () => {
    const prompts: ApprovalPromptRequest[] = []
    let answer: GatePromptAnswer = 'grant'
    const { gate, cred, issue } = makeGate({
      hooks: {
        prompt: async (r) => { prompts.push(r); return answer },
      },
    })
    // Active L1 grant does not cover L2.
    await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update' } }),
    )
    expect(gate.grants.list()).toHaveLength(1)
    answer = 'allow-once'
    const res = await gate.authorize(
      mcpReq(cred, {
        tool: 'application',
        arguments: { action: 'delete', uuid: 'x' },
      }),
    )
    expect(res).toMatchObject({ decision: 'allow', tier: 'L2' })
    expect(res.grant_id).toBeUndefined()
    expect(prompts.at(-1)).toMatchObject({ kind: 'mcp', tier: 'L2', tool: 'application' })
    answer = 'grant'
    const denied = await gate.authorize(
      mcpReq(cred, {
        tool: 'application',
        arguments: { action: 'delete', uuid: 'y' },
      }),
    )
    expect(denied.decision).toBe('deny')
    expect(gate.grants.list()).toHaveLength(1)
    void issue
  })

  it('hard-denies the policy deny list without prompting and posts hard-deny statement', async () => {
    let promptCalls = 0
    const hardDeny: Array<{ request: ApprovalPromptRequest; classification: Classification }> = []
    const { gate, cred, audit } = makeGate({
      hooks: {
        prompt: async () => { promptCalls++; return 'allow-once' },
        postHardDeny: async (request, classification) => {
          hardDeny.push({ request, classification })
        },
      },
    })
    const res = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'system', arguments: { action: 'disable_api' } }),
    )
    expect(res).toMatchObject({
      decision: 'deny',
      code: 'POLICY_DENIED',
      tier: 'L2',
      rule: 'deny:mcp:coolify.system.disable_api',
    })
    expect(promptCalls).toBe(0)
    expect(hardDeny).toHaveLength(1)
    expect(hardDeny[0]!.request).toMatchObject({
      kind: 'mcp',
      server: 'coolify',
      tool: 'system',
      arguments: { action: 'disable_api' },
    })
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', source: 'hard-deny', kind: 'mcp' })
  })

  it('unknown MCP tool prompts as unclassified and never grants', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const { gate, cred } = makeGate({
      hooks: { prompt: async (r) => { prompts.push(r); return 'allow-once' } },
    })
    const res = await gate.authorize(mcpReq(cred, { tool: 'mystery_tool', arguments: { x: 1 } }))
    expect(res).toMatchObject({ decision: 'allow', tier: 'unknown', rule: 'unknown:mcp:tool:coolify.mystery_tool' })
    expect(prompts[0]).toMatchObject({ kind: 'mcp', tier: 'unknown', server: 'coolify', tool: 'mystery_tool' })
    expect(res.grant_id).toBeUndefined()
  })

  it('enforces the per-agent MCP server allowlist and session token binding', async () => {
    let promptCalls = 0
    const { gate, cred, issue, audit } = makeGate({
      hooks: { prompt: async () => { promptCalls++; return 'allow-once' } },
    })
    // infra is allowed coolify+ha, not github.
    const notAllowed = await gate.authorize(
      mcpReq(cred, { server: 'github', tool: 'get_me', arguments: {} }),
    )
    expect(notAllowed).toMatchObject({ decision: 'deny', code: 'MCP_SERVER_NOT_ALLOWED' })
    expect(promptCalls).toBe(0)
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', kind: 'mcp', server: 'github' })

    const devCred = issue({ agentName: 'dev' })
    expect(
      await gate.authorize(mcpReq(devCred, { server: 'coolify', tool: 'list_applications', arguments: {} })),
    ).toMatchObject({ decision: 'deny', code: 'MCP_SERVER_NOT_ALLOWED' })
    expect(
      await gate.authorize(mcpReq(devCred, { server: 'github', tool: 'list_issues', arguments: {} })),
    ).toMatchObject({ decision: 'allow', tier: 'L0' })

    const noMcpCred = issue({ agentName: 'reviewer' })
    expect(
      await gate.authorize(mcpReq(noMcpCred, { server: 'github', tool: 'list_issues', arguments: {} })),
    ).toMatchObject({ decision: 'deny', code: 'MCP_SERVER_NOT_ALLOWED' })
    expect(
      await gate.authorize(mcpReq('bogus-credential', { server: 'coolify', tool: 'list_applications', arguments: {} })),
    ).toMatchObject({ decision: 'deny', code: 'UNAUTHENTICATED_SESSION' })
    expect(promptCalls).toBe(0)
  })

  it('rejects malformed/oversized arguments and invalid request shapes fail-closed without prompting', async () => {
    let promptCalls = 0
    const { gate, cred, audit } = makeGate({
      hooks: { prompt: async () => { promptCalls++; return 'allow-once' } },
    })
    expect(
      await gate.authorize(mcpReq(cred, { arguments: ['not-object'] })),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_ARGUMENTS' })
    expect(
      await gate.authorize(mcpReq(cred, { arguments: 'string' })),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_ARGUMENTS' })
    expect(
      await gate.authorize(mcpReq(cred, { arguments: undefined })),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_REQUEST' })
    expect(
      await gate.authorize(mcpReq(cred, { server: 'bad server/name' })),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_REQUEST' })
    expect(
      await gate.authorize(mcpReq(cred, { tool: '' })),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_REQUEST' })
    expect(
      await gate.authorize(mcpReq(cred, { arguments: { big: 'x'.repeat(40_000) } })),
    ).toMatchObject({ decision: 'deny', code: 'ARGUMENTS_TOO_LONG' })
    expect(
      await gate.authorize(mcpReq(cred, { arguments: { value: Number.NaN } })),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_ARGUMENTS' })
    expect(
      await gate.authorize(
        mcpReq(cred, {
          tool: 'service',
          arguments: JSON.parse('{"__proto__":{"action":"list_containers"}}'),
        }),
      ),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_ARGUMENTS' })
    expect(
      await gate.authorize({ ...mcpReq(cred), kind: 'unknown-kind' }),
    ).toMatchObject({ decision: 'deny', code: 'INVALID_REQUEST' })
    expect(promptCalls).toBe(0)
    expect(audit.some((r) => r.code === 'ARGUMENTS_TOO_LONG')).toBe(true)
  })

  it('validates session bearer + server allowlist without prompting', () => {
    const { gate, cred, issue } = makeGate()
    expect(gate.validateSession(sessionInput(cred, 'coolify'))).toMatchObject({
      ok: true,
      agent: 'infra',
      server: 'coolify',
    })
    expect(gate.validateSession(sessionInput(cred, 'ha'))).toMatchObject({ ok: true })
    expect(gate.validateSession(sessionInput(cred, 'github'))).toMatchObject({
      ok: false,
      code: 'MCP_SERVER_NOT_ALLOWED',
    })
    expect(gate.validateSession(sessionInput(cred))).toMatchObject({ ok: true, agent: 'infra' })
    expect(gate.validateSession(sessionInput('bogus', 'coolify'))).toMatchObject({
      ok: false,
      code: 'UNAUTHENTICATED_SESSION',
    })
    expect(gate.validateSession(sessionInput(cred, 'bad/name'))).toMatchObject({
      ok: false,
      code: 'INVALID_REQUEST',
    })
    expect(gate.validateSession(null)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' })
    const devCred = issue({ agentName: 'dev' })
    expect(gate.validateSession(sessionInput(devCred, 'github'))).toMatchObject({
      ok: true,
      agent: 'dev',
    })
    gate.revokeSessionTokens('infra', `${THREAD}|$call`)
    expect(gate.validateSession(sessionInput(cred, 'coolify'))).toMatchObject({
      ok: false,
      code: 'UNAUTHENTICATED_SESSION',
    })
  })

  it('enforces token scoping: MCP-only tokens cannot use SSH and scoped MCP tokens stay within their servers', async () => {
    const { gate } = makeGate({ hooks: { prompt: async () => 'allow-once' } })
    const mcpOnlyCred = gate.issueSessionToken({
      agentName: 'infra',
      roomId: ROOM,
      threadRoot: THREAD,
      sessionKey: '$mcp-only',
      sshBroker: false,
      mcpServers: ['coolify'],
    })
    const sshRequest = {
      [SESSION_FIELD]: mcpOnlyCred,
      tool: 'run-command',
      profile: 'coolify',
      command: 'systemctl restart x',
    }
    const sshDenied = await gate.authorize(sshRequest)
    expect(sshDenied).toMatchObject({ decision: 'deny', code: 'UNAUTHORIZED_SESSION_SCOPE' })
    const scopedCred = gate.issueSessionToken({
      agentName: 'infra',
      roomId: ROOM,
      threadRoot: THREAD,
      sessionKey: '$scoped',
      mcpServers: ['ha'],
    })
    expect(gate.validateSession(sessionInput(scopedCred, 'coolify'))).toMatchObject({
      ok: false,
      code: 'MCP_SERVER_NOT_ALLOWED',
    })
    const mcpDenied = await gate.authorize(
      mcpReq(scopedCred, { server: 'coolify', tool: 'list_applications', arguments: {} }),
    )
    expect(mcpDenied).toMatchObject({ decision: 'deny', code: 'MCP_SERVER_NOT_ALLOWED' })
    expect(gate.validateSession(sessionInput(mcpOnlyCred, 'coolify'))).toMatchObject({ ok: true })
  })

  it('fails closed when no prompt hooks are attached', async () => {
    const config = baseConfig()
    const audit: Array<Record<string, unknown>> = []
    const gate = new ApprovalGate({
      config,
      classifyShell: () => SHELL_L0,
      audit: (r) => audit.push(r as unknown as Record<string, unknown>),
    })
    const cred = gate.issueSessionToken({
      agentName: 'infra',
      roomId: ROOM,
      threadRoot: THREAD,
      sessionKey: '$s',
    })
    const res = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update' } }),
    )
    expect(res).toMatchObject({ decision: 'deny', code: 'GATE_UNAVAILABLE' })
    expect(audit.at(-1)).toMatchObject({ source: 'fail-closed', kind: 'mcp' })
  })

  it('denies when the prompt transport throws', async () => {
    const { gate, cred } = makeGate({
      hooks: { prompt: async () => { throw new Error('matrix down') } },
    })
    const res = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update' } }),
    )
    expect(res).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED' })
  })
})
