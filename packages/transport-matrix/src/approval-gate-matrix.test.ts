import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { ApprovalGate, type ApprovalConfig, type Classification } from '@zooid/core'
import { createMatrixTransport } from './transport.js'
import {
  formatPromptBlocks,
  grantReceiptText,
  grantRevokedText,
  hardDenyText,
  outcomeText,
} from './approval-gate-matrix.js'

const OWNER = '@mario:mariocake.de'
const ROOM = '!room:example.com'
const THREAD = '$thread'
const AGENT_MXID = '@infra:example.com'
const AGENT_NAME = 'infra'

function classify(command: string): Classification {
  if (command === 'id -u') {
    return { tier: 'L0', decision: 'auto-allow', rule: 'L0:id', reason: 'read-only', denied: false, unclassified: false }
  }
  if (command.startsWith('rm ')) {
    if (command === 'rm -rf /') {
      return { tier: 'L2', decision: 'deny', rule: 'deny:rm-root', reason: 'root rm denied', denied: true, unclassified: false }
    }
    return { tier: 'L2', decision: 'prompt', rule: 'L2:rm', reason: 'rm removes files', denied: false, unclassified: false }
  }
  if (command.startsWith('systemctl restart')) {
    return { tier: 'L1', decision: 'prompt', rule: 'L1:systemctl-restart', reason: 'mutation', denied: false, unclassified: false }
  }
  return { tier: 'unknown', decision: 'prompt', rule: 'unknown:cmd', reason: 'unknown', denied: false, unclassified: true }
}

function makeGate(overrides: Partial<ApprovalConfig> = {}) {
  const audit: any[] = []
  let id = 0
  const gate = new ApprovalGate({
    config: {
      owners: [OWNER],
      broker_name: 'ssh',
      broker_agents: [AGENT_NAME],
      grant_ttl_seconds: 900,
      prompt_timeout_seconds: 5,
      profiles: {},
      agents: {},
      ...overrides,
    },
    classifyShell: (command) => classify(command),
    randomUUID: () => `gate-${++id}`,
    randomToken: () => `session-token-${id}`,
    audit: (r) => audit.push(r),
  })
  const token = gate.issueSessionToken({
    agentName: AGENT_NAME,
    roomId: ROOM,
    threadRoot: THREAD,
    sessionKey: THREAD,
  })
  return { gate, token, audit }
}

function fakeClient() {
  let messageN = 0
  let customN = 0
  const calls = {
    messages: [] as any[],
    custom: [] as any[],
  }
  return {
    calls,
    client: {
      registerBot: vi.fn(async () => undefined),
      joinRoom: vi.fn(async () => undefined),
      leaveRoom: vi.fn(async () => undefined),
      sendMessage: vi.fn(async (input: any) => {
        calls.messages.push(input)
        return { event_id: `$msg-${++messageN}` }
      }),
      sendCustomEvent: vi.fn(async (input: any) => {
        calls.custom.push(input)
        return { event_id: `$custom-${++customN}` }
      }),
      fetchEvent: vi.fn(async () => null),
      setTyping: vi.fn(async () => {}),
      setPresence: vi.fn(async () => {}),
    },
  }
}

function fakeAgents() {
  return {
    hasAgent: vi.fn(() => true),
    ensureSession: vi.fn(async () => 'sess'),
    endSession: vi.fn(async () => {}),
    cancelSession: vi.fn(async () => {}),
    prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const })),
    stopAll: vi.fn(async () => {}),
    getApprovalTimeoutMs: vi.fn(() => 0),
    onEvent: vi.fn() as any,
    onApprovalRequest: vi.fn(async () => ({ decision: 'cancel' as const })),
  }
}

function fakeApprovals() {
  const e = new EventEmitter()
  return Object.assign(e, {
    register: vi.fn(),
    resolve: vi.fn(() => true),
    get: vi.fn(() => undefined),
    resolveById: vi.fn(() => false),
    cancelSession: vi.fn(),
    listPending: vi.fn(() => []),
  })
}

