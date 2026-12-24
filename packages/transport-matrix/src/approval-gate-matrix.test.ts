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
      return { tier: 'L2', decision: 'prompt', rule: 'deny:rm-root', reason: 'root rm is destructive', denied: false, unclassified: false }
    }
    return { tier: 'L2', decision: 'prompt', rule: 'L2:rm', reason: 'rm removes files', denied: false, unclassified: false }
  }
  if (command.startsWith('systemctl restart')) {
    return { tier: 'L1', decision: 'auto-allow', rule: 'L1:systemctl-restart', reason: 'mutation', denied: false, unclassified: false }
  }
  return { tier: 'unknown', decision: 'auto-allow', rule: 'unknown:cmd', reason: 'unknown', denied: false, unclassified: true }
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
    command: 'rm -rf /tmp/old',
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
    tier: 'L2' as const,
    tool: 'destructive-command',
    brokerName: 'ssh',
    profile: 'coolify',
    agentName: 'infra',
    roomId: ROOM,
    threadRoot: THREAD,
    command: 'rm -rf /var/lib/old',
    action: 'rm -rf /var/lib/old',
    rule: 'L2:rm',
    reason: 'rm removes files',
  }

  it('renders destructive SSH prompts with exact command, 🔥/👎 and no expiry footer', () => {
    const { body, formattedBody } = formatPromptBlocks(base)
    expect(body).toContain('ssh.destructive-command')
    expect(body).toContain('coolify')
    expect(body).toContain('rm -rf /var/lib/old')
    expect(body).toContain('🔥 approve this command once · 👎 deny')
    expect(body).not.toContain('Request expires')
    expect(body).not.toContain('🔁')
    expect(body).not.toContain('👍 allow once')
    expect(formattedBody).toContain('<pre><code>rm -rf /var/lib/old</code></pre>')
    expect(formattedBody).not.toContain('Request expires')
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

  it('formats outcome and hard-deny text, and grant receipts with HH:mm UTC only', () => {
    const outcome = outcomeText({ request: base, outcome: 'allow-once' })
    expect(outcome).toContain('🔥 Approved once')
    expect(outcome).toContain('rm -rf /var/lib/old')
    expect(outcomeText({ request: base, outcome: 'deny' })).toContain('Denied')
    expect(outcomeText({ request: base, outcome: 'deny' })).not.toContain('timed out')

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
    expect(grantRevokedText(grant)).toContain('Revoked: L1 mutations on coolify')

    expect(
      hardDenyText(base, {
        tier: 'unknown',
        decision: 'prompt',
        rule: 'unknown:command-too-long',
        reason: 'command exceeds the display cap',
        denied: false,
        unclassified: true,
      }),
    ).toContain('Denied by policy (unknown:command-too-long)')
  })
})

describe('Matrix approval-gate controller — default allow', () => {
  it('auto-allows L0, L1 mutations and unknown shell calls with no Matrix prompt', async () => {
    const { gate, token, audit } = makeGate()
    const { calls } = makeTransport(gate)
    for (const command of ['id -u', 'systemctl restart nginx', 'mystery --flag']) {
      const res = await gate.authorize(
        request(token, { tool: command.startsWith('systemctl') ? 'run-command' : 'run-command', command, request_id: command }),
      )
      expect(res.decision).toBe('allow')
    }
    expect(calls.messages).toHaveLength(0)
    expect(calls.custom).toHaveLength(0)
    expect(audit).toHaveLength(3)
    expect(audit.every((r) => r.source === 'auto-allow')).toBe(true)
  })

  it('auto-allows non-destructive MCP calls with no Matrix prompt', async () => {
    const { gate, token, audit } = makeGate({ mcp: { agents: { infra: ['coolify'] } } })
    const { calls } = makeTransport(gate)
    const res = await gate.authorize({
      kind: 'mcp',
      session_token: token,
      server: 'coolify',
      tool: 'application',
      arguments: { action: 'update', uuid: 'app-1' },
      request_id: 'mcp-l1',
    })
    expect(res).toMatchObject({ decision: 'allow', tier: 'L1' })
    expect(calls.messages).toHaveLength(0)
    expect(calls.custom).toHaveLength(0)
    expect(audit.at(-1)).toMatchObject({ decision: 'allow', source: 'auto-allow', kind: 'mcp' })
  })
})

