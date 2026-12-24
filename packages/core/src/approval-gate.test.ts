import { describe, expect, it } from 'vitest'
import { ApprovalGate } from './approval-gate.js'
import { APPROVAL_PROMPT_ACTION_LIMIT_CHARS } from './approval-types.js'
import type {
  ApprovalConfig,
  ApprovalGateHooks,
  ApprovalPromptRequest,
  Classification,
  GatePromptAnswer,
} from './approval-types.js'

const OWNER = '@mario:mariocake.de'

function baseConfig(overrides: Partial<ApprovalConfig> = {}): ApprovalConfig {
  return {
    owners: [OWNER],
    broker_name: 'ssh',
    broker_agents: [],
    grant_ttl_seconds: 900,
    profiles: {
      maripop: { posture: 'permissive' },
    },
    agents: {},
    ...overrides,
  }
}

function classifyByCommand(command: string): Classification {
  if (command === 'id -u' || command.startsWith('ls ')) {
    return {
      tier: 'L0',
      decision: 'auto-allow',
      rule: 'L0:id',
      reason: 'id is read-only',
      denied: false,
      unclassified: false,
    }
  }
  if (command === 'rm -rf /') {
    return {
      tier: 'L2',
      decision: 'prompt',
      rule: 'deny:rm-root',
      reason: 'recursive rm of / is dangerous',
      denied: false,
      unclassified: false,
    }
  }
  if (command.startsWith('rm ')) {
    return {
      tier: 'L2',
      decision: 'prompt',
      rule: 'L2:rm',
      reason: 'rm removes files',
      denied: false,
      unclassified: false,
    }
  }
  if (command.startsWith('systemctl restart')) {
    return {
      tier: 'L1',
      decision: 'auto-allow',
      rule: 'L1:systemctl-restart',
      reason: 'systemctl restart mutates service state',
      denied: false,
      unclassified: false,
    }
  }
  return {
    tier: 'unknown',
    decision: 'auto-allow',
    rule: 'unknown:command',
    reason: 'not understood',
    denied: false,
    unclassified: true,
  }
}