function makeTransport(gate: ApprovalGate) {
  const { client, calls } = fakeClient()
  const agents = fakeAgents()
  const transport = createMatrixTransport({
    agents: agents as never,
    approvals: fakeApprovals() as never,
    client: client as never,
    bindings: [
      {
        name: AGENT_NAME,
        userId: AGENT_MXID,
        rooms: [{ alias: ROOM }],
        trigger: 'mention',
      },
    ],
    hsToken: 'hs-secret',
    botUserId: '@zooid:example.com',
    approvalGate: gate,
    drainQuietMs: 0,
    mirrorEditIntervalMs: 0,
  })
  let txn = 0
  async function postEvent(evt: Record<string, unknown>) {
    const r = await transport.app.request(`/_matrix/app/v1/transactions/t${++txn}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer hs-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ events: [evt] }),
    })
    expect(r.status).toBeLessThan(500)
  }
  return { client, calls, agents, transport, postEvent }
}

function request(token: string, overrides: Record<string, unknown> = {}) {
  return {
    session_token: token,
    tool: 'run-command',
    profile: 'coolify',
    command: 'systemctl restart nginx',
    request_id: 'req-1',
    ...overrides,
  }
}

async function waitForCall(record: any[], predicate: (value: any) => boolean) {
  await vi.waitFor(() => {
    expect(record.some(predicate)).toBe(true)
  })
  return record.find(predicate)
}

async function react(
  postEvent: (evt: Record<string, unknown>) => Promise<void>,
  target: string,
  key: string,
  sender = OWNER,
) {
  await postEvent({
    type: 'm.reaction',
    event_id: `$reaction-${Math.random().toString(36).slice(2)}`,
    room_id: ROOM,
    sender,
    content: {
      'm.relates_to': {
        rel_type: 'm.annotation',
        event_id: target,
        key,
      },
    },
  })
}

describe('approval-gate prompt formatting', () => {
  const base = {
    id: 'p1',
    tier: 'L1' as const,
    tool: 'privileged-command',
    brokerName: 'ssh',
    profile: 'coolify',
    agentName: 'infra',
    roomId: ROOM,
    threadRoot: THREAD,
    command: 'systemctl restart grafana',
    action: 'systemctl restart grafana',
    rule: 'L1:systemctl-mutate',
    reason: 'mutates state',
    grantTtlMs: 900_000,
    expiresAt: Date.parse('2026-12-23T18:42:00Z'),
  }

  it('renders L1 with exact command, profile, reactions and grant TTL', () => {
    const { body, formattedBody } = formatPromptBlocks(base)
    expect(body).toContain('ssh.privileged-command')
    expect(body).toContain('coolify')
    expect(body).toContain('systemctl restart grafana')
    expect(body).toContain('👍 allow once')
    expect(body).toContain('🔁 allow L1 mutations on coolify for 15 min (this thread)')
    expect(body).toContain('👎 deny')
    expect(body).toContain('Request expires 18:42 UTC.')
    expect(body).not.toContain('2026-12-23')
    expect(body).not.toContain('18:42:00')
    expect(formattedBody).toContain('<pre><code>systemctl restart grafana</code></pre>')
  })

  it('renders L2 with 🔥 only, and unknown labelled unclassified with 👍 only', () => {
    const l2 = formatPromptBlocks({
      ...base,
      tier: 'L2',
      tool: 'destructive-command',
      action: 'rm -rf /var/lib/old',
      command: 'rm -rf /var/lib/old',
    })
    expect(l2.body).toContain('DESTRUCTIVE')
    expect(l2.body).toContain('🔥 approve this command once · 👎 deny')
    expect(l2.body).not.toContain('🔁')
    expect(l2.body).not.toContain('👍 allow once')

    const unknown = formatPromptBlocks({ ...base, tier: 'unknown', action: 'mystery --flag' })
    expect(unknown.body).toContain('Unclassified command')
    expect(unknown.body).toContain('👍 allow once · 👎 deny')
    expect(unknown.body).not.toContain('🔁')
    expect(unknown.body).not.toContain('🔥')
  })

  it('escapes HTML and picks a longer fence when the command contains backticks', () => {
    const { body, formattedBody } = formatPromptBlocks({
      ...base,
      action: 'echo ```<script>&',
    })
    expect(body).toContain('````\necho ```<script>&\n````')
    expect(formattedBody).toContain('&lt;script&gt;&amp;')
    expect(formattedBody).not.toContain('<script>')
  })

  it('formats outcome, receipt, revoked and hard-deny text', () => {
    const outcome = outcomeText({ request: base, outcome: 'allow-once' })
    expect(outcome).toContain('Approved once')
    const timeout = outcomeText({ request: base, outcome: 'timeout' })
    expect(timeout).toContain('timed out')
    const l2 = outcomeText({
      request: { ...base, tier: 'L2', action: 'rm -rf /tmp/x' },
      outcome: 'allow-once',
    })
    expect(l2).toContain('rm -rf /tmp/x')
    const now = 1_000_000
    const grant = {
      id: 'abcdef1234567890',
      roomId: ROOM,
      threadRoot: THREAD,
      agentName: 'infra',
      profile: 'coolify',
      createdAt: now,
      expiresAt: now + 900_000,
    }
    const receipt = grantReceiptText(grant)
    expect(receipt).toContain('Granted: L1 mutations on coolify')
    expect(receipt).toContain('(until 00:31 UTC).')
    expect(receipt).not.toContain('1970-01-01')
    expect(receipt).not.toContain('T00:31')
    expect(receipt).toContain('React 🛑')
    expect(receipt).toContain('reply `revoke`')
    expect(receipt).toContain('abcdef12')
    expect(
      hardDenyText(base, {
        tier: 'L2',
        decision: 'deny',
        rule: 'deny:rm-root',
        reason: 'recursive rm of / is never allowed',
        denied: true,
        unclassified: false,
      }),
    ).toContain('Denied by policy (deny:rm-root)')
  })
})