describe('Matrix approval-gate controller — destructive ask list', () => {
  it('posts a 🔥/👎 prompt, ignores non-owner and 👍 reactions, and approves on 🔥', async () => {
    const { gate, token, audit } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(
      request(token, { tool: 'destructive-command', command: 'rm -rf /tmp/old', request_id: 'l2' }),
    )
    const promptCall = await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    expect(promptCall).toMatchObject({
      roomId: ROOM,
      asUserId: AGENT_MXID,
      threadRoot: THREAD,
    })
    expect(promptCall.content.body).toContain('🔥 approve this command once · 👎 deny')
    expect(promptCall.content.body).not.toContain('Request expires')
    expect(promptCall.content.body).not.toContain('🔁')
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['🔥', '👎'])
    })
    const promptId = '$msg-1'
    await react(postEvent, promptId, '🔥', AGENT_MXID)
    await new Promise((r) => setTimeout(r, 10))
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

  it('denies after owner 👎 and never creates a grant', async () => {
    const { gate, token, audit } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(
      request(token, { tool: 'destructive-command', command: 'rm -rf /tmp/old', request_id: 'deny' }),
    )
    await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    await react(postEvent, '$msg-1', '👎', OWNER)
    expect(await pending).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED', tier: 'L2' })
    expect(gate.grants.list()).toEqual([])
    await vi.waitFor(() => {
      expect(calls.messages.some((c) => c.content.body.startsWith('❌ Denied'))).toBe(true)
    })
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', source: 'prompt', tier: 'L2' })
  })

  it('prompts for the former hard-deny rm -rf / instead of silently denying', async () => {
    const { gate, token } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(request(token, { command: 'rm -rf /', request_id: 'root' }))
    const promptCall = await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    expect(promptCall.content.body).toContain('rm -rf /')
    await react(postEvent, '$msg-1', '🔥', OWNER)
    expect(await pending).toMatchObject({ decision: 'allow', tier: 'L2', rule: 'deny:rm-root' })
    expect(calls.messages.some((c) => c.content.body.startsWith('⛔ Denied by policy'))).toBe(false)
  })

  it('waits indefinitely for the owner (no timeout firing)', async () => {
    const { gate, token } = makeGate()
    const { calls, postEvent } = makeTransport(gate)
    let settled = false
    const pending = gate
      .authorize(request(token, { tool: 'destructive-command', command: 'rm -rf /tmp/x' }))
      .then((res) => {
        settled = true
        return res
      })
    await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    await new Promise((r) => setTimeout(r, 60))
    expect(settled).toBe(false)
    expect(calls.messages.some((c) => c.content.body.includes('timed out'))).toBe(false)
    await react(postEvent, '$msg-1', '🔥', OWNER)
    expect(await pending).toMatchObject({ decision: 'allow', tier: 'L2' })
  })

  it('hard-denies commands above the display cap without prompting and posts a statement', async () => {
    const { gate, token, audit } = makeGate()
    const { calls } = makeTransport(gate)
    const res = await gate.authorize(
      request(token, { command: `ls ${'a'.repeat(40_001)}`, request_id: 'long' }),
    )
    expect(res).toMatchObject({ decision: 'deny', code: 'COMMAND_TOO_LONG' })
    expect(calls.custom).toHaveLength(0)
    const denied = calls.messages.find((c) => c.content.body.startsWith('⛔ Denied by policy'))
    expect(denied).toBeTruthy()
    expect(denied.content.body).toContain('unknown:command-too-long')
    expect(audit.at(-1)).toMatchObject({ decision: 'deny', source: 'fail-closed' })
  })

  it('owner `revoke` reply with no active grants is harmless and never routed to the agent', async () => {
    const { gate } = makeGate()
    const { calls, agents, postEvent } = makeTransport(gate)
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
    await vi.waitFor(() => {
      expect(
        calls.messages.some((c) =>
          c.content.body.startsWith('No active approval grant in this thread.'),
        ),
      ).toBe(true)
    })
    expect(agents.prompt).not.toHaveBeenCalled()
  })
})

