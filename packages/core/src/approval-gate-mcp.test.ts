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
  decision: 'auto-allow',
  rule: 'L1:systemctl-restart',
  reason: 'systemctl restart mutates',
  denied: false,
  unclassified: false,
}
const SHELL_L2: Classification = {
  tier: 'L2',
  decision: 'prompt',
  rule: 'L2:rm',
  reason: 'rm removes files',
  denied: false,
  unclassified: false,
}

function baseConfig(overrides: Partial<ApprovalConfig> = {}): ApprovalConfig {
  return {
    owners: [OWNER],
    broker_name: 'ssh',
    broker_agents: [],
    grant_ttl_seconds: 900,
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

describe('ApprovalGate — MCP default allow and audit', () => {
  it('auto-allows L0 read-only MCP tools with audit fields and no prompt', async () => {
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
        source: 'auto-allow',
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

  it('auto-allows L1 mutations and unknown MCP tools/actions with audit, no prompt and no grant', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const { gate, cred, audit } = makeGate({
      hooks: { prompt: async (r) => { prompts.push(r); return 'deny' } },
    })
    const l1 = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update', uuid: 'x' } }),
    )
    expect(l1).toMatchObject({
      decision: 'allow',
      code: 'ALLOWED',
      tier: 'L1',
      rule: 'L1:mcp:coolify.application.update',
    })
    const unknownTool = await gate.authorize(
      mcpReq(cred, { tool: 'mystery_tool', arguments: { x: 1 } }),
    )
    expect(unknownTool).toMatchObject({
      decision: 'allow',
      tier: 'unknown',
      rule: 'unknown:mcp:tool:coolify.mystery_tool',
    })
    const unknownAction = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'mystery' } }),
    )
    expect(unknownAction).toMatchObject({
      decision: 'allow',
      tier: 'unknown',
      rule: 'unknown:mcp:action:coolify.application.mystery',
    })
    const repeat = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update', uuid: 'y' } }),
    )
    expect(repeat).toMatchObject({ decision: 'allow', tier: 'L1' })
    expect(repeat.grant_id).toBeUndefined()
    expect(prompts).toHaveLength(0)
    expect(gate.grants.list()).toEqual([])
    expect(audit.filter((r) => r.source === 'auto-allow')).toHaveLength(4)
  })

  it('auto-allows MCP L1 calls without a prompt transport', async () => {
    const audit: Array<Record<string, unknown>> = []
    const gate = new ApprovalGate({
      config: baseConfig(),
      classifyShell: () => SHELL_L1,
      audit: (r) => audit.push(r as unknown as Record<string, unknown>),
    })
    const cred = gate.issueSessionToken({
      agentName: 'infra',
      roomId: ROOM,
      threadRoot: THREAD,
      sessionKey: '$s',
    })
    const res = await gate.authorize(
      mcpReq(cred, { tool: 'application', arguments: { action: 'update', uuid: 'x' } }),
    )
    expect(res).toMatchObject({ decision: 'allow', tier: 'L1' })
    expect(audit).toMatchObject([{ decision: 'allow', source: 'auto-allow' }])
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

describe('ApprovalGate — MCP destructive ask list', () => {
  it('asks one-shot 🔥 for destructive L2 actions and allows once after owner approval', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const outcomes: string[] = []
    const { gate, cred, audit } = makeGate({
      hooks: {
        prompt: async (r) => { prompts.push(r); return 'allow-once' },
        postOutcome: async (o) => { outcomes.push(o.outcome) },
      },
    })
    const args = { action: 'delete', uuid: 'app-1' }
    const res = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'application', arguments: args }),
    )
    expect(res).toMatchObject({
      decision: 'allow',
      code: 'ALLOWED',
      tier: 'L2',
      rule: 'L2:mcp:coolify.application.delete',
    })
    expect(res.grant_id).toBeUndefined()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatchObject({
      kind: 'mcp',
      tier: 'L2',
      server: 'coolify',
      tool: 'application',
      arguments: { action: 'delete', uuid: 'app-1' },
      agentName: 'infra',
      roomId: ROOM,
      threadRoot: THREAD,
    })
    expect(prompts[0]).not.toHaveProperty('expiresAt')
    expect(outcomes).toEqual(['allow-once'])
    expect(audit.at(-1)).toMatchObject({
      kind: 'mcp',
      server: 'coolify',
      tool: 'application',
      decision: 'allow',
      source: 'prompt',
      tier: 'L2',
    })
    expect(gate.grants.list()).toEqual([])
  })

  it('asks for Coolify API disable instead of hard-denying, and supports deny/failure', async () => {
    const prompts: ApprovalPromptRequest[] = []
    let answer: GatePromptAnswer = 'allow-once'
    const { gate, cred, audit } = makeGate({
      hooks: {
        prompt: async (r) => { prompts.push(r); return answer },
      },
    })
    const allowed = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'system', arguments: { action: 'disable_api' } }),
    )
    expect(allowed).toMatchObject({
      decision: 'allow',
      tier: 'L2',
      rule: 'L2:mcp:coolify.system.disable_api',
    })
    expect(prompts).toHaveLength(1)

    answer = 'deny'
    const denied = await gate.authorize(
      mcpReq(cred, { server: 'coolify', tool: 'system', arguments: { action: 'disable_api' } }),
    )
    expect(denied).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED', tier: 'L2' })
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', source: 'prompt', kind: 'mcp' })

    const failing = makeGate({
      hooks: { prompt: async () => { throw new Error('matrix down') } },
    })
    expect(
      await failing.gate.authorize(
        mcpReq(failing.cred, {
          server: 'coolify',
          tool: 'application',
          arguments: { action: 'delete' },
        }),
      ),
    ).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED' })
    expect(failing.audit.at(-1)).toMatchObject({ source: 'fail-closed' })

    const invalid = makeGate({
      hooks: { prompt: async () => 'grant' as unknown as GatePromptAnswer },
    })
    expect(
      await invalid.gate.authorize(
        mcpReq(invalid.cred, {
          server: 'coolify',
          tool: 'application',
          arguments: { action: 'delete' },
        }),
      ),
    ).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED' })
    expect(invalid.gate.grants.list()).toEqual([])
  })

  it('asks for sensitive-argument guards such as reveal=true', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const { gate, cred } = makeGate({
      hooks: { prompt: async (r) => { prompts.push(r); return 'allow-once' } },
    })
    const unsafe = await gate.authorize(
      mcpReq(cred, {
        server: 'coolify',
        tool: 'get_application',
        arguments: { uuid: 'x', reveal: true },
      }),
    )
    expect(unsafe).toMatchObject({
      decision: 'allow',
      tier: 'L2',
      rule: 'L2:mcp:sensitive:coolify.get_application.reveal',
    })
    expect(prompts).toHaveLength(1)
    const safe = await gate.authorize(
      mcpReq(cred, {
        server: 'coolify',
        tool: 'get_application',
        arguments: { uuid: 'x', reveal: false },
      }),
    )
    expect(safe).toMatchObject({ decision: 'allow', tier: 'L0' })
    expect(prompts).toHaveLength(1)
  })

  it('waits indefinitely for the owner on destructive MCP calls (no timeout fires)', async () => {
    let resolvePrompt!: (answer: GatePromptAnswer) => void
    let promptCalls = 0
    const { gate, cred } = makeGate({
      hooks: {
        prompt: () => {
          promptCalls++
          return new Promise<GatePromptAnswer>((resolve) => {
            resolvePrompt = resolve
          })
        },
      },
    })
    let settled = false
    const pending = gate
      .authorize(
        mcpReq(cred, {
          server: 'coolify',
          tool: 'application',
          arguments: { action: 'delete' },
        }),
      )
      .then((res) => {
        settled = true
        return res
      })
    await new Promise((r) => setTimeout(r, 50))
    expect(promptCalls).toBe(1)
    expect(settled).toBe(false)
    resolvePrompt('allow-once')
    expect(await pending).toMatchObject({ decision: 'allow', tier: 'L2' })
  })

  it('fails closed when no prompt hooks are attached for a destructive MCP call', async () => {
    const audit: Array<Record<string, unknown>> = []
    const gate = new ApprovalGate({
      config: baseConfig(),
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
      mcpReq(cred, { tool: 'application', arguments: { action: 'delete' } }),
    )
    expect(res).toMatchObject({ decision: 'deny', code: 'GATE_UNAVAILABLE' })
    expect(audit.at(-1)).toMatchObject({ source: 'fail-closed', kind: 'mcp' })
  })
})