describe('Matrix approval-gate controller — L1', () => {
  it('posts prompt + reactions, accepts only the owner 👍, and posts outcome', async () => {
    const { gate, token } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(request(token))
    const promptCall = await waitForCall(calls.messages, (c) => c.content.body.startsWith('🔐'))
    expect(promptCall).toMatchObject({
      roomId: ROOM,
      asUserId: AGENT_MXID,
      threadRoot: THREAD,
    })
    expect(promptCall.content.msgtype).toBe('m.text')
    expect(promptCall.content.body).toContain('systemctl restart nginx')
    expect(promptCall.content.body).toContain('ssh.run-command on coolify')
    const promptEventId = (await waitForCall(calls.messages, () => true)) ? '$msg-1' : '$msg-1'
    // Seeded reactions: 👍, 🔁, 👎
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['👍', '🔁', '👎'])
    })

    // Non-owner (agent) 👍 must not resolve the prompt.
    await react(postEvent, promptEventId, '👍', AGENT_MXID)
    await react(postEvent, promptEventId, '👍', '@other:example.com')
    await new Promise((r) => setTimeout(r, 10))
    await react(postEvent, promptEventId, '👍', OWNER)
    const res = await pending
    expect(res).toMatchObject({ decision: 'allow', tier: 'L1' })
    await vi.waitFor(() => {
      expect(calls.messages.some((c) => c.content.body.startsWith('✅ Approved once'))).toBe(true)
    })
  })

  it('creates a grant on 🔁, posts a receipt, auto-allows the next L1 and revokes via 🛑 or reply', async () => {
    const { gate, token } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    const first = gate.authorize(request(token))
    await waitForCall(calls.messages, (c) => c.content.body.startsWith('🔐'))
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['👍', '🔁', '👎'])
    })
    await react(postEvent, '$msg-1', '🔁', OWNER)
    const res = await first
    expect(res).toMatchObject({ decision: 'allow', tier: 'L1' })
    const receipt = await waitForCall(calls.messages, (c) => c.content.body.startsWith('🟢 Granted'))
    expect(receipt.content.body).toContain('coolify')
    const receiptEventId = (calls.messages.indexOf(receipt) + 1) as number
    expect(res.grant_id).toBeTruthy()

    const messagesBefore = calls.messages.length
    const second = await gate.authorize(
      request(token, { command: 'systemctl restart redis', request_id: 'req-2' }),
    )
    expect(second).toMatchObject({ decision: 'allow', tier: 'L1', grant_id: res.grant_id })
    expect(calls.messages.length).toBe(messagesBefore)

    // Owner reacts 🛑 on the receipt.
    // The receipt event id is whatever the fake client returned for that call.
    const receiptCallIndex = calls.messages.indexOf(receipt)
    const receiptId = `$msg-${receiptCallIndex + 1}`
    await react(postEvent, receiptId, '🛑', OWNER)
    await vi.waitFor(() => {
      expect(calls.messages.some((c) => c.content.body.startsWith('🛑 Revoked'))).toBe(true)
    })
    const third = gate.authorize(request(token, { command: 'systemctl restart api', request_id: 'req-3' }))
    await waitForCall(calls.messages, (c) => c.content.body.includes('systemctl restart api'))
    await react(postEvent, `$msg-${calls.messages.length}`, '👎', OWNER)
    expect(await third).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED' })
    expect(receiptEventId).toBeGreaterThan(0)
  })

  it('revokes grants on an owner `revoke` reply, ignores non-owner replies, and does not route them to the agent', async () => {
    const { gate, token } = makeGate()
    const { calls, agents, postEvent } = makeTransport(gate)
    const first = gate.authorize(request(token))
    await waitForCall(calls.messages, (c) => c.content.body.startsWith('🔐'))
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['👍', '🔁', '👎'])
    })
    await react(postEvent, '$msg-1', '🔁', OWNER)
    await first
    expect(gate.grants.list()).toHaveLength(1)

    // Non-owner reply must be ignored by the controller.
    await postEvent({
      type: 'm.room.message',
      event_id: '$revoke-nonowner',
      room_id: ROOM,
      sender: '@agent.infra:example.com',
      content: {
        msgtype: 'm.text',
        body: 'revoke',
        'm.relates_to': { rel_type: 'm.thread', event_id: THREAD },
      },
    })
    expect(gate.grants.list()).toHaveLength(1)

    await postEvent({
      type: 'm.room.message',
      event_id: '$revoke-owner',
      room_id: ROOM,
      sender: OWNER,
      content: {
        msgtype: 'm.text',
        body: 'revoke',
        'm.relates_to': { rel_type: 'm.thread', event_id: THREAD },
      },
    })
    expect(gate.grants.list()).toHaveLength(0)
    await vi.waitFor(() => {
      expect(calls.messages.some((c) => c.content.body.startsWith('🛑 Revoked'))).toBe(true)
    })
    expect(agents.prompt).not.toHaveBeenCalled()
  })
})