function makeGate(opts: {
  config?: Partial<ApprovalConfig>
  now?: () => number
  hooks?: Partial<ApprovalGateHooks>
  audit?: (record: unknown) => void
} = {}) {
  let now = opts.now ? opts.now() : 1_000
  let id = 0
  let tok = 0
  const audit: unknown[] = []
  const readNow = opts.now ?? (() => now)
  const gate = new ApprovalGate({
    config: baseConfig(opts.config),
    classifyShell: (command) => classifyByCommand(command),
    now: readNow,
    randomUUID: () => `id-${++id}`,
    randomToken: () => `session-token-${++tok}`,
    audit: opts.audit ?? ((r) => audit.push(r)),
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
  const token = gate.issueSessionToken({
    agentName: 'infra',
    roomId: '!room:mariocake.de',
    threadRoot: '$thread',
    sessionKey: '$thread',
  })
  return {
    gate,
    hooks,
    token,
    audit,
    setNow: (v: number) => {
      now = v
    },
    now: () => now,
  }
}

function req(token: string, extra: Record<string, unknown> = {}) {
  return {
    session_token: token,
    tool: 'run-command',
    profile: 'coolify',
    command: 'systemctl restart nginx',
    request_id: 'req-1',
    ...extra,
  }
}

describe('ApprovalGate — default allow with audit', () => {
  it('auto-allows L0 read-only commands with audit only and no prompt', async () => {
    const prompt = { calls: [] as ApprovalPromptRequest[] }
    const { gate, token, audit } = makeGate({
      hooks: { prompt: async (r) => { prompt.calls.push(r); return 'deny' } },
    })
    const res = await gate.authorize(req(token, { command: 'id -u' }))
    expect(res).toMatchObject({ decision: 'allow', code: 'ALLOWED', tier: 'L0', rule: 'L0:id' })
    expect(prompt.calls).toHaveLength(0)
    expect(audit).toMatchObject([
      {
        event: 'approval.audit',
        decision: 'allow',
        code: 'ALLOWED',
        source: 'auto-allow',
        tier: 'L0',
        rule: 'L0:id',
        tool: 'run-command',
        profile: 'coolify',
        agent: 'infra',
        room_id: '!room:mariocake.de',
        thread_root: '$thread',
        command: 'id -u',
      },
    ])
    expect(JSON.stringify(audit)).not.toContain(token)
  })

  it('auto-allows L1 mutations and unknown commands with audit, no prompt and no grant', async () => {
    const seen: ApprovalPromptRequest[] = []
    const { gate, token, audit } = makeGate({
      hooks: { prompt: async (r) => { seen.push(r); return 'deny' } },
    })
    const l1 = await gate.authorize(req(token, { command: 'systemctl restart nginx' }))
    expect(l1).toMatchObject({
      decision: 'allow',
      code: 'ALLOWED',
      tier: 'L1',
      rule: 'L1:systemctl-restart',
    })
    const unknown = await gate.authorize(req(token, { command: 'mystery --flag' }))
    expect(unknown).toMatchObject({
      decision: 'allow',
      code: 'ALLOWED',
      tier: 'unknown',
      rule: 'unknown:command',
    })
    expect(seen).toHaveLength(0)
    expect(gate.grants.list()).toEqual([])
    expect(audit).toMatchObject([
      { decision: 'allow', code: 'ALLOWED', source: 'auto-allow', tier: 'L1' },
      { decision: 'allow', code: 'ALLOWED', source: 'auto-allow', tier: 'unknown' },
    ])
  })

  it('auto-allows non-destructive calls even with no prompt transport attached', async () => {
    let id = 0
    let tok = 0
    const audit: unknown[] = []
    const gate = new ApprovalGate({
      config: baseConfig(),
      classifyShell: classifyByCommand as never,
      randomUUID: () => `id-${++id}`,
      randomToken: () => `session-token-${++tok}`,
      audit: (r) => audit.push(r),
    })
    const token = gate.issueSessionToken({
      agentName: 'infra',
      roomId: '!room:mariocake.de',
      threadRoot: '$thread',
      sessionKey: '$thread',
    })
    const res = await gate.authorize(req(token, { command: 'systemctl restart nginx' }))
    expect(res).toMatchObject({ decision: 'allow', code: 'ALLOWED', tier: 'L1' })
    expect(audit).toMatchObject([{ decision: 'allow', source: 'auto-allow' }])
  })
})

describe('ApprovalGate — destructive ask list (one-shot 🔥)', () => {
  it('prompts previous hard-deny patterns once (rm -rf /) and allows after owner approval', async () => {
    const seen: ApprovalPromptRequest[] = []
    const outcomes: Array<{ outcome: string; request: ApprovalPromptRequest }> = []
    const hardDeny: unknown[] = []
    const { gate, token, audit } = makeGate({
      hooks: {
        prompt: async (r) => { seen.push(r); return 'allow-once' },
        postOutcome: async (o) => { outcomes.push({ outcome: o.outcome, request: o.request }) },
        postHardDeny: async (...args) => { hardDeny.push(args) },
      },
    })
    const res = await gate.authorize(req(token, { command: 'rm -rf /' }))
    expect(res).toMatchObject({
      decision: 'allow',
      code: 'ALLOWED',
      tier: 'L2',
      rule: 'deny:rm-root',
    })
    expect(res.grant_id).toBeUndefined()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      tier: 'L2',
      tool: 'run-command',
      brokerName: 'ssh',
      profile: 'coolify',
      agentName: 'infra',
      roomId: '!room:mariocake.de',
      threadRoot: '$thread',
      command: 'rm -rf /',
    })
    expect(seen[0]).not.toHaveProperty('expiresAt')
    expect(seen[0]).not.toHaveProperty('grantTtlMs')
    expect(hardDeny).toHaveLength(0)
    expect(outcomes.map((o) => o.outcome)).toEqual(['allow-once'])
    expect(audit).toMatchObject([{ decision: 'allow', source: 'prompt', tier: 'L2' }])
  })

  it('prompts destructive-command even for a harmless-looking command', async () => {
    const seen: ApprovalPromptRequest[] = []
    const { gate, token } = makeGate({
      hooks: { prompt: async (r) => { seen.push(r); return 'allow-once' } },
    })
    const res = await gate.authorize(
      req(token, { tool: 'destructive-command', command: 'id -u' }),
    )
    expect(res).toMatchObject({ decision: 'allow', tier: 'L2' })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.rule).toBe('L2:destructive-command')
  })

  it('denies after owner deny and fails closed when the prompter throws', async () => {
    const outcomes: string[] = []
    const { gate, token, audit } = makeGate({
      hooks: {
        prompt: async () => 'deny',
        postOutcome: async (o) => { outcomes.push(o.outcome) },
      },
    })
    expect(await gate.authorize(req(token, { command: 'rm -rf /tmp/x' }))).toMatchObject({
      decision: 'deny',
      code: 'APPROVAL_DENIED',
    })
    expect(outcomes).toEqual(['deny'])
    expect(audit).toMatchObject([{ decision: 'deny', source: 'prompt', tier: 'L2' }])

    const failing = makeGate({
      hooks: { prompt: async () => { throw new Error('matrix down') } },
    })
    expect(
      await failing.gate.authorize(req(failing.token, { command: 'rm -rf /tmp/x' })),
    ).toMatchObject({
      decision: 'deny',
      code: 'APPROVAL_DENIED',
      reason: 'approval prompt failed; failing closed',
    })
    expect(failing.audit).toMatchObject([{ decision: 'deny', source: 'fail-closed' }])
  })

  it('fails closed on an invalid prompt answer and cleans up the pending prompt', async () => {
    const cancelled: string[] = []
    const { gate, token, audit } = makeGate({
      hooks: {
        prompt: async () => 'grant' as unknown as GatePromptAnswer,
        cancelPrompt: (id) => { cancelled.push(id) },
      },
    })
    const res = await gate.authorize(req(token, { command: 'rm -rf /tmp/x' }))
    expect(res).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED' })
    expect(cancelled).toHaveLength(1)
    expect(gate.grants.list()).toEqual([])
    expect(audit).toMatchObject([{ decision: 'deny', source: 'fail-closed' }])
  })

  it('waits indefinitely for the owner (no timeout fires)', async () => {
    let resolvePrompt!: (answer: GatePromptAnswer) => void
    let promptCalls = 0
    const { gate, token, audit } = makeGate({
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
      .authorize(req(token, { command: 'rm -rf /tmp/x' }))
      .then((res) => {
        settled = true
        return res
      })
    await new Promise((r) => setTimeout(r, 50))
    expect(promptCalls).toBe(1)
    expect(settled).toBe(false)
    expect(gate.grants.list()).toEqual([])
    resolvePrompt('allow-once')
    expect(await pending).toMatchObject({ decision: 'allow', tier: 'L2' })
    expect(audit.at(-1)).toMatchObject({ decision: 'allow', source: 'prompt', tier: 'L2' })
    expect(JSON.stringify(audit)).not.toContain('APPROVAL_TIMEOUT')
  })

  it('fails closed when no Matrix prompt transport is attached for a destructive call', async () => {
    let id = 0
    let tok = 0
    const audit: unknown[] = []
    const gate = new ApprovalGate({
      config: baseConfig(),
      classifyShell: classifyByCommand as never,
      randomUUID: () => `id-${++id}`,
      randomToken: () => `session-token-${++tok}`,
      audit: (r) => audit.push(r),
    })
    const token = gate.issueSessionToken({
      agentName: 'infra',
      roomId: '!room:mariocake.de',
      threadRoot: '$thread',
      sessionKey: '$thread',
    })
    const res = await gate.authorize(req(token, { command: 'rm -rf /tmp/x' }))
    expect(res).toMatchObject({ decision: 'deny', code: 'GATE_UNAVAILABLE' })
    expect(audit).toMatchObject([{ decision: 'deny', source: 'fail-closed' }])
  })
})

describe('ApprovalGate — legacy grant revocation helpers', () => {
  it('revokes manually-created grants by receipt/thread only for the owner', async () => {
    const revoked: string[] = []
    const { gate, token, audit } = makeGate({
      hooks: { postGrantRevoked: async (grant) => { revoked.push(grant.id) } },
    })
    void token
    const grant = gate.grants.create({
      id: 'manual-grant',
      roomId: '!room:mariocake.de',
      threadRoot: '$thread',
      agentName: 'infra',
      profile: 'coolify',
      ttlMs: 900_000,
      now: 1_000,
    })
    gate.grants.setReceiptEventId(grant.id, '$receipt')
    expect(await gate.revokeGrantByReceipt('$receipt', '@agent.dev:mariocake.de')).toBe(false)
    expect(await gate.revokeGrantByReceipt('$receipt', OWNER)).toBe(true)
    expect(revoked).toEqual(['manual-grant'])
    expect(gate.grants.getById('manual-grant')).toBeUndefined()
    expect(
      audit.filter((r: any) => r.event === 'approval.grant' && r.action === 'revoked'),
    ).toHaveLength(1)

    const second = gate.grants.create({
      id: 'manual-grant-2',
      roomId: '!room:mariocake.de',
      threadRoot: '$thread',
      agentName: 'infra',
      profile: 'coolify',
      ttlMs: 900_000,
      now: 1_000,
    })
    expect(
      await gate.revokeGrantsInThread('!room:mariocake.de', '$thread', '@agent.infra:mariocake.de'),
    ).toEqual([])
    expect(
      (await gate.revokeGrantsInThread('!room:mariocake.de', '$thread', OWNER)).map((g) => g.id),
    ).toEqual([second.id])
  })
})

describe('ApprovalGate — auth and request validation', () => {
  it('rejects invalid requests, unknown tokens, revoked tokens and expired tokens', async () => {
    let now = 1_000
    const { gate, token, audit } = makeGate({ now: () => now })
    expect(await gate.authorize({ ...req(token), tool: undefined })).toMatchObject({
      decision: 'deny',
      code: 'INVALID_REQUEST',
    })
    expect(await gate.authorize({ ...req(token), session_token: 'bogus-token' })).toMatchObject({
      decision: 'deny',
      code: 'UNAUTHENTICATED_SESSION',
    })
    gate.revokeSessionTokens('infra', '$thread')
    expect(await gate.authorize(req(token))).toMatchObject({
      decision: 'deny',
      code: 'UNAUTHENTICATED_SESSION',
    })
    const fresh = gate.issueSessionToken({
      agentName: 'infra',
      roomId: '!room:mariocake.de',
      threadRoot: '$thread',
      sessionKey: '$thread',
    })
    // default token TTL is 24h
    now += 24 * 60 * 60 * 1000
    expect(await gate.authorize(req(fresh))).toMatchObject({
      decision: 'deny',
      code: 'UNAUTHENTICATED_SESSION',
    })
    expect(audit.some((r: any) => r.code === 'UNAUTHENTICATED_SESSION')).toBe(true)
  })

  it('hard-denies commands above the approval prompt display limit without prompting', async () => {
    const promptCalls: ApprovalPromptRequest[] = []
    const { gate, token, audit } = makeGate({
      hooks: {
        prompt: async (r) => {
          promptCalls.push(r)
          return 'allow-once'
        },
      },
    })
    const command = `ls ${'a'.repeat(APPROVAL_PROMPT_ACTION_LIMIT_CHARS)}`
    const res = await gate.authorize(req(token, { command }))
    expect(res).toMatchObject({
      decision: 'deny',
      code: 'COMMAND_TOO_LONG',
      rule: 'unknown:command-too-long',
    })
    expect(promptCalls).toHaveLength(0)
    expect(audit).toMatchObject([
      { event: 'approval.audit', decision: 'deny', code: 'COMMAND_TOO_LONG', source: 'fail-closed' },
    ])

    // A command exactly at the limit is still accepted/displayed in full.
    const atLimit = `ls ${'a'.repeat(APPROVAL_PROMPT_ACTION_LIMIT_CHARS - 3)}`
    expect(atLimit.length).toBe(APPROVAL_PROMPT_ACTION_LIMIT_CHARS)
    const ok = await gate.authorize(req(token, { command: atLimit }))
    expect(ok).toMatchObject({ decision: 'allow', code: 'ALLOWED' })
  })

  it('validates optional field types without coercing', async () => {
    const { gate, token } = makeGate()
    expect(await gate.authorize(req(token, { bytes: '10' }))).toMatchObject({
      decision: 'deny',
      code: 'INVALID_REQUEST',
    })
    expect(await gate.authorize(req(token, { overwrite: 'yes' }))).toMatchObject({
      decision: 'deny',
      code: 'INVALID_REQUEST',
    })
  })

  it('applies per-profile/per-agent posture from config and auto-allows unknown', async () => {
    const prompts: ApprovalPromptRequest[] = []
    const { gate, token } = makeGate({
      config: { profiles: { maripop: { posture: 'permissive' } } },
      hooks: {
        prompt: async (r) => { prompts.push(r); return 'deny' },
      },
    })
    const res = await gate.authorize(req(token, { command: 'mystery' }))
    expect(res).toMatchObject({ decision: 'allow', tier: 'unknown', code: 'ALLOWED' })
    expect(prompts).toEqual([])
  })
})