describe('MCP approval-gate prompt/outcome rendering', () => {
  const baseMcp = {
    id: 'mcp-p1',
    kind: 'mcp' as const,
    tier: 'L2' as const,
    tool: 'application',
    brokerName: 'mcp',
    server: 'coolify',
    arguments: { action: 'delete', uuid: 'app-123', nested: { b: 2, a: 1 } },
    agentName: 'infra',
    roomId: ROOM,
    threadRoot: THREAD,
    action: 'coolify.application',
    rule: 'L2:mcp:coolify.application.delete',
    reason: 'destructive MCP action',
  }

  it('renders destructive MCP prompts with server.tool header, pretty JSON args, 🔥/👎 and no expiry', () => {
    const { body, formattedBody } = formatPromptBlocks(baseMcp)
    expect(body).toContain('DESTRUCTIVE — infra wants to run: coolify.application')
    expect(body).toContain('MCP arguments:')
    expect(body).toContain('{\n  "action": "delete",')
    expect(body).toContain('"uuid": "app-123"')
    expect(body).toContain('🔥 approve this MCP call once · 👎 deny')
    expect(body).not.toContain('Request expires')
    expect(body).not.toContain('🔁')
    expect(body).not.toContain('👍')
    expect(formattedBody).toContain('&quot;action&quot;: &quot;delete&quot;')
    expect(formattedBody).not.toContain('<script>')
  })

  it('bounds oversized rendered arguments with an explicit truncation marker', () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 1500; i++) many[`key_${i}`] = 'value'
    const { body } = formatPromptBlocks({ ...baseMcp, arguments: many })
    expect(body).toContain('characters omitted]')
    expect(body.length).toBeLessThan(30_000)
  })

  it('renders MCP outcomes, grant receipt/revocation text with HH:mm UTC', () => {
    const allowed = outcomeText({ request: baseMcp, outcome: 'allow-once' })
    expect(allowed).toContain('🔥 Approved once — coolify.application on MCP server coolify')
    expect(allowed).toContain('"action": "delete"')
    expect(outcomeText({ request: baseMcp, outcome: 'deny' })).toContain('Denied — coolify.application')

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
    expect(grantRevokedText(mcpGrant)).toContain('Revoked: L1 MCP tools on coolify')
    const hard = hardDenyText(
      { ...baseMcp, tool: 'system', arguments: { action: 'disable_api' } },
      {
        tier: 'unknown',
        decision: 'prompt',
        rule: 'unknown:command-too-long',
        reason: 'cannot display complete arguments',
        denied: false,
        unclassified: true,
      },
    )
    expect(hard).toContain('Denied by policy (unknown:command-too-long): coolify.system')
    expect(hard).toContain('"action": "disable_api"')
  })
})

describe('Matrix approval-gate controller — MCP destructive prompts', () => {
  function mcpCall(cred: string, overrides: Record<string, unknown> = {}) {
    return {
      kind: 'mcp',
      ['session_' + 'token']: cred,
      server: 'coolify',
      tool: 'application',
      arguments: { action: 'delete', uuid: 'app-1' },
      request_id: 'mcp-req-1',
      ...overrides,
    }
  }

  it('posts a destructive MCP prompt, resolves only owner 🔥, and includes args in outcome', async () => {
    const made = makeGate({ mcp: { agents: { infra: ['coolify'] } } })
    const gate = made.gate
    const cred = made.token
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(mcpCall(cred))
    const promptCall = await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    expect(promptCall.content.body).toContain('infra wants to run: coolify.application')
    expect(promptCall.content.body).toContain('"action": "delete"')
    await vi.waitFor(() => {
      expect(calls.custom.map((c) => c.content['m.relates_to'].key)).toEqual(['🔥', '👎'])
    })
    await react(postEvent, '$msg-1', '🔥', AGENT_MXID)
    await react(postEvent, '$msg-1', '🔥', OWNER)
    const res = await pending
    expect(res).toMatchObject({ decision: 'allow', tier: 'L2' })
    await vi.waitFor(() => {
      const outcome = calls.messages.find((c) => c.content.body.includes('🔥 Approved once — coolify.application'))
      expect(outcome?.content.body).toContain('"uuid": "app-1"')
    })
  })

  it('ignores 👍 on a destructive MCP prompt and denies on owner 👎', async () => {
    const made = makeGate({ mcp: { agents: { infra: ['coolify'] } } })
    const gate = made.gate
    const cred = made.token
    const { calls, postEvent } = makeTransport(gate)
    const pending = gate.authorize(mcpCall(cred, { request_id: 'mcp-deny' }))
    await waitForCall(calls.messages, (c) => c.content.body.includes('DESTRUCTIVE'))
    await react(postEvent, '$msg-1', '👍', OWNER)
    await new Promise((r) => setTimeout(r, 10))
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise((r) => setTimeout(r, 10))
    expect(settled).toBe(false)
    await react(postEvent, '$msg-1', '👎', OWNER)
    expect(await pending).toMatchObject({ decision: 'deny', code: 'APPROVAL_DENIED', tier: 'L2' })
  })
})