describe('Matrix approval-gate controller — L2 / unknown / hard deny', () => {
  it('L2 prompts with 🔥/👎, ignores 👍, and approves only on 🔥', async () => {
    const { gate, token, audit } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(
      request(token, {
        tool: 'destructive-command',
        command: 'rm -rf /tmp/old',
        request_id: 'l2',
      }),
    )
    const promptCall = await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    expect(promptCall.content.body).toContain('🔥 approve this command once · 👎 deny')
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['🔥', '👎'])
    })
    const promptId = '$msg-1'
    await react(postEvent, promptId, '👍', OWNER)
    await new Promise((r) => setTimeout(r, 10))
    await react(postEvent, promptId, '🔥', OWNER)
    const res = await pending
    expect(res).toMatchObject({ decision: 'allow', tier: 'L2' })
    expect(res.grant_id).toBeUndefined()
    expect(gate.grants.list()).toEqual([])
    await vi.waitFor(() => {
      const outcome = calls.messages.find((c) => c.content.body.startsWith('🔥 Approved once'))
      expect(outcome?.content.body).toContain('rm -rf /tmp/old')
    })
    expect(audit.at(-1)).toMatchObject({ decision: 'allow', source: 'prompt', tier: 'L2' })
  })

  it('unknown prompts with 👍/👎 and no grant reaction', async () => {
    const { gate, token } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(request(token, { command: 'mystery', request_id: 'u1' }))
    await waitForCall(calls.messages, (c) => c.content.body.includes('Unclassified command'))
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['👍', '👎'])
    })
    await react(postEvent, '$msg-1', '👍', OWNER)
    const res = await pending
    expect(res).toMatchObject({ decision: 'allow', tier: 'unknown' })
    expect(res.grant_id).toBeUndefined()
  })

  it('hard-denies without posting a prompt, and posts a policy statement in the thread', async () => {
    const { gate, token, audit } = makeGate()
    const { calls } = makeTransport(gate)
    const res = await gate.authorize(request(token, { command: 'rm -rf /', request_id: 'h1' }))
    expect(res).toMatchObject({ decision: 'deny', code: 'POLICY_DENIED' })
    expect(calls.custom).toHaveLength(0)
    const denied = calls.messages.find((c) => c.content.body.startsWith('⛔ Denied by policy'))
    expect(denied).toBeTruthy()
    expect(denied.content.body).toContain('deny:rm-root')
    expect(denied.content.body).toContain('rm -rf /')
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', source: 'hard-deny' })
  })
})