describe('ApprovalGate — MCP allowlist, validation, malformed arguments and scoping', () => {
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

  it('auto-allows non-destructive shell actions through SSH without prompting', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const { gate, cred, audit } = makeGate({
      hooks: { prompt: async (r) => { prompts.push(r); return 'allow-once' } },
    })
    const res = await gate.authorize({
      session_token: cred,
      tool: 'run-command',
      profile: 'coolify',
      command: 'systemctl restart nginx',
    })
    expect(res).toMatchObject({ decision: 'allow', tier: 'L1' })
    expect(prompts).toHaveLength(0)
    expect(audit.at(-1)).toMatchObject({ decision: 'allow', source: 'auto-allow', tier: 'L1' })
  })

  it('asks one-shot 🔥 for destructive shell actions through SSH', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const { gate, cred, audit } = makeGate({
      classifyShell: () => SHELL_L2,
      hooks: { prompt: async (r) => { prompts.push(r); return 'allow-once' } },
    })
    const res = await gate.authorize({
      session_token: cred,
      tool: 'run-command',
      profile: 'coolify',
      command: 'rm -rf /tmp/x',
    })
    expect(res).toMatchObject({ decision: 'allow', tier: 'L2', rule: 'L2:rm' })
    expect(prompts).toHaveLength(1)
    expect(audit.at(-1)).toMatchObject({ decision: 'allow', source: 'prompt', tier: 'L2' })
  })
})