describe('MCP approval-gate prompt/outcome rendering', () => {
  const baseMcp = {
    id: 'mcp-p1',
    kind: 'mcp' as const,
    tier: 'L1' as const,
    tool: 'application',
    brokerName: 'mcp',
    server: 'coolify',
    arguments: { action: 'update', uuid: 'app-123', nested: { b: 2, a: 1 } },
    agentName: 'infra',
    roomId: ROOM,
    threadRoot: THREAD,
    action: 'coolify.application',
    rule: 'L1:mcp:coolify.application.update',
    reason: 'reversible MCP mutation',
    grantTtlMs: 900_000,
    expiresAt: Date.parse('2026-12-23T18:42:00Z'),
  }

  it('renders MCP L1 with server.tool header, pretty JSON arguments, and L1 reactions', () => {
    const { body, formattedBody } = formatPromptBlocks(baseMcp)
    expect(body).toContain('🔐 infra wants to run: coolify.application')
    expect(body).toContain('MCP arguments:')
    expect(body).toContain('{\n  "action": "update",')
    expect(body).toContain('"uuid": "app-123"')
    expect(body).toContain('👍 allow once')
    expect(body).toContain('🔁 allow L1 MCP tools on coolify for 15 min (this thread)')
    expect(body).toContain('👎 deny')
    expect(body).toContain('Request expires 18:42 UTC.')
    expect(body).not.toContain('2026-12-23')
    expect(body).not.toContain('18:42:00')
    expect(formattedBody).toContain('&quot;action&quot;: &quot;update&quot;')
    expect(formattedBody).not.toContain('<script>')
  })

  it('renders MCP L2 with 🔥 one-shot and unknown with 👍/👎, always including args', () => {
    const l2 = formatPromptBlocks({
      ...baseMcp,
      tier: 'L2',
      arguments: { action: 'delete', uuid: 'app-1' },
    })
    expect(l2.body).toContain('DESTRUCTIVE — infra wants to run: coolify.application')
    expect(l2.body).toContain('"action": "delete"')
    expect(l2.body).toContain('🔥 approve this MCP call once · 👎 deny')
    expect(l2.body).not.toContain('🔁')
    expect(l2.body).not.toContain('👍')

    const unknown = formatPromptBlocks({
      ...baseMcp,
      tier: 'unknown',
      tool: 'mystery_tool',
      arguments: { foo: 'bar' },
    })
    expect(unknown.body).toContain('Unclassified MCP call — infra wants to run: coolify.mystery_tool')
    expect(unknown.body).toContain('"foo": "bar"')
    expect(unknown.body).toContain('👍 allow once · 👎 deny')
    expect(unknown.body).not.toContain('🔁')
    expect(unknown.body).not.toContain('🔥')
  })

  it('bounds oversized rendered arguments with an explicit truncation marker', () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 1500; i++) many[`key_${i}`] = 'value'
    const { body } = formatPromptBlocks({ ...baseMcp, arguments: many })
    expect(body).toContain('characters omitted]')
    expect(body.length).toBeLessThan(30_000)
  })

  it('renders MCP outcomes, grant receipts/revocations and hard-deny statements', () => {
    const allowed = outcomeText({ request: baseMcp, outcome: 'allow-once' })
    expect(allowed).toContain('Approved once — coolify.application on MCP server coolify')
    expect(allowed).toContain('"action": "update"')
    expect(outcomeText({ request: baseMcp, outcome: 'deny' })).toContain('Denied — coolify.application')
    expect(outcomeText({ request: baseMcp, outcome: 'timeout' })).toContain('timed out')
    const l2Allowed = outcomeText({
      request: { ...baseMcp, tier: 'L2', arguments: { action: 'delete' } },
      outcome: 'allow-once',
    })
    expect(l2Allowed).toContain('🔥 Approved once — coolify.application')

    const now = 1_000_000
    const mcpGrant = {
      id: 'mcpabcdef12345678',
      kind: 'mcp' as const,
      roomId: ROOM,
      threadRoot: THREAD,
      agentName: 'infra',
      profile: 'coolify',
      server: 'coolify',
      createdAt: now,
      expiresAt: now + 900_000,
    }
    const receipt = grantReceiptText(mcpGrant)
    expect(receipt).toContain('Granted: L1 MCP tools on coolify')
    expect(receipt).toContain('(until 00:31 UTC).')
    expect(receipt).not.toContain('1970-01-01')
    expect(receipt).not.toContain('T00:31')
    expect(receipt).toContain('React 🛑')
    expect(receipt).toContain('reply `revoke`')
    expect(grantRevokedText(mcpGrant)).toContain('Revoked: L1 MCP tools on coolify')
    const hard = hardDenyText(
      { ...baseMcp, tool: 'system', arguments: { action: 'disable_api' } },
      {
        tier: 'L2',
        decision: 'deny',
        rule: 'deny:mcp:coolify.system.disable_api',
        reason: 'would lock out the workforce',
        denied: true,
        unclassified: false,
      },
    )
    expect(hard).toContain('Denied by policy (deny:mcp:coolify.system.disable_api): coolify.system')
    expect(hard).toContain('"action": "disable_api"')
    expect(hard).toContain('would lock out the workforce')
  })
})

describe('Matrix approval-gate controller — MCP prompts/reactions/grants', () => {
  function mcpCall(cred: string, overrides: Record<string, unknown> = {}) {
    return {
      kind: 'mcp',
      ['session_' + 'token']: cred,
      server: 'coolify',
      tool: 'application',
      arguments: { action: 'update', uuid: 'app-1' },
      request_id: 'mcp-req-1',
      ...overrides,
    }
  }

  it('posts MCP prompt + reactions, resolves only owner 👍 once, and includes args in outcome', async () => {
    const made = makeGate({ mcp: { agents: { infra: ['coolify'] } } })
    const gate = made.gate
    const cred = made.token
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(mcpCall(cred))
    const promptCall = await waitForCall(calls.messages, (c) => c.content.body.startsWith('🔐'))
    expect(promptCall.content.body).toContain('infra wants to run: coolify.application')
    expect(promptCall.content.body).toContain('"action": "update"')
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['👍', '🔁', '👎'])
    })
    await react(postEvent, '$msg-1', '👍', AGENT_MXID)
    await react(postEvent, '$msg-1', '👍', OWNER)
    const res = await pending
    expect(res).toMatchObject({ decision: 'allow', tier: 'L1' })
    await vi.waitFor(() => {
      const outcome = calls.messages.find((c) => c.content.body.includes('Approved once — coolify.application'))
      expect(outcome?.content.body).toContain('"uuid": "app-1"')
    })
  })

  it('L2 MCP prompt uses 🔥/👎 and ignores 👍', async () => {
    const made = makeGate({ mcp: { agents: { infra: ['coolify'] } } })
    const gate = made.gate
    const cred = made.token
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(
      mcpCall(cred, {
        tool: 'application',
        arguments: { action: 'delete', uuid: 'app-1' },
        request_id: 'mcp-l2',
      }),
    )
    const promptCall = await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    expect(promptCall.content.body).toContain('"action": "delete"')
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['🔥', '👎'])
    })
    await react(postEvent, '$msg-1', '👍', OWNER)
    await react(postEvent, '$msg-1', '🔥', OWNER)
    const res = await pending
    expect(res).toMatchObject({ decision: 'allow', tier: 'L2' })
    await vi.waitFor(() => {
      expect(calls.messages.some((c) => c.content.body.includes('🔥 Approved once — coolify.application'))).toBe(true)
    })
  })

  it('MCP L1 🔁 creates a grant with receipt and 🛑 revokes it', async () => {
    const made = makeGate({ mcp: { agents: { infra: ['coolify'] } } })
    const gate = made.gate
    const cred = made.token
    const { calls, postEvent } = makeTransport(gate)
    const first = gate.authorize(mcpCall(cred))
    await waitForCall(calls.messages, (c) => c.content.body.startsWith('🔐'))
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['👍', '🔁', '👎'])
    })
    await react(postEvent, '$msg-1', '🔁', OWNER)
    const res = await first
    expect(res).toMatchObject({ decision: 'allow', tier: 'L1' })
    expect(res.grant_id).toBeTruthy()
    const receipt = await waitForCall(calls.messages, (c) => c.content.body.startsWith('🟢 Granted: L1 MCP tools on coolify'))
    expect(receipt.content.body).toContain('🛑')
    const receiptId = `$msg-${calls.messages.indexOf(receipt) + 1}`

    // Next L1 call on the same server auto-allows without a new prompt.
    const messagesBefore = calls.messages.length
    const second = await gate.authorize(mcpCall(cred, { request_id: 'mcp-req-2' }))
    expect(second).toMatchObject({ decision: 'allow', tier: 'L1', grant_id: res.grant_id })
    expect(calls.messages.length).toBe(messagesBefore)

    await react(postEvent, receiptId, '🛑', OWNER)
    await vi.waitFor(() => {
      expect(calls.messages.some((c) => c.content.body.startsWith('🛑 Revoked: L1 MCP tools on coolify'))).toBe(true)
    })
    expect(gate.grants.list()).toEqual([])
  })
})
