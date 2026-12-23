import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createMatrixTransport, rebuildThreadState } from './transport.js'
import { PendingReturns } from './pending-returns.js'

function fakeRegistry() {
  let resolvePrompt: (() => void) | undefined
  const promptPending = new Promise<void>((r) => {
    resolvePrompt = r
  })
  const reg = {
    hasAgent: vi.fn(() => true),
    ensureSession: vi.fn(
      async (_name: string, threadId: string, _roomId: string) => `sess-${threadId}`,
    ),
    endSession: vi.fn(async () => {}),
    cancelSession: vi.fn(async () => {}),
    prompt: vi.fn(async () => {
      await promptPending
      return { stopReason: 'end_turn' as const }
    }),
    stopAll: vi.fn(async () => {}),
    getApprovalTimeoutMs: vi.fn(() => 0),
    onEvent: vi.fn() as unknown as (n: string, e: unknown) => void,
    onApprovalRequest: vi.fn(async () => ({ decision: 'cancel' as const })),
  }
  return { reg, finishPrompt: () => resolvePrompt!() }
}

function fakeApprovals() {
  const e = new EventEmitter()
  // Minimal in-memory model of ApprovalCorrelator's pending map so the
  // interactive-approval paths (get / resolveById) behave realistically,
  // including idempotency: a resolved approval leaves the map.
  const pending = new Map<string, { options: Array<{ optionId: string; name: string; kind: string }> }>()
  return Object.assign(e, {
    register: vi.fn(),
    resolve: vi.fn(() => true),
    get: vi.fn((id: string) => pending.get(id)),
    resolveById: vi.fn((id: string) => {
      if (!pending.has(id)) return false
      pending.delete(id)
      e.emit('resolved', { approvalId: id })
      return true
    }),
    cancelSession: vi.fn(),
    listPending: vi.fn(() => []),
    /** Test helper: make an approval id resolvable. */
    __seed(approvalId: string, options: Array<{ optionId: string; name: string; kind: string }> = []) {
      pending.set(approvalId, { options })
    },
  })
}

function fakeClient() {
  let n = 0
  return {
    registerBot: vi.fn(async () => undefined),
    joinRoom: vi.fn(async () => undefined),
    leaveRoom: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => ({ event_id: `$msg-${++n}` })),
    sendCustomEvent: vi.fn(async () => ({ event_id: `$custom-${++n}` })),
    fetchEvent: vi.fn(async () => null),
    setTyping: vi.fn(async () => {}),
    setPresence: vi.fn(async () => {}),
  }
}

const baseAgents = [
  {
    name: 'architect',
    userId: '@architect:example.com',
    rooms: [{ alias: '!r:example.com' }],
    trigger: 'mention' as const,
  },
]

function makeTransport(
  drain?: {
    drainQuietMs?: number
    drainMaxMs?: number
    drainNoStreamMs?: number
    mirrorEditIntervalMs?: number
  },
  bindings: typeof baseAgents = baseAgents,
) {
  const { reg, finishPrompt } = fakeRegistry()
  const approvals = fakeApprovals()
  const client = fakeClient()
  const transport = createMatrixTransport({
    agents: reg as never,
    approvals: approvals as never,
    client: client as never,
    bindings,
    hsToken: 'hs-secret',
    botUserId: '@zooid:example.com',
    // Disable post-turn drain by default so settleTurn (microtasks) suffices.
    // Tests covering trailing-chunk behavior pass an explicit window.
    drainQuietMs: drain?.drainQuietMs ?? 0,
    drainMaxMs: drain?.drainMaxMs,
    // Throttle off by default so the interactive tests see every edit inline;
    // the fake-timer tests set 5000 explicitly to cover the production cadence.
    mirrorEditIntervalMs: drain?.mirrorEditIntervalMs ?? 0,
    drainNoStreamMs: drain?.drainNoStreamMs,
  })
  return { transport, agents: reg, approvals, client, finishPrompt }
}

let txnCounter = 0
async function postTxn(
  app: ReturnType<typeof makeTransport>['transport']['app'],
  body: unknown,
  auth = 'Bearer hs-secret',
) {
  // Each call uses a fresh txnId so the in-memory event-id dedup never
  // misfires across tests that share a transport.
  return app.request(`/_matrix/app/v1/transactions/txn${++txnCounter}`, {
    method: 'PUT',
    headers: { Authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// A real agent turn ends with dev.zooid.turn.end, and that is what releases a
// held return. Tests that inject agent replies must carry the boundary too.
let turnEndCounter = 0
function postTurnEnd(
  app: ReturnType<typeof makeTransport>['transport']['app'],
  o: { agent: string; root: string },
) {
  return postTxn(app, {
    events: [
      {
        type: 'dev.zooid.turn.end',
        event_id: `$turn-end-${++turnEndCounter}`,
        room_id: '!r:example.com',
        sender: `@${o.agent}:example.com`,
        content: {
          agent_id: o.agent,
          'm.relates_to': { rel_type: 'm.thread', event_id: o.root },
        },
      },
    ],
  })
}

// runTurn is fire-and-forget; let any pending microtasks drain before
// asserting on side-effects driven by the agent prompt.
async function settleTurn(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r))
}

describe('matrix transport /transactions', () => {
  it('rejects requests with a wrong hs_token', async () => {
    const { transport } = makeTransport()
    const res = await postTxn(transport.app, { events: [] }, 'Bearer wrong')
    expect(res.status).toBe(403)
  })

  it('returns 200 {} on an empty event list', async () => {
    const { transport } = makeTransport()
    const res = await postTxn(transport.app, { events: [] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({})
  })

  it('replies in a thread rooted on the inbound event when the message is top-level', async () => {
    const { transport, agents, client } = makeTransport()
    const events = [
      {
        type: 'm.room.message',
        event_id: '$root',
        room_id: '!r:example.com',
        sender: '@alice:example.com',
        content: {
          msgtype: 'm.text',
          body: 'hi',
          'm.mentions': { user_ids: ['@architect:example.com'] },
        },
      },
    ]
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'hello back' },
      })
      return { stopReason: 'end_turn' as const }
    })

    const res = await postTxn(transport.app, { events })
    expect(res.status).toBe(200)
    await settleTurn()
    // Agent-promotion: sessionKey is the inbound event_id, NOT the room.
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$root',
      '!r:example.com',
      '$root',
    )
    // The reply threads against the user's message.
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: '!r:example.com',
        asUserId: '@architect:example.com',
        threadRoot: '$root',
        content: expect.objectContaining({
          msgtype: 'm.notice',
          body: 'hello back',
        }),
      }),
    )
  })

  it('drains trailing agent_message_chunks that arrive after prompt() resolves', async () => {
    // ACP doesn't guarantee all session/update chunks precede the prompt
    // response for a normal turn; opencode flushes a trailing chunk just after
    // the stopReason. The post-turn drain must wait for it instead of sending
    // the truncated buffer.
    const { transport, agents, client } = makeTransport({
      drainQuietMs: 20,
      drainMaxMs: 500,
    })
    const events = [
      {
        type: 'm.room.message',
        event_id: '$root',
        room_id: '!r:example.com',
        sender: '@alice:example.com',
        content: {
          msgtype: 'm.text',
          body: 'hi',
          'm.mentions': { user_ids: ['@architect:example.com'] },
        },
      },
    ]
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      const sessionId = 'sess-' + p.threadId
      // First chunk arrives during the turn…
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId,
        content: { type: 'text', text: 'Hi.' },
      })
      // …a second chunk lands shortly AFTER the prompt response resolves.
      setTimeout(() => {
        agents.onEvent('architect', {
          type: 'agent_message_chunk',
          sessionId,
          content: { type: 'text', text: ' How can I help?' },
        })
      }, 5)
      return { stopReason: 'end_turn' as const }
    })

    const res = await postTxn(transport.app, { events })
    expect(res.status).toBe(200)
    // Wait past the drain window for the turn to finalize.
    await new Promise((r) => setTimeout(r, 150))

    // Exactly one message, containing BOTH the early and the late chunk.
    expect(client.sendMessage).toHaveBeenCalledTimes(1)
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ body: 'Hi. How can I help?' }),
      }),
    )
  })

  const topLevelMention = () => ({
    type: 'm.room.message',
    event_id: '$root',
    room_id: '!r:example.com',
    sender: '@alice:example.com',
    content: {
      msgtype: 'm.text',
      body: 'hi',
      'm.mentions': { user_ids: ['@architect:example.com'] },
    },
  })
  const turnEnds = (client: ReturnType<typeof makeTransport>['client']) =>
    client.sendCustomEvent.mock.calls
      .map((c) => c[0] as { eventType: string; content: Record<string, unknown> })
      .filter((c) => c.eventType === 'dev.zooid.turn.end')

  it('ends a silent turn at the no-stream bound, not the drain cap', async () => {
    // [[ZOD076]] smoke: end_turn with no output held typing and turn.end for the
    // full 30s cap. Nothing arrives, so the no-stream bound ends the drain.
    const { transport, agents, client } = makeTransport({
      drainQuietMs: 10,
      drainNoStreamMs: 60,
      drainMaxMs: 5_000,
    })
    agents.prompt.mockImplementation(async () => ({ stopReason: 'end_turn' as const }))
    const started = Date.now()
    await postTxn(transport.app, { events: [topLevelMention()] })
    await vi.waitFor(() => expect(turnEnds(client)).toHaveLength(1), { timeout: 1_000 })
    expect(Date.now() - started).toBeLessThan(1_000)

    const [turnEnd] = turnEnds(client)
    expect(turnEnd.content.produced_output).toBe(false)
    expect(client.sendMessage).not.toHaveBeenCalled()
    // typing.exit precedes the turn.end send ([[ZOD091]]).
    const typingOff = client.setTyping.mock.invocationCallOrder.at(-1)!
    expect(typingOff).toBeLessThan(client.sendCustomEvent.mock.invocationCallOrder.at(-1)!)
  })

  it('still collects a chunk that starts after prompt() resolves and a quiet gap (opencode late start)', async () => {
    const { transport, agents, client } = makeTransport({
      drainQuietMs: 10,
      drainNoStreamMs: 300,
      drainMaxMs: 5_000,
    })
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      // Nothing during the turn; the stream starts well after prompt resolves
      // and after several empty quiet windows.
      setTimeout(() => {
        agents.onEvent('architect', {
          type: 'agent_message_chunk',
          sessionId: 'sess-' + p.threadId,
          content: { type: 'text', text: 'late reply' },
        })
      }, 100)
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, { events: [topLevelMention()] })
    await vi.waitFor(() => expect(turnEnds(client)).toHaveLength(1), { timeout: 2_000 })

    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.objectContaining({ body: 'late reply' }) }),
    )
    expect(turnEnds(client)[0].content.produced_output).toBe(true)
  })

  it('uses an in-thread message event_id as the thread root when one is set', async () => {
    const { transport, agents, client } = makeTransport()
    const events = [
      {
        type: 'm.room.message',
        event_id: '$reply',
        room_id: '!r:example.com',
        sender: '@alice:example.com',
        content: {
          msgtype: 'm.text',
          body: 'follow up',
          'm.mentions': { user_ids: ['@architect:example.com'] },
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        },
      },
    ]
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'reply' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, { events })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$root',
      '!r:example.com',
      '$root',
    )
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadRoot: '$root' }),
    )
  })

  it('threads under the replied-to event when a top-level reply cannot be a root', async () => {
    // A top-level reply carries `m.relates_to: m.in_reply_to`. Synapse rejects
    // a thread relation whose parent carries a relation, so the daemon must not
    // reply under the reply event itself — it replies under what it replied to.
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'reply' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$reply',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'follow up',
            'm.mentions': { user_ids: ['@architect:example.com'] },
            'm.relates_to': { rel_type: 'm.in_reply_to', event_id: '$parent' },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$parent',
      '!r:example.com',
      '$parent',
    )
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadRoot: '$parent' }),
    )
  })

  it('walks a reply-to-a-reply chain to a root the homeserver accepts', async () => {
    // The parent of the reply is itself a reply, so the daemon must keep
    // walking: only `$grandparent` is relation-free and thus a valid root.
    const { transport, agents, client } = makeTransport()
    ;(client as unknown as Record<string, unknown>).fetchEvent = vi.fn(
      async (_room: string, eventId: string) =>
        eventId === '$parent'
          ? { content: { 'm.relates_to': { rel_type: 'm.in_reply_to', event_id: '$grandparent' } } }
          : null,
    )
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'reply' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$reply',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'follow up',
            'm.mentions': { user_ids: ['@architect:example.com'] },
            'm.relates_to': { rel_type: 'm.in_reply_to', event_id: '$parent' },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$grandparent',
      '!r:example.com',
      '$grandparent',
    )
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadRoot: '$grandparent' }),
    )
  })

  it('attaches formatted_body when agent text contains markdown', async () => {
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: {
          type: 'text',
          text: '**bold** _italic_\n\n```ts\nconst x = 1\n```',
        },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalledTimes(1)
    const call = client.sendMessage.mock.calls[0]![0] as {
      content: {
        msgtype: string
        body: string
        format?: string
        formatted_body?: string
      }
    }
    expect(call.content.msgtype).toBe('m.notice')
    expect(call.content.body).toBe('**bold** _italic_\n\n```ts\nconst x = 1\n```')
    expect(call.content.format).toBe('org.matrix.custom.html')
    expect(typeof call.content.formatted_body).toBe('string')
    expect(call.content.formatted_body).toContain('<strong>bold</strong>')
    expect(call.content.formatted_body).toContain('<code class="language-ts">')
  })

  it('omits formatted_body when agent text has no markdown features', async () => {
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'just plain text' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalledTimes(1)
    const call = client.sendMessage.mock.calls[0]![0] as {
      content: Record<string, unknown>
    }
    expect(call.content.body).toBe('just plain text')
    expect(call.content).not.toHaveProperty('formatted_body')
    expect(call.content).not.toHaveProperty('format')
  })

  it('sends agent prose as m.notice so .m.rule.suppress_notices silences the chunk storm server-side', async () => {
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'hello' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ msgtype: 'm.notice' }),
      }),
    )
  })

  it('emits dev.zooid.approval_request when an approval is registered', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    approvals.emit('registered', {
      approvalId: 'a1',
      sessionId: 'sess-$root', // session is keyed on the promoted thread root
      toolCallId: 't1',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))
    expect(client.sendCustomEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'dev.zooid.approval_request',
        content: expect.objectContaining({ approval_id: 'a1' }),
      }),
    )
  })

  it('posts the approval prompt as m.text and seeds 👍/👎 reactions', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    approvals.emit('registered', {
      approvalId: 'a1',
      sessionId: 'sess-$root',
      toolCallId: 't1',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    // The prompt must survive `.m.rule.suppress_notices`: a notice would be
    // hidden in stock Element, so the approval mirror is a real message.
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          msgtype: 'm.text',
          'dev.zooid.mirror': true,
        }),
      }),
    )
    // Both answers are seeded as reactions on the prompt, so one tap answers.
    const reactions = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType: string; content?: { 'm.relates_to'?: { key?: string } } })
      .filter((c) => c.eventType === 'm.reaction')
    expect(reactions.map((c) => c.content?.['m.relates_to']?.key).sort()).toEqual(['👍', '👎'].sort())
  })

  it('prompts with the full Code Mode script from the wrapper title and input alone', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const script = `const name = "privileged-command";\nawait tools.ssh[name]({ profile: "oracle", command: "id -u" });\n// malformed ((`
    approvals.emit('registered', {
      approvalId: 'a2b',
      sessionId: 'sess-$root',
      toolCallId: 't2b',
      toolTitle: 'execute',
      toolInput: { code: script },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    expect(client.sendCustomEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'dev.zooid.approval_request',
        content: expect.objectContaining({
          approval_id: 'a2b',
          tool_title: 'execute',
          tool_input: { code: script },
        }),
      }),
    )
    const approval = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType?: string; content?: Record<string, unknown> })
      .find((c) => c.eventType === 'dev.zooid.approval_request' && c.content?.approval_id === 'a2b')
    expect(approval?.content).not.toHaveProperty('gated_calls')
    expect(approval?.content).not.toHaveProperty('code_mode')

    const prompt = (client.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { content?: { msgtype?: string; body?: string } })
      .find((c) => c.content?.body?.includes('Code Mode script:'))
    expect(prompt?.content?.msgtype).toBe('m.text')
    expect(prompt?.content?.body).toContain(
      '🔐 architect wants to run a Code Mode script (execute) — react 👍/👎',
    )
    expect(prompt?.content?.body).toContain(script)
    expect(prompt?.content?.body).not.toContain('wants to use: execute')
    const reactions = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType?: string; content?: { 'm.relates_to'?: { key?: string } } })
      .filter((c) => c.eventType === 'm.reaction')
    expect(reactions.map((c) => c.content?.['m.relates_to']?.key).sort()).toEqual(['👍', '👎'].sort())
  })

  it('forwards optional Code Mode display fields and renders gated calls when supplied', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const script = `await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });`
    approvals.emit('registered', {
      approvalId: 'a2',
      sessionId: 'sess-$root',
      toolCallId: 't2',
      codeMode: true,
      toolTitle: 'execute',
      toolInput: { code: script },
      gatedCalls: [
        {
          server: 'ssh',
          tool: 'privileged-command',
          name: 'ssh.privileged-command',
          input: { profile: 'oracle', command: 'id -u' },
        },
      ],
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    expect(client.sendCustomEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'dev.zooid.approval_request',
        content: expect.objectContaining({
          approval_id: 'a2',
          code_mode: true,
          gated_calls: [
            expect.objectContaining({ name: 'ssh.privileged-command' }),
          ],
        }),
      }),
    )
    const prompt = (client.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { content?: { msgtype?: string; body?: string } })
      .find((c) => c.content?.body?.includes('ssh.privileged-command'))
    expect(prompt?.content?.msgtype).toBe('m.text')
    expect(prompt?.content?.body).toContain('ssh.privileged-command on oracle: id -u')
    expect(prompt?.content?.body).toContain(script)
    expect(prompt?.content?.body).not.toContain('wants to use: execute')
  })

  it('forwards permissionMessage as permission_message and renders it in the prompt', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const script = `await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });`
    const permissionMessage = 'ssh.privileged-command on oracle: id -u'
    approvals.emit('registered', {
      approvalId: 'a2c',
      sessionId: 'sess-$root',
      toolCallId: 't2c',
      toolTitle: 'execute',
      toolInput: { code: script },
      permissionMessage,
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    const customCalls = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType?: string; content?: Record<string, unknown> })
    const approval = customCalls.find(
      (c) => c.eventType === 'dev.zooid.approval_request' && c.content?.approval_id === 'a2c',
    )
    expect(approval?.content?.permission_message).toBe(permissionMessage)
    const prompt = (client.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { content?: { msgtype?: string; body?: string } })
      .find((c) => c.content?.body?.includes('Code Mode script:'))
    expect(prompt?.content?.msgtype).toBe('m.text')
    expect(prompt?.content?.body).toContain(
      '🔐 architect wants to run: ssh.privileged-command on oracle: id -u — react 👍/👎',
    )
    expect(prompt?.content?.body).toContain(script)
    const reactions = customCalls.filter((c) => c.eventType === 'm.reaction')
    expect(reactions.map((c) => (c.content?.['m.relates_to'] as { key?: string })?.key).sort()).toEqual(
      ['👍', '👎'].sort(),
    )
  })

  it('bounds an oversized permission_message under the Matrix event limit and still prompts/seeds', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    approvals.emit('registered', {
      approvalId: 'a4',
      sessionId: 'sess-$root',
      toolCallId: 't4',
      toolTitle: 'execute',
      toolInput: { code: `// ${'c'.repeat(40_000)}` },
      permissionMessage: `ssh.privileged-command on oracle: ${'p'.repeat(60_000)}`,
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    const customCalls = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType?: string; content?: Record<string, unknown> })
    const approval = customCalls.find(
      (c) => c.eventType === 'dev.zooid.approval_request' && c.content?.approval_id === 'a4',
    )
    expect(approval).toBeDefined()
    expect(Buffer.byteLength(JSON.stringify(approval!.content), 'utf8')).toBeLessThanOrEqual(48_000)
    expect(String(approval!.content?.permission_message)).toContain('[truncated:')
    const prompt = (client.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { content?: { msgtype?: string; body?: string } })
      .find((c) => c.content?.body?.includes('Code Mode script:'))
    expect(prompt?.content?.msgtype).toBe('m.text')
    expect(prompt?.content?.body).toContain('[truncated:')
    const reactions = customCalls.filter((c) => c.eventType === 'm.reaction')
    expect(reactions.map((c) => (c.content?.['m.relates_to'] as { key?: string })?.key).sort()).toEqual(
      ['👍', '👎'].sort(),
    )
  })

  it('forwards permissionMessage to the approval event and renders it with the Code Mode script', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const script = 'await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });'
    const permissionMessage = 'ssh.privileged-command on oracle: id -u'
    approvals.emit('registered', {
      approvalId: 'a2m',
      sessionId: 'sess-$root',
      toolCallId: 't2m',
      codeMode: true,
      toolTitle: 'execute',
      toolInput: { code: script },
      permissionMessage,
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    const approval = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType?: string; content?: Record<string, unknown> })
      .find((c) => c.eventType === 'dev.zooid.approval_request' && c.content?.approval_id === 'a2m')
    expect(approval?.content).toMatchObject({
      approval_id: 'a2m',
      code_mode: true,
      permission_message: permissionMessage,
    })
    const prompt = (client.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { content?: { msgtype?: string; body?: string } })
      .find((c) => c.content?.body?.includes(permissionMessage))
    expect(prompt?.content?.msgtype).toBe('m.text')
    expect(prompt?.content?.body).toContain(
      `🔐 architect wants to run: ${permissionMessage} — react 👍/👎`,
    )
    expect(prompt?.content?.body).toContain('Code Mode script:')
    expect(prompt?.content?.body).toContain(script)
    const reactions = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[0] as { eventType?: string }).eventType === 'm.reaction')
      .map((c) => (c[0] as { content?: { 'm.relates_to'?: { key?: string } } }).content?.['m.relates_to']?.key)
      .sort()
    expect(reactions).toEqual(['👍', '👎'].sort())
  })

  it('bounds a huge permission_message and still posts the prompt and seeded reactions', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    approvals.emit('registered', {
      approvalId: 'a4',
      sessionId: 'sess-$root',
      toolCallId: 't4',
      codeMode: true,
      toolTitle: 'execute',
      toolInput: { code: `// ${'q'.repeat(70_000)}` },
      permissionMessage: `ssh.privileged-command on oracle: ${'x'.repeat(70_000)}`,
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    const customCalls = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType?: string; content?: Record<string, unknown> })
    const approval = customCalls.find(
      (c) => c.eventType === 'dev.zooid.approval_request' && c.content?.approval_id === 'a4',
    )
    expect(approval).toBeDefined()
    expect(Buffer.byteLength(JSON.stringify(approval!.content), 'utf8')).toBeLessThanOrEqual(48_000)
    expect(JSON.stringify(approval!.content)).toContain('[truncated:')

    const prompt = (client.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { content?: { msgtype?: string; body?: string } })
      .find((c) => c.content?.body?.includes('Code Mode script:'))
    expect(prompt?.content?.msgtype).toBe('m.text')
    expect(Buffer.byteLength(prompt?.content?.body ?? '', 'utf8')).toBeLessThanOrEqual(50_000)
    expect(prompt?.content?.body).toContain('[truncated:')
    const reactions = customCalls.filter((c) => c.eventType === 'm.reaction')
    expect(reactions).toHaveLength(2)
  })

  it('keeps approval event content under the Matrix size limit and still prompts/seeds', async () => {
    const { transport, approvals, client } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const bigScript = `// ${'q'.repeat(70_000)}`
    const bigCommand = 'x'.repeat(30_000)
    approvals.emit('registered', {
      approvalId: 'a3',
      sessionId: 'sess-$root',
      toolCallId: 't3',
      codeMode: true,
      toolTitle: 'execute',
      toolInput: { code: bigScript },
      gatedCalls: [
        {
          server: 'ssh',
          tool: 'privileged-command',
          name: 'ssh.privileged-command',
          input: { profile: 'oracle', command: bigCommand },
          rawArgs: 'redundant duplicate',
        },
      ],
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })
    await new Promise((r) => setImmediate(r))

    const customCalls = (client.sendCustomEvent as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { eventType?: string; content?: Record<string, unknown> })
    const approval = customCalls.find(
      (c) => c.eventType === 'dev.zooid.approval_request' && c.content?.approval_id === 'a3',
    )
    expect(approval).toBeDefined()
    expect(
      Buffer.byteLength(JSON.stringify(approval!.content), 'utf8'),
    ).toBeLessThanOrEqual(48_000)
    expect(JSON.stringify(approval!.content)).toContain('[truncated:')
    const gated = approval!.content!.gated_calls as Array<Record<string, unknown>>
    expect(gated[0]).not.toHaveProperty('rawArgs')

    const prompt = (client.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => c[0] as { content?: { msgtype?: string; body?: string } })
      .find((c) => c.content?.body?.includes('Code Mode script:'))
    expect(prompt?.content?.msgtype).toBe('m.text')
    expect(prompt?.content?.body).toContain('[truncated:')
    const reactions = customCalls.filter((c) => c.eventType === 'm.reaction')
    expect(reactions.map((c) => (c.content?.['m.relates_to'] as { key?: string })?.key).sort()).toEqual(
      ['👍', '👎'].sort(),
    )
  })

  it('resolves an approval when an dev.zooid.approval_response event arrives', async () => {
    const { transport, approvals } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.approval_response',
          event_id: '$resp',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            approval_id: 'a1',
            session_id: 'sess-$root',
            decision: 'allow',
            option_id: 'allow_once',
          },
        },
      ],
    })
    expect(approvals.resolve).toHaveBeenCalledWith('sess-$root', 'a1', {
      decision: 'allow',
      optionId: 'allow_once',
    })
  })
})

describe('dev.zooid.turn.end', () => {
  function topLevelMention() {
    return {
      type: 'm.room.message',
      event_id: '$root',
      room_id: '!r:example.com',
      sender: '@alice:example.com',
      content: {
        msgtype: 'm.text',
        body: 'hi',
        'm.mentions': { user_ids: ['@architect:example.com'] },
      },
    }
  }

  it('is sent once per turn, after the final flush has settled', async () => {
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'hello back' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, { events: [topLevelMention()] })
    await settleTurn()

    const sendMessageOrder = client.sendMessage.mock.invocationCallOrder[0]!
    const turnEndCall = client.sendCustomEvent.mock.calls.find(
      (c) => (c[0] as { eventType: string }).eventType === 'dev.zooid.turn.end',
    )
    expect(turnEndCall).toBeDefined()
    const turnEndIdx = client.sendCustomEvent.mock.calls.indexOf(turnEndCall!)
    const turnEndOrder = client.sendCustomEvent.mock.invocationCallOrder[turnEndIdx]!
    // Ordering matters: a turn.end that lands before the prose would notify
    // the user to look at a room that has nothing in it yet.
    expect(turnEndOrder).toBeGreaterThan(sendMessageOrder)
    expect(turnEndCall![0]).toMatchObject({
      roomId: '!r:example.com',
      asUserId: '@architect:example.com',
      content: expect.objectContaining({ produced_output: true }),
    })
  })

  it('reports produced_output: false for a silent turn', async () => {
    const { transport, agents, client } = makeTransport()
    // The agent emits no chunks at all — this is exactly ZOD076's case.
    agents.prompt.mockImplementation(async () => ({
      stopReason: 'end_turn' as const,
    }))
    await postTxn(transport.app, { events: [topLevelMention()] })
    await settleTurn()

    const turnEndCall = client.sendCustomEvent.mock.calls.find(
      (c) => (c[0] as { eventType: string }).eventType === 'dev.zooid.turn.end',
    )
    expect(turnEndCall![0]).toMatchObject({
      content: expect.objectContaining({ produced_output: false }),
    })
  })

  it('is still sent when the turn throws, so the room never hangs on a spinner', async () => {
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async () => {
      throw new Error('boom')
    })
    await postTxn(transport.app, { events: [topLevelMention()] })
    await settleTurn()

    const turnEndCall = client.sendCustomEvent.mock.calls.find(
      (c) => (c[0] as { eventType: string }).eventType === 'dev.zooid.turn.end',
    )
    expect(turnEndCall).toBeDefined()
  })

  describe('stop_reason and turn_id', () => {
    async function turnEndContent(
      impl: (
        p: { threadId: string },
        agents: { onEvent: (n: string, e: unknown) => void },
      ) => Promise<unknown>,
    ) {
      const { transport, agents, client } = makeTransport()
      agents.prompt.mockImplementation(((_n: string, p: { threadId: string }) => impl(p, agents)) as never)
      await postTxn(transport.app, { events: [topLevelMention()] })
      await settleTurn()
      const call = client.sendCustomEvent.mock.calls.find(
        (c) => (c[0] as { eventType: string }).eventType === 'dev.zooid.turn.end',
      )
      return (call![0] as { content: Record<string, unknown> }).content
    }

    it('silent turn carries stop_reason and turn_id', async () => {
      const content = await turnEndContent(async () => ({ stopReason: 'end_turn', turnId: 'turn-9' }))
      expect(content).toMatchObject({ produced_output: false, stop_reason: 'end_turn', turn_id: 'turn-9' })
    })

    it('turn with output carries them too', async () => {
      const content = await turnEndContent(async (p, agents) => {
        agents.onEvent('architect', {
          type: 'agent_message_chunk',
          sessionId: 'sess-' + p.threadId,
          content: { type: 'text', text: 'hello back' },
        })
        return { stopReason: 'end_turn', turnId: 'turn-1' }
      })
      expect(content.produced_output).toBe(true)
      expect(content).toMatchObject({ stop_reason: 'end_turn', turn_id: 'turn-1' })
    })

    it('throwing turn has no stop_reason or turn_id', async () => {
      const content = await turnEndContent(async () => {
        throw new Error('boom')
      })
      expect(content.produced_output).toBe(false)
      expect('stop_reason' in content).toBe(false)
      expect('turn_id' in content).toBe(false)
    })

    it('registry without turnId omits turn_id', async () => {
      const content = await turnEndContent(async () => ({ stopReason: 'end_turn' }))
      expect('turn_id' in content).toBe(false)
      expect(content.stop_reason).toBe('end_turn')
    })
  })

  it('threads to the turn root', async () => {
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async () => ({
      stopReason: 'end_turn' as const,
    }))
    await postTxn(transport.app, { events: [topLevelMention()] })
    await settleTurn()

    const turnEndCall = client.sendCustomEvent.mock.calls.find(
      (c) => (c[0] as { eventType: string }).eventType === 'dev.zooid.turn.end',
    )
    expect(
      (turnEndCall![0] as { content: { 'm.relates_to': unknown } }).content['m.relates_to'],
    ).toEqual({ rel_type: 'm.thread', event_id: '$root' })
  })
})

describe('thread implicit triggers', () => {
  it('triggers the most-recent-posting agent for a bare reply in a thread', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    // Turn 1: user @mentions architect at top level. Agent-promotion makes
    // $root the thread root and architect a thread participant.
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'hi' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    agents.ensureSession.mockClear()

    // Turn 2: user replies in the thread WITHOUT @mention.
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$reply2',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'follow up',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()

    // architect should be triggered implicitly because they posted in the thread.
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$root',
      '!r:example.com',
      '$root',
    )
  })

  it("inherits the thread root's @mentions when no agent has posted yet", async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'long question',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    agents.ensureSession.mockClear()

    // User adds a clarifying reply in-thread before architect has replied.
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$clarify',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'btw focus on the auth module',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()
    // Per-session FIFO holds a fast follow-up until the original turn ends.
    expect(agents.ensureSession).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
    // It then inherits the root's @mention of architect.
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$root',
      '!r:example.com',
      '$root',
    )
  })

  it('does not trigger any agent for a bare top-level message', async () => {
    const { transport, agents } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$bare',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: { msgtype: 'm.text', body: 'just thinking out loud' },
        },
      ],
    })
    await settleTurn()
    expect(agents.ensureSession).not.toHaveBeenCalled()
  })

  it('an explicit @mention in a thread always triggers the named agent', async () => {
    const { transport, agents } = makeTransport()
    agents.prompt.mockImplementationOnce(async (_n: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'hi' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()

    agents.ensureSession.mockClear()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$reply',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'one more thing',
            'm.mentions': { user_ids: ['@architect:example.com'] },
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$root',
      '!r:example.com',
      '$root',
    )
  })
})

describe('dev.zooid.session_reset', () => {
  it('waits for async session cleanup before completing /clear', async () => {
    const { transport, agents } = makeTransport()
    let finish!: () => void
    agents.endSession.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    let settled = false
    const response = postTxn(transport.app, {
      events: [{
        type: 'dev.zooid.session_reset',
        event_id: '$reset-async',
        room_id: '!r:example.com',
        sender: '@human:example.com',
        content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
      }],
    }).then(() => { settled = true })
    await vi.waitFor(() => expect(agents.endSession).toHaveBeenCalled())
    expect(settled).toBe(false)
    finish()
    await response
    expect(settled).toBe(true)
  })
  it('ends the thread-keyed session when sent inside a thread', async () => {
    const { transport, agents } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.session_reset',
          event_id: '$reset',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    expect(agents.endSession).toHaveBeenCalledWith('architect', '$root')
  })

  it('is a no-op when sent at room scope (no thread relation)', async () => {
    const { transport, agents } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.session_reset',
          event_id: '$reset-room',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {},
        },
      ],
    })
    expect(agents.endSession).not.toHaveBeenCalled()
  })

  it('preserves thread routing state — bare reply after /clear still triggers the same agent', async () => {
    const { transport, agents } = makeTransport()
    // Turn 1: user @mentions architect — architect becomes a participant.
    agents.prompt.mockImplementation(async (_name: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'ok' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()

    // /clear in the thread.
    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.session_reset',
          event_id: '$reset',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    expect(agents.endSession).toHaveBeenCalledWith('architect', '$root')

    agents.ensureSession.mockClear()

    // Bare follow-up — no @mention — must still route to architect (most-recent-poster
    // rule survives /clear; only the agent's session memory is wiped).
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$followup',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'still here?',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$root',
      '!r:example.com',
      '$root',
    )
  })
})

describe('typing indicator lifecycle', () => {
  it('sets typing=true at runTurn start and typing=false in finally on success', async () => {
    const { transport, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e1',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(client.setTyping).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: '!r:example.com',
        asUserId: '@architect:example.com',
        typing: true,
        timeoutMs: 30_000,
      }),
    )
    finishPrompt()
    await settleTurn()
    expect(client.setTyping).toHaveBeenLastCalledWith(
      expect.objectContaining({
        roomId: '!r:example.com',
        asUserId: '@architect:example.com',
        typing: false,
      }),
    )
  })

  it('clears typing in finally even when prompt rejects', async () => {
    const { reg } = fakeRegistry()
    reg.prompt = vi.fn(async () => {
      throw new Error('boom')
    })
    const approvals = fakeApprovals()
    const client = fakeClient()
    const transport = createMatrixTransport({
      agents: reg as never,
      approvals: approvals as never,
      client: client as never,
      bindings: baseAgents,
      hsToken: 'hs-secret',
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e2',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const offCalls = client.setTyping.mock.calls.filter(
      ([arg]) => (arg as { typing: boolean }).typing === false,
    )
    expect(offCalls.length).toBeGreaterThan(0)
  })

  it('refreshes typing every 25s while the prompt is in flight', async () => {
    vi.useFakeTimers()
    try {
      const { transport, client, finishPrompt } = makeTransport()
      await postTxn(transport.app, {
        events: [
          {
            type: 'm.room.message',
            event_id: '$e3',
            origin_server_ts: Date.now(),
            room_id: '!r:example.com',
            sender: '@user:example.com',
            content: {
              msgtype: 'm.text',
              body: 'hi',
              'm.mentions': { user_ids: ['@architect:example.com'] },
            },
          },
        ],
      })
      await vi.advanceTimersByTimeAsync(0)
      const beforeTickCount = client.setTyping.mock.calls.length
      await vi.advanceTimersByTimeAsync(25_000)
      const afterTickCount = client.setTyping.mock.calls.length
      expect(afterTickCount).toBeGreaterThan(beforeTickCount)
      const lastTickArg = client.setTyping.mock.calls[afterTickCount - 1][0] as {
        typing: boolean
      }
      expect(lastTickArg.typing).toBe(true)
      finishPrompt()
      await vi.runOnlyPendingTimersAsync()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('presence lifecycle', () => {
  it('sets every agent online during bootstrap', async () => {
    const { transport, client } = makeTransport()
    await transport.bootstrap()
    expect(client.setPresence).toHaveBeenCalledWith(
      expect.objectContaining({
        asUserId: '@architect:example.com',
        presence: 'online',
      }),
    )
  })

  it('flips to unavailable around runTurn and back to online in finally', async () => {
    const { transport, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e4',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const seenUnavailable = client.setPresence.mock.calls.some(
      ([arg]) => (arg as { presence: string }).presence === 'unavailable',
    )
    expect(seenUnavailable).toBe(true)
    finishPrompt()
    await settleTurn()
    const last = client.setPresence.mock.calls.at(-1)?.[0] as {
      presence: string
    }
    expect(last.presence).toBe('online')
  })

  it('does not abort runTurn when setPresence rejects', async () => {
    const { transport, agents, client, finishPrompt } = makeTransport()
    client.setPresence.mockRejectedValue(new Error('hs hiccup'))
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e5',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'agent_message_chunk',
      sessionId: 'sess-$e5',
      content: { type: 'text', text: 'reply' },
    })
    finishPrompt()
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalled()
  })
})

describe('tool-call and plan event bridging', () => {
  async function startTurnAndGetSession() {
    const { transport, agents, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e6',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    return { transport, agents, client, finishPrompt, sessionId: 'sess-$e6' }
  }

  it('forwards tool_call as dev.zooid.tool_call in-room under the agent bot user', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession()
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'tool_call',
      sessionId,
      toolCallId: 'tc-1',
      title: 'Run tests',
      kind: 'execute',
      status: 'pending',
    })
    await settleTurn()
    expect(client.sendCustomEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: '!r:example.com',
        asUserId: '@architect:example.com',
        eventType: 'dev.zooid.tool_call',
        content: expect.objectContaining({
          session_id: sessionId,
          tool_call_id: 'tc-1',
          title: 'Run tests',
          kind: 'execute',
          status: 'pending',
        }),
      }),
    )
    finishPrompt()
    await settleTurn()
  })

  it('forwards tool_call_update as dev.zooid.tool_call_update', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession()
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'tool_call_update',
      sessionId,
      toolCallId: 'tc-1',
      status: 'completed',
    })
    await settleTurn()
    const call = client.sendCustomEvent.mock.calls.find(
      ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.tool_call_update',
    )
    expect(call).toBeDefined()
    finishPrompt()
    await settleTurn()
  })

  it('forwards plan as dev.zooid.plan', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession()
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'plan',
      sessionId,
      entries: [{ content: 'a', priority: 'high', status: 'pending' }],
    })
    await settleTurn()
    const call = client.sendCustomEvent.mock.calls.find(
      ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.plan',
    )
    expect(call).toBeDefined()
    finishPrompt()
    await settleTurn()
  })

  it('replays available_commands advertised during ensureSession (before the session ctx exists)', async () => {
    // Regression (ZOD040 ctx race): shims advertise commands during session
    // load/new — i.e. inside ensureSession, BEFORE runTurn registers the ctx.
    // Without buffer-and-replay the event hits onEvent with no ctx and is
    // dropped, so the command palette never fills. available_commands is only
    // ever emitted at session establishment, so this is its ONLY chance.
    const { transport, agents, client, finishPrompt } = makeTransport()
    agents.ensureSession.mockImplementation(async (_name: string, threadId: string) => {
      const sessionId = `sess-${threadId}`
      await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
        type: 'available_commands',
        sessionId,
        commands: [{ name: 'compact', description: 'Compact the context' }],
      })
      return sessionId
    })

    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e7',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()

    const call = client.sendCustomEvent.mock.calls.find(
      ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.available_commands_update',
    )
    expect(call).toBeDefined()
    expect((call![0] as { content: Record<string, unknown> }).content).toMatchObject({
      session_id: 'sess-$e7',
      available_commands: [{ name: 'compact', description: 'Compact the context' }],
    })
    finishPrompt()
    await settleTurn()
  })

  it('attaches m.relates_to thread when the originating message was in-thread', async () => {
    const { transport, agents, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e7',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()
    const sessionId = 'sess-$root'
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'tool_call',
      sessionId,
      toolCallId: 'tc-1',
      title: 'x',
    })
    await settleTurn()
    const call = client.sendCustomEvent.mock.calls.find(
      ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.tool_call',
    )
    expect((call?.[0] as { content: Record<string, unknown> }).content['m.relates_to']).toEqual({
      rel_type: 'm.thread',
      event_id: '$root',
    })
    finishPrompt()
    await settleTurn()
  })

  it('drops events with unknown sessionId', async () => {
    const { agents, client, finishPrompt } = await startTurnAndGetSession()
    const before = client.sendCustomEvent.mock.calls.length
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'tool_call',
      sessionId: 'sess-unknown',
      toolCallId: 'tc-1',
      title: 'x',
    })
    await settleTurn()
    expect(client.sendCustomEvent.mock.calls.length).toBe(before)
    finishPrompt()
    await settleTurn()
  })

  it('still buffers agent_message_chunk into the final m.room.message', async () => {
    const { transport, agents, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$e8',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const sessionId = 'sess-$e8'
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'agent_message_chunk',
      sessionId,
      content: { type: 'text', text: 'hello world' },
    })
    finishPrompt()
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ body: 'hello world' }),
      }),
    )
  })
})

describe('agent_message_chunk message-boundary buffering', () => {
  async function startTurn(eventId: string) {
    const { transport, agents, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: eventId,
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    return { agents, client, finishPrompt, sessionId: 'sess-' + eventId }
  }

  const emit = (
    agents: { onEvent: unknown },
    sessionId: string,
    text: string,
    messageId?: string,
  ) =>
    (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'agent_message_chunk',
      sessionId,
      content: { type: 'text', text },
      messageId,
    })

  const sentBody = (client: { sendMessage: { mock: { calls: unknown[][] } } }) =>
    (client.sendMessage.mock.calls[0]![0] as { content: { body: string } }).content.body

  const sentBodies = (client: { sendMessage: { mock: { calls: unknown[][] } } }) =>
    client.sendMessage.mock.calls.map((c) => (c[0] as { content: { body: string } }).content.body)

  it('flushes a separate Matrix message when messageId changes (opencode run-on)', async () => {
    // opencode streams "…it." under one message id, then "Filed:" under a NEW
    // id with no delimiter chunk. Each id is a distinct assistant message, so
    // each lands as its own Matrix message rather than welding into "it.Filed:"
    // (or being buffered into a single turn-end blob).
    const { agents, client, finishPrompt, sessionId } = await startTurn('$mid1')
    await emit(agents, sessionId, 'Let me file it.', 'msg_aaa')
    await emit(agents, sessionId, 'Filed: done', 'msg_bbb')
    finishPrompt()
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalledTimes(2)
    expect(sentBodies(client)).toEqual(['Let me file it.', 'Filed: done'])
  })

  it('does NOT break between chunks sharing a messageId (token streaming stays intact)', async () => {
    // Within one message, tokens carry their own leading spaces; we must
    // concatenate raw or we corrupt every streamed sentence.
    const { agents, client, finishPrompt, sessionId } = await startTurn('$mid2')
    await emit(agents, sessionId, 'Hello', 'msg_aaa')
    await emit(agents, sessionId, ' world', 'msg_aaa')
    await emit(agents, sessionId, '.', 'msg_aaa')
    finishPrompt()
    await settleTurn()
    expect(sentBody(client)).toBe('Hello world.')
  })

  it('flushes each message of a three-message run separately', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurn('$mid3')
    await emit(agents, sessionId, 'one.', 'msg_a')
    await emit(agents, sessionId, 'two.', 'msg_b')
    await emit(agents, sessionId, 'three.', 'msg_c')
    finishPrompt()
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalledTimes(3)
    expect(sentBodies(client)).toEqual(['one.', 'two.', 'three.'])
  })

  it('still breaks on an empty delimiter chunk (agents that signal that way)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurn('$mid4')
    await emit(agents, sessionId, 'before', 'msg_a')
    await emit(agents, sessionId, '', 'msg_a') // empty delimiter, same id
    await emit(agents, sessionId, 'after', 'msg_a')
    finishPrompt()
    await settleTurn()
    expect(sentBody(client)).toBe('before\n\nafter')
  })

  it('concatenates raw when chunks carry no messageId (e.g. Claude Code)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurn('$mid5')
    await emit(agents, sessionId, 'Hello', undefined)
    await emit(agents, sessionId, ' there', undefined)
    finishPrompt()
    await settleTurn()
    expect(sentBody(client)).toBe('Hello there')
  })

  it('flushes buffered text before a following plan event (interleaving)', async () => {
    // A turn that alternates prose and plan updates: each prose message must
    // land on the wire before the plan event that follows it, not be deferred
    // to turn end (the bug — everything buffered, then one blob after N plans).
    const { agents, client, finishPrompt, sessionId } = await startTurn('$mid6')
    await emit(agents, sessionId, 'Sure, making a list.', 'msg_a')
    await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
      type: 'plan',
      sessionId,
      entries: [{ content: 'Buy milk', status: 'pending' }],
    })
    await emit(agents, sessionId, 'Working through them.', 'msg_b')
    finishPrompt()
    await settleTurn()

    // Prose only — the folded per-turn mirror line (its create + finalize
    // edits) also goes through sendMessage, so select the prose by body.
    const prose = sentBodies(client)
      .map((body, i) => ({ body, order: client.sendMessage.mock.invocationCallOrder[i]! }))
      .filter((c) => c.body === 'Sure, making a list.' || c.body === 'Working through them.')
    expect(prose.map((c) => c.body)).toEqual(['Sure, making a list.', 'Working through them.'])
    const planIdx = client.sendCustomEvent.mock.calls.findIndex(
      ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.plan',
    )
    expect(planIdx).toBeGreaterThanOrEqual(0)
    // Order across both mocks: msg1 → plan → msg2.
    const plan = client.sendCustomEvent.mock.invocationCallOrder[planIdx]!
    expect(prose[0]!.order).toBeLessThan(plan)
    expect(plan).toBeLessThan(prose[1]!.order)
  })
})

describe('dev.zooid.interrupt handling', () => {
  it('dispatches cancelSession(agent.name, sessionId) for an interrupt that targets a tracked session', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$start',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()

    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.interrupt',
          event_id: '$int',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: { session_id: 'sess-$start', reason: 'user_initiated' },
        },
      ],
    })
    expect(agents.cancelSession).toHaveBeenCalledWith('architect', 'sess-$start')
    finishPrompt()
    await settleTurn()
  })

  it('drops interrupts with no session_id', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$s2',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.interrupt',
          event_id: '$int2',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {},
        },
      ],
    })
    expect(agents.cancelSession).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('drops interrupts whose session_id is not tracked', async () => {
    const { transport, agents } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.interrupt',
          event_id: '$int3',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: { session_id: 'sess-unknown' },
        },
      ],
    })
    expect(agents.cancelSession).not.toHaveBeenCalled()
  })

  it('cancels the matching session when interrupt carries a thread relation (no session_id)', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$threadRoot',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()

    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.interrupt',
          event_id: '$intT',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.thread', event_id: '$threadRoot' },
            reason: 'user_initiated',
          },
        },
      ],
    })
    expect(agents.cancelSession).toHaveBeenCalledWith('architect', 'sess-$threadRoot')
    finishPrompt()
    await settleTurn()
  })

  it('is idempotent — a second interrupt for the same session re-invokes cancelSession', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$s4',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const interrupt = (id: string) => ({
      events: [
        {
          type: 'dev.zooid.interrupt',
          event_id: id,
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: { session_id: 'sess-$s4' },
        },
      ],
    })
    await postTxn(transport.app, interrupt('$intA'))
    await postTxn(transport.app, interrupt('$intB'))
    expect(agents.cancelSession).toHaveBeenCalledTimes(2)
    finishPrompt()
    await settleTurn()
  })

  it('rejects interrupts on the AS endpoint without a valid hsToken', async () => {
    const { transport } = makeTransport()
    const r = await postTxn(
      transport.app,
      {
        events: [
          {
            type: 'dev.zooid.interrupt',
            event_id: '$bad',
            origin_server_ts: Date.now(),
            room_id: '!r:example.com',
            sender: '@user:example.com',
            content: { session_id: 'sess-x' },
          },
        ],
      },
      'Bearer wrong-secret',
    )
    expect(r.status).toBe(403)
  })
})

describe('typed /interrupt command', () => {
  const room = '!r:example.com'
  const taskBindings = [
    {
      name: 'supervisor',
      userId: '@supervisor:example.com',
      rooms: [{ alias: room }],
      trigger: 'mention' as const,
    },
    {
      name: 'worker',
      userId: '@worker:example.com',
      rooms: [{ alias: room }],
      trigger: 'mention' as const,
    },
  ]

  it('cancels the targeted session and never enqueues a turn', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd-root',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    agents.prompt.mockClear()

    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd-int',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: '/interrupt',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$cmd-root' },
          },
        },
      ],
    })
    expect(agents.cancelSession).toHaveBeenCalledWith('architect', 'sess-$cmd-root')
    // The command must not itself become a prompt.
    expect(agents.prompt).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('releases a held return on the typed path too, like the custom event', async () => {
    // The typed `/interrupt` entry point must funnel through the same
    // `interruptThread` as `dev.zooid.interrupt`; the consolidation puts
    // `returns.interrupt` (release/flag the deferred handoff return) inside it.
    const interruptSpy = vi.spyOn(PendingReturns.prototype, 'interrupt')
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd-root-2',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    interruptSpy.mockClear()

    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd-int-2',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: '/interrupt',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$cmd-root-2' },
          },
        },
      ],
    })
    expect(agents.cancelSession).toHaveBeenCalledWith('architect', 'sess-$cmd-root-2')
    expect(interruptSpy).toHaveBeenCalledWith('$cmd-root-2')
    interruptSpy.mockRestore()
    finishPrompt()
    await settleTurn()
  })

  it('closes an open task as cancelled when no live session handles it', async () => {
    const { transport, agents, client, finishPrompt } = makeTransport(undefined, taskBindings)
    const started = await transport.taskActions.startTasks(
      { agentName: 'supervisor', channelId: room, threadRoot: '$parent', sessionKey: '$parent' },
      { tasks: [{ agent: 'worker', prompt: 'audit' }] },
    )
    expect(started.results[0]).toMatchObject({ status: 'started' })
    const taskRoot = started.results[0]!.thread_id!
    // The assignment is never delivered, so the task has no live session.
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd-task',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: '/interrupt',
            'm.relates_to': { rel_type: 'm.thread', event_id: taskRoot },
          },
        },
      ],
    })
    expect(agents.cancelSession).not.toHaveBeenCalled()
    const finish = client.sendCustomEvent.mock.calls.find(
      (call) => (call[0] as { eventType: string }).eventType === 'dev.zooid.thread_result',
    )
    expect(finish?.[0]).toMatchObject({
      content: { agent: 'worker', status: 'cancelled', thread_id: taskRoot },
    })
    finishPrompt()
    await settleTurn()
  })

  it('ignores /interrupt authored by one of our agents', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    // Bind a live session to a thread root first. A top-level `/interrupt`
    // resolves as its own (unbound) root, so asserting on it would pass even
    // with the sender guard removed — a false negative. Posting the agent's
    // command as a reply to the live root makes the guard the only thing
    // preventing `interruptThread` from cancelling `sess-$agent-root`.
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$agent-root',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    agents.prompt.mockClear()

    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$agent-int',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@architect:example.com',
          content: {
            msgtype: 'm.text',
            body: '/interrupt',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$agent-root' },
          },
        },
      ],
    })
    expect(agents.cancelSession).not.toHaveBeenCalled()
    expect(agents.prompt).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('accepts the /interrupt@<agent> form, case-insensitively', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$suffix-root',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$suffix-int',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: '/INTERRUPT@architect',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$suffix-root' },
          },
        },
      ],
    })
    expect(agents.cancelSession).toHaveBeenCalledWith('architect', 'sess-$suffix-root')
    finishPrompt()
    await settleTurn()
  })

  it('consumes a top-level /interrupt without cancelling or enqueuing a turn', async () => {
    const { transport, agents } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$top-int',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: { msgtype: 'm.text', body: '/interrupt' },
        },
      ],
    })
    // Top-level, so the event resolves as its own root — nothing is bound to it.
    expect(agents.cancelSession).not.toHaveBeenCalled()
    expect(agents.prompt).not.toHaveBeenCalled()
  })

  it('leaves other slash strings and ordinary text as prose', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$prose-root',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: '/status please',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.prompt).toHaveBeenCalledTimes(1)
    expect(agents.cancelSession).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('posts a non-triggering confirmation notice after interrupting', async () => {
    const { transport, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$notice-root',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    client.sendMessage.mockClear()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$notice-int',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: '/interrupt',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$notice-root' },
          },
        },
      ],
    })
    const notice = client.sendMessage.mock.calls.find((call) =>
      String((call[0] as { content: { body?: string } }).content.body).includes('interrupted by'),
    )
    expect(notice?.[0]).toMatchObject({
      threadRoot: '$notice-root',
      content: { msgtype: 'm.notice', 'dev.zooid.mirror': true },
    })
    finishPrompt()
    await settleTurn()
  })
})

describe('bare stop/stopp interrupt trigger', () => {
  const room = '!r:example.com'

  it.each(['stop', ' STOP ', 'Stopp'])(
    'treats %j as an interrupt and never enqueues a turn',
    async (body) => {
      const { transport, agents, finishPrompt } = makeTransport()
      const root = `$stop-${body.trim().toLowerCase()}-root`
      await postTxn(transport.app, {
        events: [
          {
            type: 'm.room.message',
            event_id: root,
            origin_server_ts: Date.now(),
            room_id: room,
            sender: '@user:example.com',
            content: {
              msgtype: 'm.text',
              body: 'hi',
              'm.mentions': { user_ids: ['@architect:example.com'] },
            },
          },
        ],
      })
      await settleTurn()
      agents.prompt.mockClear()

      await postTxn(transport.app, {
        events: [
          {
            type: 'm.room.message',
            event_id: `${root}-int`,
            origin_server_ts: Date.now(),
            room_id: room,
            sender: '@user:example.com',
            content: {
              msgtype: 'm.text',
              body,
              'm.relates_to': { rel_type: 'm.thread', event_id: root },
            },
          },
        ],
      })
      expect(agents.cancelSession).toHaveBeenCalledWith('architect', `sess-${root}`)
      // The command must not itself become a prompt.
      expect(agents.prompt).not.toHaveBeenCalled()
      finishPrompt()
      await settleTurn()
    },
  )

  it('ignores a bare stop authored by one of our agents', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    // Bind a live session to the root first so the sender guard is the only
    // thing preventing `interruptThread` from cancelling it.
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$agent-stop-root',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    agents.prompt.mockClear()

    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$agent-stop',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@architect:example.com',
          content: {
            msgtype: 'm.text',
            body: 'stop',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$agent-stop-root' },
          },
        },
      ],
    })
    expect(agents.cancelSession).not.toHaveBeenCalled()
    expect(agents.prompt).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('leaves a sentence containing "stop" as prose', async () => {
    const { transport, agents, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$stop-prose',
          origin_server_ts: Date.now(),
          room_id: room,
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'please stop the build',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.prompt).toHaveBeenCalledTimes(1)
    expect(agents.cancelSession).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })
})

describe('full loop integration', () => {
  it('top-level @mention → in-thread reply → bare follow-up triggers same agent', async () => {
    const { transport, agents, client } = makeTransport()
    agents.prompt.mockImplementation(async (_n: string, p: { threadId: string }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'reply ' + p.threadId.slice(0, 6) },
      })
      return { stopReason: 'end_turn' as const }
    })

    // Turn 1: top-level mention.
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi @architect',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadRoot: '$root' }),
    )

    // Turn 2: bare reply in thread — implicit trigger, same session.
    agents.ensureSession.mockClear()
    client.sendMessage.mockClear()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$bare',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'follow up',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'architect',
      '$root',
      '!r:example.com',
      '$root',
    )
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadRoot: '$root' }),
    )
  })
})

// ─── Media pipeline tests ────────────────────────────────────────────────────

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const TINY_PNG = Buffer.from(TINY_PNG_B64, 'base64')

function fakeMedia() {
  return {
    download: vi.fn(async () => ({
      data: new Uint8Array(TINY_PNG),
      contentType: 'image/png',
    })),
    upload: vi.fn(async () => ({ content_uri: 'mxc://localhost/up1' })),
  }
}

const workspaceBinding = {
  ...baseAgents[0],
  workspaceDir: '/tmp/ws',
  agentWorkspacePath: '/workspace',
}

function makeMediaTransport(
  opts: {
    media?: ReturnType<typeof fakeMedia>
    writeAttachmentFn?: unknown
  } = {},
) {
  const { reg, finishPrompt } = fakeRegistry()
  const approvals = fakeApprovals()
  const client = fakeClient()
  const transport = createMatrixTransport({
    agents: reg as never,
    approvals: approvals as never,
    client: client as never,
    bindings: [workspaceBinding],
    hsToken: 'hs-secret',
    drainQuietMs: 0,
    media: opts.media as never,
    writeAttachmentFn: opts.writeAttachmentFn as never,
  })
  return { transport, agents: reg, client, finishPrompt }
}

function imageEvent(
  over: {
    size?: number
    mimetype?: string
    msgtype?: string
    body?: string
    eventId?: string
  } = {},
) {
  return {
    type: 'm.room.message',
    event_id: over.eventId ?? '$media1',
    room_id: '!r:example.com',
    sender: '@alice:example.com',
    content: {
      msgtype: over.msgtype ?? 'm.image',
      body: over.body ?? 'dog.png',
      url: 'mxc://localhost/abc',
      info: { mimetype: over.mimetype ?? 'image/png', size: over.size ?? 67 },
    },
  }
}

function mentionMsg(body: string, eventId = '$text1') {
  return {
    type: 'm.room.message',
    event_id: eventId,
    room_id: '!r:example.com',
    sender: '@alice:example.com',
    content: {
      msgtype: 'm.text',
      body: `@architect ${body}`,
      'm.mentions': { user_ids: ['@architect:example.com'] },
    },
  }
}

describe('inbound media', () => {
  it('media events do not trigger a turn; m.text from the same sender drains them inline', async () => {
    const media = fakeMedia()
    const { transport, agents } = makeMediaTransport({ media })

    // Image event: no turn fired
    await postTxn(transport.app, { events: [imageEvent()] })
    await settleTurn()
    expect(agents.prompt).not.toHaveBeenCalled()

    // m.text mention from same sender: turn fires, image block prepended
    agents.prompt.mockImplementation(async (_name: string, p: { content: unknown[] }) => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-$text1',
        content: { type: 'text', text: 'got it' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, { events: [mentionMsg('look at this')] })
    await settleTurn()

    expect(agents.prompt).toHaveBeenCalledOnce()
    const content = (agents.prompt.mock.calls[0][1] as { content: unknown[] }).content
    expect(content[0]).toMatchObject({
      type: 'image',
      data: TINY_PNG_B64,
      mimeType: 'image/png',
    })
    expect((content[1] as { type: string; text: string }).type).toBe('text')
    expect(media.download).toHaveBeenCalledOnce()
  })

  it('routes an oversized image to the file path with a resource_link block and prose line', async () => {
    const media = fakeMedia()
    const writeAttachmentFn = vi.fn(() => ({
      hostPath: '/tmp/ws/.zooid/attachments/media1/dog.png',
      agentPath: '/workspace/.zooid/attachments/media1/dog.png',
    }))
    const { transport, agents } = makeMediaTransport({
      media,
      writeAttachmentFn,
    })

    agents.prompt.mockResolvedValue({ stopReason: 'end_turn' as const })
    await postTxn(transport.app, { events: [imageEvent({ size: 600_000 })] }) // > MAX_INLINE_IMAGE_BYTES
    await postTxn(transport.app, { events: [mentionMsg('summarize')] })
    await settleTurn()

    const content = (agents.prompt.mock.calls[0][1] as { content: unknown[] }).content
    expect(content[0]).toMatchObject({
      type: 'resource_link',
      uri: 'file:///workspace/.zooid/attachments/media1/dog.png',
      name: 'dog.png',
    })
    expect((content[1] as { text: string }).text).toContain(
      '/workspace/.zooid/attachments/media1/dog.png',
    )
  })

  it('routes m.file to the workspace regardless of size', async () => {
    const media = fakeMedia()
    const writeAttachmentFn = vi.fn(() => ({
      hostPath: '/tmp/ws/.zooid/attachments/media1/report.pdf',
      agentPath: '/workspace/.zooid/attachments/media1/report.pdf',
    }))
    const { transport, agents } = makeMediaTransport({
      media,
      writeAttachmentFn,
    })

    agents.prompt.mockResolvedValue({ stopReason: 'end_turn' as const })
    await postTxn(transport.app, {
      events: [
        imageEvent({
          msgtype: 'm.file',
          body: 'report.pdf',
          mimetype: 'application/pdf',
        }),
      ],
    })
    await postTxn(transport.app, { events: [mentionMsg('read it')] })
    await settleTurn()

    expect(writeAttachmentFn).toHaveBeenCalledOnce()
    const content = (agents.prompt.mock.calls[0][1] as { content: unknown[] }).content
    expect((content[0] as { type: string }).type).toBe('resource_link')
  })

  it('emits dev.zooid.error (code media_failed) when download fails, still runs the turn text-only', async () => {
    const media = fakeMedia()
    media.download.mockRejectedValueOnce(new Error('download boom'))
    const { transport, agents, client } = makeMediaTransport({ media })

    agents.prompt.mockImplementation(async () => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-$text1',
        content: { type: 'text', text: 'ok' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(transport.app, { events: [imageEvent()] })
    await postTxn(transport.app, { events: [mentionMsg('look')] })
    await settleTurn()

    expect(client.sendCustomEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'dev.zooid.error',
        content: expect.objectContaining({ code: 'media_failed' }),
      }),
    )
    const content = (agents.prompt.mock.calls[0][1] as { content: unknown[] }).content
    expect(content).toHaveLength(1)
    expect((content[0] as { type: string }).type).toBe('text')
  })
})

describe('outbound agent images', () => {
  it('uploads an image chunk and sends a threaded m.image as the agent user', async () => {
    const media = fakeMedia()
    const { transport, agents, client } = makeMediaTransport({ media })

    agents.prompt.mockImplementation(async () => {
      // Emit image block during prompt
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-$text1',
        content: { type: 'image', data: TINY_PNG_B64, mimeType: 'image/png' },
      })
      // Also emit text block so the turn isn't empty
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-$text1',
        content: { type: 'text', text: 'here is the image' },
      })
      return { stopReason: 'end_turn' as const }
    })

    await postTxn(transport.app, { events: [mentionMsg('show me an image')] })
    await settleTurn()
    // Give async upload/send a moment to settle
    await new Promise((r) => setTimeout(r, 10))

    expect(media.upload).toHaveBeenCalledWith(
      expect.objectContaining({
        contentType: 'image/png',
        asUserId: '@architect:example.com',
      }),
    )
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        asUserId: '@architect:example.com',
        content: expect.objectContaining({
          msgtype: 'm.image',
          url: 'mxc://localhost/up1',
          info: expect.objectContaining({
            mimetype: 'image/png',
            size: TINY_PNG.length,
          }),
        }),
      }),
    )
  })

  it('does not throw when an audio block arrives (non-goal — warn and drop)', async () => {
    const media = fakeMedia()
    const { transport, agents } = makeMediaTransport({ media })

    agents.prompt.mockImplementation(async () => {
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-$text1',
        content: { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
      })
      agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-$text1',
        content: { type: 'text', text: 'ok' },
      })
      return { stopReason: 'end_turn' as const }
    })

    await expect(
      postTxn(transport.app, { events: [mentionMsg('test audio')] }),
    ).resolves.not.toThrow()
    await settleTurn()
  })
})

describe('ad-hoc bot invite declines', () => {
  let n = 0
  const invite = (stateKey: string, sender: string) => ({
    type: 'm.room.member',
    event_id: `$inv${++n}`,
    room_id: '!r:example.com',
    sender,
    state_key: stateKey,
    content: { membership: 'invite' },
  })

  it('declines an invite to the AS bot from a human, with a reason', async () => {
    const { transport, client } = makeTransport()
    await postTxn(transport.app, {
      events: [invite('@zooid:example.com', '@zongshan:example.com')],
    })
    expect(client.leaveRoom).toHaveBeenCalledWith('!r:example.com', '@zooid:example.com', {
      reason: expect.stringContaining('zooid.yaml'),
    })
  })

  it('declines an invite to an agent from a human', async () => {
    const { transport, client } = makeTransport()
    await postTxn(transport.app, {
      events: [invite('@architect:example.com', '@zongshan:example.com')],
    })
    expect(client.leaveRoom).toHaveBeenCalledWith(
      '!r:example.com',
      '@architect:example.com',
      expect.objectContaining({ reason: expect.any(String) }),
    )
  })

  it('does NOT decline a provisioning invite (inviter is our AS bot)', async () => {
    const { transport, client } = makeTransport()
    await postTxn(transport.app, {
      events: [invite('@architect:example.com', '@zooid:example.com')],
    })
    expect(client.leaveRoom).not.toHaveBeenCalled()
  })

  it('ignores an invite to a human (not one of our bots)', async () => {
    const { transport, client } = makeTransport()
    await postTxn(transport.app, {
      events: [invite('@dave:example.com', '@zongshan:example.com')],
    })
    expect(client.leaveRoom).not.toHaveBeenCalled()
  })
})

describe('directional agent-to-agent handoffs', () => {
  const parentSub = [
    {
      name: 'parent',
      userId: '@parent:example.com',
      rooms: [{ alias: '!r:example.com' }],
      trigger: 'mention' as const,
    },
    {
      name: 'sub',
      userId: '@sub:example.com',
      rooms: [{ alias: '!r:example.com' }],
      trigger: 'mention' as const,
    },
  ]

  function makePairTransport() {
    const { reg } = fakeRegistry()
    const approvals = fakeApprovals()
    const client = fakeClient()
    // Resolve prompts immediately so runTurn completes and `participants` append.
    reg.prompt.mockImplementation(async () => ({
      stopReason: 'end_turn' as const,
    }))
    const transport = createMatrixTransport({
      agents: reg as never,
      approvals: approvals as never,
      client: client as never,
      bindings: parentSub,
      hsToken: 'hs-secret',
      botUserId: '@zooid:example.com',
      drainQuietMs: 0,
    })
    return { transport, agents: reg, client }
  }

  // Post one m.room.message. Top-level unless `root` is given (then it's a
  // thread reply on that root). `mentions` sets m.mentions.user_ids. When the
  // sender is one of this describe's agent bindings and mentions a single
  // agent, that mention is also a handoff call ([[ZOD092]]).
  function post(
    transport: ReturnType<typeof makePairTransport>['transport'],
    o: { id: string; sender: string; root?: string; mentions?: string[] },
  ) {
    const content: Record<string, unknown> = { msgtype: 'm.text', body: 'x' }
    if (o.mentions) content['m.mentions'] = { user_ids: o.mentions }
    if (o.root) content['m.relates_to'] = { rel_type: 'm.thread', event_id: o.root }
    const isAgent = parentSub.some((b) => b.userId === o.sender)
    if (isAgent && o.mentions?.length === 1)
      content['dev.zooid.handoff'] = { version: 1, call_id: o.id, caller: o.sender, callee: o.mentions[0] }
    return postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: o.id,
          room_id: '!r:example.com',
          sender: o.sender,
          content,
        },
      ],
    })
  }

  it("a parent's ack does not re-trigger the sub, but the sub's reply notifies the parent", async () => {
    const { transport, agents } = makePairTransport()

    // 1. Human @mentions parent (top-level) → thread root is $root.
    await post(transport, {
      id: '$root',
      sender: '@alice:example.com',
      mentions: ['@parent:example.com'],
    })
    await settleTurn()

    // 2. Parent replies in-thread @mentioning sub → sub is called; caller[sub]=parent.
    //    [[ZOD071]]: this call opens a fresh handoff arc for sub, keyed by $p1.
    await post(transport, {
      id: '$p1',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@sub:example.com'],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith('sub', '$root|$p1', '!r:example.com', '$root')

    agents.ensureSession.mockClear()

    // 3. Sub replies bare → bubbles UP to its caller (parent), nobody else.
    await post(transport, {
      id: '$s1',
      sender: '@sub:example.com',
      root: '$root',
    })
    await postTurnEnd(transport.app, { agent: 'sub', root: '$root' })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith('parent', '$root', '!r:example.com', '$root')
    expect(agents.ensureSession.mock.calls.map((c) => c[0])).not.toContain('sub')

    agents.ensureSession.mockClear()

    // 4. Parent replies bare (the "ack") → parent has no caller → routes to NOBODY.
    //    This is the loop guard: sub is NOT re-triggered.
    await post(transport, {
      id: '$p2',
      sender: '@parent:example.com',
      root: '$root',
    })
    await settleTurn()
    expect(agents.ensureSession).not.toHaveBeenCalled()
  })

  it('coalesces every message in a callee turn into one return, including an explicit @caller', async () => {
    const { transport, agents } = makePairTransport()

    await post(transport, {
      id: '$root',
      sender: '@alice:example.com',
      mentions: ['@parent:example.com'],
    })
    await settleTurn()
    await post(transport, {
      id: '$p1',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@sub:example.com'],
    })
    await settleTurn()
    agents.ensureSession.mockClear()
    agents.prompt.mockClear()

    // Tool boundaries can flush several assistant messages in one turn. The
    // last one may explicitly address the caller; none may wake it early.
    await post(transport, { id: '$s1', sender: '@sub:example.com', root: '$root' })
    await post(transport, {
      id: '$s2',
      sender: '@sub:example.com',
      root: '$root',
      mentions: ['@parent:example.com'],
    })
    await settleTurn()
    expect(agents.ensureSession).not.toHaveBeenCalled()

    await postTurnEnd(transport.app, { agent: 'sub', root: '$root' })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledTimes(1)
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'parent',
      '$root',
      '!r:example.com',
      '$root',
    )
    expect(agents.prompt).toHaveBeenCalledWith(
      'parent',
      expect.objectContaining({
        content: [
          expect.objectContaining({ type: 'text', text: '[handoff return] from sub\n\nx' }),
        ],
      }),
    )
  })

  it('rebuildThreadState reconstructs caller[] from the timeline after a restart', async () => {
    const client = {
      // root: human @mentions parent (no caller — human sender).
      fetchEvent: vi.fn(async () => ({
        type: 'm.room.message',
        sender: '@alice:example.com',
        content: { 'm.mentions': { user_ids: ['@parent:example.com'] } },
      })),
      // thread: parent hands off to sub (caller[sub]=parent), then sub replies bare.
      fetchThreadRelations: vi.fn(async () => ({
        chunk: [
          {
            type: 'm.room.message',
            sender: '@parent:example.com',
            content: {
              'm.mentions': { user_ids: ['@sub:example.com'] },
              'dev.zooid.handoff': { version: 1, call_id: 'c1', caller: '@parent:example.com', callee: '@sub:example.com' },
            },
          },
          {
            type: 'm.room.message',
            sender: '@sub:example.com',
            content: { body: 'ack' },
          },
        ],
      })),
    }
    const state = await rebuildThreadState(client as never, '!r:example.com', '$root', parentSub)
    expect(state.callers).toEqual({ '@sub:example.com': '@parent:example.com' })
    expect(state.rootMentions).toEqual(['parent'])
    expect(state.participants).toEqual(['parent', 'sub'])
  })

  it('rebuildThreadState ignores a marked mirror notice when seeding mentions and callers', async () => {
    // The mirror quotes `bebop`, which the real prose never mentions — so these
    // assertions fail if the mirror is not skipped. (Quoting the same `@sub` the
    // prose mentions would make the case pass with the guard removed.)
    const bindings = [
      ...parentSub,
      {
        name: 'bebop',
        userId: '@bebop:example.com',
        rooms: [{ alias: '!r:example.com' }],
        trigger: 'mention' as const,
      },
    ]
    const client = {
      // root: human @mentions parent.
      fetchEvent: vi.fn(async () => ({
        type: 'm.room.message',
        sender: '@alice:example.com',
        content: { 'm.mentions': { user_ids: ['@parent:example.com'] } },
      })),
      // thread: a marked mirror notice (from another workstation's daemon)
      // quotes @bebop and must be ignored, then parent's real prose mentions
      // sub. Neither seeds a call edge anymore — only a structured handoff
      // does — but the mirror must not seed mentions or participants.
      fetchThreadRelations: vi.fn(async () => ({
        chunk: [
          {
            event_id: '$mirror',
            type: 'm.room.message',
            sender: '@remote:other.example.com',
            content: {
              msgtype: 'm.notice',
              body: '🔧 parent: zooid_get_history — @bebop:example.com',
              'dev.zooid.mirror': true,
            },
          },
          {
            event_id: '$prose',
            type: 'm.room.message',
            sender: '@parent:example.com',
            content: {
              msgtype: 'm.text',
              body: '@sub:example.com please run the suite',
              'm.mentions': { user_ids: ['@sub:example.com'] },
            },
          },
        ],
      })),
    }
    const state = await rebuildThreadState(client as never, '!r:example.com', '$root', bindings)
    // The human root mention seeds `parent`. Without the mirror guard the marked
    // notice's quoted `@bebop` would seed rootMentions (its remote `m.notice`
    // sender is not a known agent) and it would be counted as a participant.
    expect(state.rootMentions).toEqual(['parent'])
    expect(state.callers).toEqual({})
    expect(state.handoffs).toEqual({})
    expect(state.participants).toEqual(['parent'])
  })
})

describe('handoff return session affinity ([[ZOD071]])', () => {
  const bindings = [
    { name: 'parent', userId: '@parent:example.com', rooms: [{ alias: '!r:example.com' }], trigger: 'mention' as const },
    { name: 'sub', userId: '@sub:example.com', rooms: [{ alias: '!r:example.com' }], trigger: 'mention' as const },
    { name: 'third', userId: '@third:example.com', rooms: [{ alias: '!r:example.com' }], trigger: 'mention' as const },
  ]

  function make() {
    const { reg } = fakeRegistry()
    reg.prompt.mockImplementation(async () => ({ stopReason: 'end_turn' as const }))
    const transport = createMatrixTransport({
      agents: reg as never,
      approvals: fakeApprovals() as never,
      client: fakeClient() as never,
      bindings,
      hsToken: 'hs-secret',
      botUserId: '@zooid:example.com',
      drainQuietMs: 0,
    })
    return { transport, agents: reg }
  }

  function post(
    transport: ReturnType<typeof make>['transport'],
    o: { id: string; sender: string; root?: string; mentions?: string[] },
  ) {
    const content: Record<string, unknown> = { msgtype: 'm.text', body: 'x' }
    if (o.mentions) content['m.mentions'] = { user_ids: o.mentions }
    if (o.root) content['m.relates_to'] = { rel_type: 'm.thread', event_id: o.root }
    if (bindings.some((b) => b.userId === o.sender) && o.mentions?.length === 1)
      content['dev.zooid.handoff'] = { version: 1, call_id: o.id, caller: o.sender, callee: o.mentions[0] }
    return postTxn(transport.app, {
      events: [
        { type: 'm.room.message', event_id: o.id, room_id: '!r:example.com', sender: o.sender, content },
      ],
    })
  }

  // Regression: a caller that is itself pulled into the thread *after* it made a
  // handoff gets a new arc. The held return must still wake the session that
  // opened the call, not the newer arc that ambient thread state points at.
  it('delivers a held return to the caller session that opened the call, not a later arc', async () => {
    const { transport, agents } = make()

    await post(transport, { id: '$root', sender: '@alice:example.com', mentions: ['@parent:example.com'] })
    await settleTurn()

    // parent → sub: opens sub's pending return, pinned to parent's session $root.
    await post(transport, { id: '$c1', sender: '@parent:example.com', root: '$root', mentions: ['@sub:example.com'] })
    await settleTurn()

    // third → parent: mints a new arc ($root|$c2) for parent in the same thread.
    await post(transport, { id: '$c2', sender: '@third:example.com', root: '$root', mentions: ['@parent:example.com'] })
    await settleTurn()
    agents.ensureSession.mockClear()

    // sub's bare reply + turn end releases the return to parent.
    await post(transport, { id: '$s1', sender: '@sub:example.com', root: '$root' })
    await postTurnEnd(transport.app, { agent: 'sub', root: '$root' })
    await settleTurn()

    expect(agents.ensureSession).toHaveBeenCalledWith('parent', '$root', '!r:example.com', '$root')
  })
})

describe('per-handoff session isolation ([[ZOD071]])', () => {
  const mkBinding = (name: string) => ({
    name,
    userId: `@${name}:example.com`,
    rooms: [{ alias: '!r:example.com' }],
    trigger: 'mention' as const,
  })
  const trio = [mkBinding('parent'), mkBinding('bebop'), mkBinding('rocksteady')]

  function makeTrioTransport() {
    const { reg } = fakeRegistry()
    const approvals = fakeApprovals()
    const client = fakeClient()
    // Session ids must be unique per (agent, key) — the shared-prompt default
    // fake returns `sess-${threadId}`, which would collide for two subs
    // called by the same event (same composed key, different agent).
    reg.ensureSession.mockImplementation(
      async (name: string, threadId: string) => `sess-${name}-${threadId}`,
    )
    // Per-agent prompt gates: parent turns resolve immediately; sub turns stay
    // open until released, so both arcs are provably IN FLIGHT at once.
    const gates = new Map<string, () => void>()
    reg.prompt.mockImplementation(async (name: string) => {
      if (name === 'parent') return { stopReason: 'end_turn' as const }
      return new Promise<{ stopReason: 'end_turn' }>((res) =>
        gates.set(name, () => res({ stopReason: 'end_turn' as const })),
      )
    })
    const transport = createMatrixTransport({
      agents: reg as never,
      approvals: approvals as never,
      client: client as never,
      bindings: trio,
      hsToken: 'hs-secret',
      botUserId: '@zooid:example.com',
      drainQuietMs: 0,
    })
    return { transport, agents: reg, client, gates }
  }

  function post(
    transport: ReturnType<typeof makeTrioTransport>['transport'],
    o: { id: string; sender: string; root?: string; mentions?: string[] },
  ) {
    const content: Record<string, unknown> = { msgtype: 'm.text', body: 'x' }
    if (o.mentions) content['m.mentions'] = { user_ids: o.mentions }
    if (o.root) content['m.relates_to'] = { rel_type: 'm.thread', event_id: o.root }
    const isAgent = trio.some((b) => b.userId === o.sender)
    if (isAgent && o.mentions?.length === 1)
      content['dev.zooid.handoff'] = { version: 1, call_id: o.id, caller: o.sender, callee: o.mentions[0] }
    return postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: o.id,
          room_id: '!r:example.com',
          sender: o.sender,
          content,
        },
      ],
    })
  }
  const agentsCalled = (reg: ReturnType<typeof fakeRegistry>['reg']) =>
    reg.ensureSession.mock.calls.map((c) => c[0] as string)

  it('fans out to two subs via two handoff events, runs their arcs concurrently with interleaved completion, and returns control to the parent once per sub', async () => {
    const { transport, agents, gates } = makeTrioTransport()

    // 1. Human @parent (top-level, $root) → parent gets the THREAD-LEVEL
    //    session; the real threadRoot rides along as the context ref.
    await post(transport, {
      id: '$root',
      sender: '@alice:example.com',
      mentions: ['@parent:example.com'],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith('parent', '$root', '!r:example.com', '$root')

    // 2. Parent calls BOTH subs, one handoff event per callee ([[ZOD092]]).
    //    Each sub gets its own fresh arc session, keyed by its own call event.
    await post(transport, {
      id: '$call-b',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@bebop:example.com'],
    })
    await settleTurn()
    await post(transport, {
      id: '$call-r',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@rocksteady:example.com'],
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'bebop',
      '$root|$call-b',
      '!r:example.com',
      '$root',
    )
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'rocksteady',
      '$root|$call-r',
      '!r:example.com',
      '$root',
    )
    // Both sub turns are open simultaneously — the arcs are concurrent, not
    // queued. Their thread events will interleave; that's the point.
    expect(gates.size).toBe(2)

    agents.ensureSession.mockClear()

    // 3. Rocksteady finishes FIRST (reverse of call order — interleaved).
    //    Its bare return routes ONLY to parent, resuming parent's continuous
    //    thread-level session; the sibling is untouched.
    gates.get('rocksteady')!()
    await settleTurn()
    await post(transport, {
      id: '$r1',
      sender: '@rocksteady:example.com',
      root: '$root',
    })
    await postTurnEnd(transport.app, { agent: 'rocksteady', root: '$root' })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith('parent', '$root', '!r:example.com', '$root')
    expect(agentsCalled(agents)).not.toContain('bebop')

    agents.ensureSession.mockClear()

    // 4. Bebop finishes second — same story, sibling untouched. Parent has
    //    now been handed control exactly once per sub, both times in the
    //    SAME thread-level session (it aggregates the two results).
    gates.get('bebop')!()
    await settleTurn()
    await post(transport, {
      id: '$b1',
      sender: '@bebop:example.com',
      root: '$root',
    })
    await postTurnEnd(transport.app, { agent: 'bebop', root: '$root' })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith('parent', '$root', '!r:example.com', '$root')
    expect(agentsCalled(agents)).not.toContain('rocksteady')
  })

  it('re-delegating to the same sub opens a FRESH session (Option A: cold re-invoke)', async () => {
    const { transport, agents, gates } = makeTrioTransport()

    await post(transport, {
      id: '$root',
      sender: '@alice:example.com',
      mentions: ['@parent:example.com'],
    })
    await settleTurn()

    // First delegation: arc $p1.
    await post(transport, {
      id: '$p1',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@bebop:example.com'],
    })
    await settleTurn()
    gates.get('bebop')!()
    await settleTurn()
    await post(transport, {
      id: '$b1',
      sender: '@bebop:example.com',
      root: '$root',
    })
    await postTurnEnd(transport.app, { agent: 'bebop', root: '$root' })
    await settleTurn()

    // Second delegation: arc $p2 — a NEW session key, not a resume.
    await post(transport, {
      id: '$p2',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@bebop:example.com'],
    })
    await settleTurn()
    gates.get('bebop')!()
    await settleTurn()

    const bebopKeys = agents.ensureSession.mock.calls
      .filter((c) => c[0] === 'bebop')
      .map((c) => c[1])
    expect(bebopKeys).toEqual(['$root|$p1', '$root|$p2'])
  })

  it("a human bare reply to the last-posting sub resumes the sub's current arc", async () => {
    const { transport, agents, gates } = makeTrioTransport()

    await post(transport, {
      id: '$root',
      sender: '@alice:example.com',
      mentions: ['@parent:example.com'],
    })
    await settleTurn()
    await post(transport, {
      id: '$p1',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@bebop:example.com'],
    })
    await settleTurn()
    gates.get('bebop')!()
    await settleTurn() // participants: [parent, bebop] — bebop is last poster

    agents.ensureSession.mockClear()

    // Human "why did you do X?" — routes to bebop (last poster) and lands in
    // the session that DID the work, not a cold thread-level one.
    await post(transport, {
      id: '$h1',
      sender: '@alice:example.com',
      root: '$root',
    })
    await settleTurn()
    expect(agents.ensureSession).toHaveBeenCalledWith(
      'bebop',
      '$root|$p1',
      '!r:example.com',
      '$root',
    )
  })

  it('/clear (session_reset) ends the thread-level session AND every handoff arc', async () => {
    const { transport, agents, gates } = makeTrioTransport()

    await post(transport, {
      id: '$root',
      sender: '@alice:example.com',
      mentions: ['@parent:example.com'],
    })
    await settleTurn()
    await post(transport, {
      id: '$p1',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@bebop:example.com'],
    })
    await settleTurn()
    await post(transport, {
      id: '$p1r',
      sender: '@parent:example.com',
      root: '$root',
      mentions: ['@rocksteady:example.com'],
    })
    await settleTurn()
    gates.get('bebop')!()
    gates.get('rocksteady')!()
    await settleTurn()

    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.session_reset',
          event_id: '$reset',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()

    const ended = agents.endSession.mock.calls.map((c) => `${c[0]}:${c[1]}`)
    expect(ended).toContain('parent:$root')
    expect(ended).toContain('bebop:$root')
    expect(ended).toContain('rocksteady:$root')
    expect(ended).toContain('bebop:$root|$p1')
    expect(ended).toContain('rocksteady:$root|$p1r')
  })

  it('/clear right after a restart rebuilds thread state so arc sessions are still ended', async () => {
    const { transport, agents, client } = makeTrioTransport()
    // No prior inbound events — simulate a daemon restart: threadStates is
    // empty, but the timeline (via the client fetchers) knows the arc.
    ;(client as unknown as Record<string, unknown>).fetchEvent = vi.fn(async () => ({
      type: 'm.room.message',
      sender: '@alice:example.com',
      content: { 'm.mentions': { user_ids: ['@parent:example.com'] } },
    }))
    ;(client as unknown as Record<string, unknown>).fetchThreadRelations = vi.fn(async () => ({
      chunk: [
        {
          type: 'm.room.message',
          event_id: '$p1',
          sender: '@parent:example.com',
          content: {
            'm.mentions': { user_ids: ['@bebop:example.com'] },
            'dev.zooid.handoff': { version: 1, call_id: 'p1', caller: '@parent:example.com', callee: '@bebop:example.com' },
          },
        },
      ],
    }))

    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.session_reset',
          event_id: '$reset',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        },
      ],
    })
    await settleTurn()

    const ended = agents.endSession.mock.calls.map((c) => `${c[0]}:${c[1]}`)
    expect(ended).toContain('bebop:$root')
    expect(ended).toContain('bebop:$root|$p1')
  })

  it('rebuildThreadState reconstructs handoff arcs (multi-sub + re-delegation) from the timeline', async () => {
    const client = {
      fetchEvent: vi.fn(async () => ({
        type: 'm.room.message',
        sender: '@alice:example.com',
        content: { 'm.mentions': { user_ids: ['@parent:example.com'] } },
      })),
      fetchThreadRelations: vi.fn(async () => ({
        chunk: [
          {
            type: 'm.room.message',
            event_id: '$call-b',
            sender: '@parent:example.com',
            content: {
              'm.mentions': { user_ids: ['@bebop:example.com'] },
              'dev.zooid.handoff': { version: 1, call_id: 'call-b', caller: '@parent:example.com', callee: '@bebop:example.com' },
            },
          },
          {
            type: 'm.room.message',
            event_id: '$call-r',
            sender: '@parent:example.com',
            content: {
              'm.mentions': { user_ids: ['@rocksteady:example.com'] },
              'dev.zooid.handoff': { version: 1, call_id: 'call-r', caller: '@parent:example.com', callee: '@rocksteady:example.com' },
            },
          },
          {
            type: 'm.room.message',
            event_id: '$b1',
            sender: '@bebop:example.com',
            content: { body: 'done' },
          },
          {
            type: 'm.room.message',
            event_id: '$call-b2',
            sender: '@parent:example.com',
            content: {
              'm.mentions': { user_ids: ['@bebop:example.com'] },
              'dev.zooid.handoff': { version: 1, call_id: 'call-b2', caller: '@parent:example.com', callee: '@bebop:example.com' },
            },
          },
        ],
      })),
    }
    const state = await rebuildThreadState(client as never, '!r:example.com', '$root', trio)
    expect(state.handoffs).toEqual({
      '@bebop:example.com': ['$call-b', '$call-b2'],
      '@rocksteady:example.com': ['$call-r'],
    })
    expect(state.callers).toEqual({
      '@bebop:example.com': '@parent:example.com',
      '@rocksteady:example.com': '@parent:example.com',
    })
  })
})

describe('taskActions.describeRole', () => {
  function makeTaskTransport() {
    const { reg, finishPrompt } = fakeRegistry()
    const approvals = fakeApprovals()
    const client = fakeClient()
    const bindings = [
      ...baseAgents,
      {
        name: 'worker',
        userId: '@worker:example.com',
        rooms: [{ alias: '!r:example.com' }],
        trigger: 'mention' as const,
      },
    ]
    const transport = createMatrixTransport({
      agents: reg as never,
      approvals: approvals as never,
      client: client as never,
      bindings,
      hsToken: 'hs-secret',
      botUserId: '@zooid:example.com',
      drainQuietMs: 0,
    })
    return { transport, finishPrompt }
  }

  it('describeRole reports assignee and depth for a task thread', async () => {
    const { transport } = makeTaskTransport()
    const started = await transport.taskActions.startTasks(
      {
        agentName: 'architect',
        channelId: '!r:example.com',
        threadRoot: '$parent',
        sessionKey: '$parent',
      },
      { tasks: [{ agent: 'worker', prompt: 'do the thing' }] },
    )
    const result = started.results[0]!
    expect(result.status).toBe('started')
    const threadId = (result as { thread_id: string }).thread_id
    const role = await transport.taskActions.describeRole({
      agentName: 'worker',
      channelId: '!r:example.com',
      threadRoot: threadId,
      sessionKey: threadId,
    })
    expect(role).toEqual({ is_task_assignee: true, can_start_task_threads: false, can_handoff: true })
  })

  it('describeRole reports a plain mention as neither assignee nor capped', async () => {
    const { transport } = makeTaskTransport()
    const role = await transport.taskActions.describeRole({
      agentName: 'architect',
      channelId: '!r:example.com',
      threadRoot: '$other',
      sessionKey: '$other',
    })
    expect(role).toEqual({ is_task_assignee: false, can_start_task_threads: true, can_handoff: true })
  })
})

describe('delegated task completion routing', () => {
  const room = '!r:example.com'
  const taskRouteBindings = [
    {
      name: 'supervisor',
      userId: '@supervisor:example.com',
      rooms: [{ alias: room }],
      trigger: 'mention' as const,
    },
    {
      name: 'worker',
      userId: '@worker:example.com',
      rooms: [{ alias: room }],
      trigger: 'mention' as const,
    },
  ]

  async function resetThread(
    t: ReturnType<typeof makeTransport>,
    root: string,
    eventId: string,
  ) {
    await postTxn(t.transport.app, {
      events: [
        {
          type: 'dev.zooid.session_reset',
          event_id: eventId,
          room_id: room,
          sender: '@alice:example.com',
          content: { 'm.relates_to': { rel_type: 'm.thread', event_id: root } },
        },
      ],
    })
  }

  async function runTaskToCompletion(opts: { resetSpawning?: boolean } = {}) {
    const t = makeTransport(undefined, taskRouteBindings)
    t.agents.prompt.mockImplementation(async (name: string, p: { threadId: string }) => {
      if (name === 'worker')
        t.agents.onEvent('worker', {
          type: 'agent_message_chunk',
          sessionId: 'sess-' + p.threadId,
          content: { type: 'text', text: 'audit is clean' },
        })
      return { stopReason: 'end_turn' as const }
    })
    const started = await t.transport.taskActions.startTasks(
      {
        agentName: 'supervisor',
        channelId: room,
        threadRoot: '$spawn-root',
        sessionKey: '$spawn-root',
      },
      { tasks: [{ agent: 'worker', prompt: 'audit' }] },
    )
    const taskRoot = (started.results[0] as { thread_id: string }).thread_id
    if (opts.resetSpawning) await resetThread(t, '$spawn-root', '$reset-spawn')

    await deliverAssignment(t, taskRoot)
    await settleTurn()
    return { ...t, taskRoot }
  }

  async function deliverAssignment(t: ReturnType<typeof makeTransport>, taskRoot: string) {
    // Deliver the assignment the daemon posted, so worker has a live session.
    const assignment = t.client.sendMessage.mock.calls.find(
      ([a]) => (a as { content?: Record<string, unknown> }).content?.['dev.zooid.thread_start'],
    )![0] as { asUserId: string; content: Record<string, unknown> }
    await postTxn(t.transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: taskRoot,
          origin_server_ts: Date.now(),
          room_id: room,
          sender: assignment.asUserId,
          content: assignment.content,
        },
      ],
    })
  }

  const noticeIn = (client: ReturnType<typeof fakeClient>, root: string) =>
    client.sendMessage.mock.calls.some(
      ([a]) => (a as { threadRoot?: string }).threadRoot === root,
    )

  it('delivers the completion into the task thread, not the spawning thread', async () => {
    const { agents, client, taskRoot } = await runTaskToCompletion()

    // The terminal result is published under the task root.
    expect(client.sendCustomEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'dev.zooid.thread_result',
        content: expect.objectContaining({ thread_id: taskRoot }),
      }),
    )
    // The completion notice and the caller wake are in the task thread…
    expect(client.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadRoot: taskRoot,
        content: expect.objectContaining({
          msgtype: 'm.notice',
          'dev.zooid.thread_result': expect.anything(),
        }),
      }),
    )
    expect(agents.prompt).toHaveBeenCalledWith(
      'supervisor',
      expect.objectContaining({ threadId: taskRoot }),
    )
    // …and nothing — notice or wake — is routed to the spawning thread.
    expect(noticeIn(client, '$spawn-root')).toBe(false)
  })

  it('still wakes the caller when the spawning thread was cleared', async () => {
    const { agents, client, taskRoot } = await runTaskToCompletion({ resetSpawning: true })
    expect(noticeIn(client, taskRoot)).toBe(true)
    expect(agents.prompt).toHaveBeenCalledWith(
      'supervisor',
      expect.objectContaining({ threadId: taskRoot }),
    )
  })

  it('does not wake the caller when the task thread was cleared', async () => {
    // A clear of the task thread while the assignee is still working must not
    // re-open it with a completion wake. Hold the worker's turn open, clear,
    // then let it finish.
    const t = makeTransport(undefined, taskRouteBindings)
    let releaseWorker!: () => void
    const workerTurn = new Promise<void>((r) => (releaseWorker = r))
    t.agents.prompt.mockImplementation(async (name: string, p: { threadId: string }) => {
      if (name === 'worker') {
        await workerTurn
        t.agents.onEvent('worker', {
          type: 'agent_message_chunk',
          sessionId: 'sess-' + p.threadId,
          content: { type: 'text', text: 'audit is clean' },
        })
      }
      return { stopReason: 'end_turn' as const }
    })
    const started = await t.transport.taskActions.startTasks(
      {
        agentName: 'supervisor',
        channelId: room,
        threadRoot: '$spawn-root',
        sessionKey: '$spawn-root',
      },
      { tasks: [{ agent: 'worker', prompt: 'audit' }] },
    )
    const taskRoot = (started.results[0] as { thread_id: string }).thread_id
    await deliverAssignment(t, taskRoot)
    await settleTurn()
    await resetThread(t, taskRoot, '$reset-task')
    releaseWorker()
    await settleTurn()

    // The result still lands in the task thread; only the wake is suppressed.
    expect(noticeIn(t.client, taskRoot)).toBe(true)
    expect(t.agents.prompt).not.toHaveBeenCalledWith(
      'supervisor',
      expect.objectContaining({ threadId: taskRoot }),
    )
  })

  it('a closed task thread is no longer capped or an assignee', async () => {
    const { transport, taskRoot } = await runTaskToCompletion()

    // The completion wake leaves the caller in the task's own thread. Once the
    // task is closed that thread is ordinary conversation again, so it must not
    // keep suppressing `zooid_start_task_threads` (the reported regression).
    const role = await transport.taskActions.describeRole({
      agentName: 'worker',
      channelId: room,
      threadRoot: taskRoot,
      sessionKey: taskRoot,
    })
    expect(role).toEqual({
      is_task_assignee: false,
      can_start_task_threads: true,
      can_handoff: true,
    })

    // Nor does it still enforce the one-level task depth: a new task started
    // from the closed thread is admitted, not refused with `depth_limit`.
    const again = await transport.taskActions.startTasks(
      { agentName: 'worker', channelId: room, threadRoot: taskRoot, sessionKey: taskRoot },
      { tasks: [{ agent: 'supervisor', prompt: 'follow-up' }] },
    )
    expect((again.results[0] as { status: string }).status).toBe('started')
  })
})

describe('agents on other workstations ([[ZOD039]] directional continuation)', () => {
  // Two daemons share a thread: architect is ours, @cloud.product lives on
  // another workstation. Each daemon used to read the other's agent as a
  // human, so every product post woke architect and vice versa — forever.
  async function threadWithArchitect(t: ReturnType<typeof makeTransport>) {
    t.agents.prompt.mockImplementation(async (_n: string, p: { threadId: string }) => {
      t.agents.onEvent('architect', {
        type: 'agent_message_chunk',
        sessionId: 'sess-' + p.threadId,
        content: { type: 'text', text: 'hi' },
      })
      return { stopReason: 'end_turn' as const }
    })
    await postTxn(t.transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$root',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    t.agents.ensureSession.mockClear()
  }
  function remoteReply(eventId: string, msgtype: string) {
    return {
      type: 'm.room.message',
      event_id: eventId,
      room_id: '!r:example.com',
      sender: '@cloud.product:example.com',
      content: {
        msgtype,
        body: 'status update',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    }
  }

  it('a remote agent’s notice does not wake the last local poster', async () => {
    const t = makeTransport()
    await threadWithArchitect(t)
    await postTxn(t.transport.app, { events: [remoteReply('$p1', 'm.notice')] })
    await settleTurn()
    expect(t.agents.ensureSession).not.toHaveBeenCalled()
  })

  function humanReply(eventId: string, mentions?: string[]) {
    return {
      type: 'm.room.message',
      event_id: eventId,
      room_id: '!r:example.com',
      sender: '@alice:example.com',
      content: {
        msgtype: 'm.text',
        body: 'hey',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        ...(mentions ? { 'm.mentions': { user_ids: mentions } } : {}),
      },
    }
  }

  it('a human @mention of a remote agent does not also wake the last local poster', async () => {
    const t = makeTransport()
    Object.assign(t.client, {
      setDisplayName: vi.fn(async () => {}),
      invite: vi.fn(async () => {}),
      sendStateEvent: vi.fn(async () => ({ event_id: '$s' })),
      fetchRoomState: vi.fn(async () => [
        {
          type: 'dev.zooid.workforce',
          state_key: 'cloud',
          content: { version: 1, agents: [{ user_id: '@cloud.product:example.com' }] },
        },
      ]),
    })
    await t.transport.bootstrap({ spaceRoomId: '!space:example.com', asUserId: '@zooid:example.com' })
    await threadWithArchitect(t)
    // architect posted last; the human addresses product, which lives on
    // another workstation and is known only from the space roster.
    await postTxn(t.transport.app, {
      events: [humanReply('$h1', ['@cloud.product:example.com'])],
    })
    await settleTurn()
    expect(t.agents.ensureSession).not.toHaveBeenCalled()
  })

  it('a human bare reply after a remote agent posted goes to it, not our last poster', async () => {
    const t = makeTransport()
    await threadWithArchitect(t)
    await postTxn(t.transport.app, { events: [remoteReply('$p3', 'm.notice')] })
    await postTxn(t.transport.app, { events: [humanReply('$h2')] })
    await settleTurn()
    expect(t.agents.ensureSession).not.toHaveBeenCalled()
  })

  it('after a restart, a rebuilt thread whose last poster is remote wakes no local agent', async () => {
    const t = makeTransport()
    Object.assign(t.client, {
      fetchEvent: vi.fn(async () => ({
        event_id: '$root',
        sender: '@alice:example.com',
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'hi', 'm.mentions': { user_ids: ['@architect:example.com'] } },
      })),
      fetchThreadRelations: vi.fn(async () => ({
        chunk: [
          { event_id: '$a1', type: 'm.room.message', sender: '@architect:example.com', content: { msgtype: 'm.notice', body: 'hi' } },
          { event_id: '$p4', type: 'm.room.message', sender: '@cloud.product:example.com', content: { msgtype: 'm.notice', body: 'update' } },
        ],
      })),
    })
    await postTxn(t.transport.app, { events: [humanReply('$h3')] })
    await settleTurn()
    expect(t.agents.ensureSession).not.toHaveBeenCalled()
  })

  it('learns remote agents from the space roster, keyed per workstation', async () => {
    const t = makeTransport()
    const client = t.client as ReturnType<typeof fakeClient> & Record<string, unknown>
    Object.assign(client, {
      setDisplayName: vi.fn(async () => {}),
      invite: vi.fn(async () => {}),
      sendStateEvent: vi.fn(async () => ({ event_id: '$s' })),
      fetchRoomState: vi.fn(async () => [
        {
          type: 'dev.zooid.workforce',
          state_key: 'cloud',
          content: { version: 1, agents: [{ user_id: '@cloud.product:example.com' }] },
        },
      ]),
    })
    await t.transport.bootstrap({ spaceRoomId: '!space:example.com', asUserId: '@zooid:example.com' })
    await threadWithArchitect(t)
    // Even as m.text, a rostered agent is not a human follow-up.
    await postTxn(t.transport.app, { events: [remoteReply('$p2', 'm.text')] })
    await settleTurn()
    expect(t.agents.ensureSession).not.toHaveBeenCalled()
  })
})

describe('interleaved mirror lines (all tools since last prose on one line)', () => {
  async function startTurnAndGetSession(root: string) {
    const { transport, agents, client, finishPrompt, approvals } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: root,
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    return { transport, agents, client, finishPrompt, approvals, sessionId: `sess-${root}` }
  }

  type SendArg = { content: Record<string, unknown> & { body?: string } }
  type Agents = ReturnType<typeof makeTransport>['agents']
  const contentOf = (arg: unknown) => (arg as SendArg).content
  const noticeBody = (arg: unknown) => String(contentOf(arg).body ?? '')
  const onEvent = (agents: Agents, name: string, event: unknown) =>
    (agents.onEvent as (n: string, e: unknown) => unknown)(name, event)
  const isEdit = (arg: unknown) =>
    (contentOf(arg)['m.relates_to'] as { rel_type?: string } | undefined)?.rel_type ===
    'm.replace'

  /** The line notices this turn posted (create only, not edits). */
  const creates = (client: ReturnType<typeof makeTransport>['client']) =>
    client.sendMessage.mock.calls.filter(
      ([a]) => contentOf(a)['dev.zooid.mirror'] === true && !isEdit(a),
    )
  const edits = (client: ReturnType<typeof makeTransport>['client']) =>
    client.sendMessage.mock.calls.filter(([a]) => isEdit(a))
  const lines = (client: ReturnType<typeof makeTransport>['client']) =>
    creates(client).map(([a]) => noticeBody(a))
  /** The content a client applies for the most recent edit of `eventId`. */
  const appliedEditBody = (
    client: ReturnType<typeof makeTransport>['client'],
    eventId: string,
  ): string | undefined => {
    const matching = edits(client).filter(
      ([a]) => (contentOf(a)['m.relates_to'] as { event_id?: string }).event_id === eventId,
    )
    const last = matching.at(-1)
    if (!last) return undefined
    return String((contentOf(last[0])['m.new_content'] as { body?: string }).body ?? '')
  }

  const emitTool = (agents: Agents, sessionId: string, over: Record<string, unknown>) =>
    onEvent(agents, 'architect', { type: 'tool_call', sessionId, ...over })
  const emitText = (agents: Agents, sessionId: string, text: string, messageId: string) =>
    onEvent(agents, 'architect', {
      type: 'agent_message_chunk',
      sessionId,
      messageId,
      content: { type: 'text', text },
    })
  const updateTool = (agents: Agents, sessionId: string, over: Record<string, unknown>) =>
    onEvent(agents, 'architect', { type: 'tool_call_update', sessionId, ...over })

  const createdId = async (
    client: ReturnType<typeof makeTransport>['client'],
    body: string,
  ): Promise<string> => {
    const idx = client.sendMessage.mock.calls.findIndex(
      ([a]) => contentOf(a)['dev.zooid.mirror'] === true && !isEdit(a) && noticeBody(a) === body,
    )
    return ((await client.sendMessage.mock.results[idx]!.value) as { event_id: string }).event_id
  }

  it('groups consecutive tool calls into one <details> block (one create, edited in place)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g1')
    await emitTool(agents, sessionId, { toolCallId: 'tc-1', title: 'bash', status: 'in_progress' })
    const id = await createdId(client, '🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local')
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-2',
      title: 'edit src/x.ts',
      status: 'pending',
    })
    await settleTurn()
    // One block, not two.
    expect(lines(client)).toEqual(['🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local'])
    const replaces = edits(client)
    expect(replaces).toHaveLength(1)
    expect(contentOf(replaces[0]![0])['m.relates_to']).toEqual({
      rel_type: 'm.replace',
      event_id: id,
    })
    expect(appliedEditBody(client, id)).toBe(
      '🔧 architect: 2 tools — ✏️ edit src/x.ts\n⏳ >_ bash @local\n\n────────────────\n• ✏️ edit src/x.ts',
    )
    expect(contentOf(replaces[0]![0])['m.new_content']).toMatchObject({
      body:
        '🔧 architect: 2 tools — ✏️ edit src/x.ts\n⏳ >_ bash @local\n\n────────────────\n• ✏️ edit src/x.ts',
      'dev.zooid.mirror': true,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$g1' },
    })
    // The HTML body is one collapsed <details> block with the summary first.
    expect(contentOf(replaces[0]![0])['m.new_content']).toMatchObject({
      format: 'org.matrix.custom.html',
      formatted_body:
        '<details><summary>🔧 architect: 2 tools — ✏️ edit src/x.ts</summary>' +
        '⏳ &gt;_ bash @local<br>• ✏️ edit src/x.ts</details>',
    })
    finishPrompt()
    await settleTurn()
  })

  it('edits the block in place as a tool updates — never a new block', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g2')
    await emitTool(agents, sessionId, { toolCallId: 'tc-1', title: 'bash', status: 'pending' })
    const id = await createdId(client, '🔧 architect: 1 tool — >_ bash @local\n• >_ bash @local')
    await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'in_progress' })
    await updateTool(agents, sessionId, {
      toolCallId: 'tc-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok, 12 passed' } }],
    })
    await settleTurn()
    expect(lines(client)).toEqual(['🔧 architect: 1 tool — >_ bash @local\n• >_ bash @local'])
    expect(edits(client)).toHaveLength(2)
    expect(appliedEditBody(client, id)).toBe(
      '🔧 architect: 1 tool — >_ bash @local\n✓ >_ bash @local\nok, 12 passed',
    )
    finishPrompt()
    await settleTurn()
  })

  it('keeps the initial tool-name title after an update carrying a runtime display string', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g-title')
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-1',
      title: 'bash',
      status: 'in_progress',
    })
    const id = await createdId(client, '🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local')
    // opencode's completed frame replaces the title with the command it ran; the
    // mirror must keep the initial tool name so toolIcon stays >_, not 🛠.
    await updateTool(agents, sessionId, {
      toolCallId: 'tc-1',
      status: 'completed',
      title: 'cd /tmp/whatever && pnpm test',
      content: [{ type: 'content', content: { type: 'text', text: 'ok, 12 passed' } }],
    })
    await settleTurn()
    expect(appliedEditBody(client, id)).toBe(
      '🔧 architect: 1 tool — >_ bash @local\n✓ >_ bash @local\nok, 12 passed',
    )
    finishPrompt()
    await settleTurn()
  })

  it('starts a new block after each prose message (all tools since last prose)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g3')
    await emitText(agents, sessionId, 'first I read the file.', 'm1')
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-1',
      title: 'Read file',
      status: 'in_progress',
    })
    await emitText(agents, sessionId, 'now I verify it.', 'm2')
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-2',
      title: 'Verify',
      status: 'in_progress',
    })
    await emitText(agents, sessionId, 'done.', 'm3')
    finishPrompt()
    await settleTurn()
    // Wire order across every non-edit sendMessage: prose and one block per gap.
    const ordered = client.sendMessage.mock.calls
      .filter(([a]) => !isEdit(a))
      .map(([a]) => noticeBody(a))
      .filter((b) => !b.startsWith('✅') && !b.startsWith('⚠️'))
    expect(ordered).toEqual([
      'first I read the file.',
      '🔧 architect: 1 tool — 📖 Read file\n⏳ 📖 Read file',
      'now I verify it.',
      '🔧 architect: 1 tool — 🛠 Verify\n⏳ 🛠 Verify',
      'done.',
    ])
    // Two prose gaps → two blocks (+ the turn-end summary).
    expect(lines(client)).toEqual([
      '🔧 architect: 1 tool — 📖 Read file\n⏳ 📖 Read file',
      '🔧 architect: 1 tool — 🛠 Verify\n⏳ 🛠 Verify',
      '✅ architect: done · 2 tools · 0 files',
    ])
  })

  it('includes a plan in the same block as the tools in its gap', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g4')
    await emitTool(agents, sessionId, { toolCallId: 'tc-1', title: 'Read file', status: 'in_progress' })
    await onEvent(agents, 'architect', {
      type: 'plan',
      sessionId,
      entries: [{ content: 'a' }, { content: 'b' }],
    })
    await settleTurn()
    expect(lines(client)).toEqual([
      '🔧 architect: 1 tool — 📖 Read file\n⏳ 📖 Read file',
    ])
    const id = await createdId(
      client,
      '🔧 architect: 1 tool — 📖 Read file\n⏳ 📖 Read file',
    )
    expect(appliedEditBody(client, id)).toBe(
      '🔧 architect: 1 tool — 📖 Read file\n⏳ 📖 Read file\n🗒 plan (2 steps)',
    )
    finishPrompt()
    await settleTurn()
  })

  it('does not mirror available_commands', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g5')
    await onEvent(agents, 'architect', {
      type: 'available_commands',
      sessionId,
      commands: [{ name: 'compact' }],
    })
    await settleTurn()
    expect(lines(client)).toEqual([])
    expect(
      client.sendCustomEvent.mock.calls.some(
        ([a]) => (a as { eventType: string }).eventType === 'dev.zooid.available_commands_update',
      ),
    ).toBe(true)
    finishPrompt()
    await settleTurn()
  })

  it('posts a final summary line counting distinct tools and files', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g6')
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-1',
      title: 'Read file',
      locations: [{ path: '/a' }, { path: '/b' }],
    })
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-2',
      title: 'Edit file',
      locations: [{ path: '/a' }],
    })
    const id = await createdId(client, '🔧 architect: 1 tool — 📖 /a\n• 📖 /a')
    finishPrompt()
    await settleTurn()
    expect(appliedEditBody(client, id)).toBe(
      '🔧 architect: 2 tools — ✏️ /a\n• 📖 /a\n\n────────────────\n• ✏️ /a',
    )
    expect(lines(client)).toEqual([
      '🔧 architect: 1 tool — 📖 /a\n• 📖 /a',
      '✅ architect: done · 2 tools · 2 files',
    ])
  })

  it('does not create any line for a prose-only turn that advertised commands', async () => {
    const { transport, agents, client, finishPrompt } = makeTransport()
    agents.ensureSession.mockImplementation(async (_name: string, threadId: string) => {
      const sessionId = `sess-${threadId}`
      await (agents.onEvent as (n: string, e: unknown) => unknown)('architect', {
        type: 'available_commands',
        sessionId,
        commands: [{ name: 'compact', description: 'Compact the context' }],
      })
      return sessionId
    })
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$g7',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    await onEvent(agents, 'architect', {
      type: 'agent_message_chunk',
      sessionId: 'sess-$g7',
      content: { type: 'text', text: 'just prose' },
    })
    finishPrompt()
    await settleTurn()
    expect(lines(client)).toEqual([])
  })

  it('marks a failed turn in the summary line', async () => {
    const { transport, agents, client } = makeTransport()
    let rejectPrompt: ((err: unknown) => void) | undefined
    agents.prompt.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (rejectPrompt = reject)),
    )
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$g8',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    await emitTool(agents, 'sess-$g8', { toolCallId: 'tc-1', title: 'Run tests' })
    await settleTurn()
    rejectPrompt!(new Error('boom'))
    await settleTurn()
    expect(lines(client)).toContain('⚠️ architect: failed · 1 tool · 0 files')
  })

  it('skips an edit whose body is unchanged (idempotent)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g9')
    const evt = { toolCallId: 'tc-1', title: 'Run tests' }
    await emitTool(agents, sessionId, evt)
    await emitTool(agents, sessionId, evt)
    await settleTurn()
    expect(lines(client)).toEqual(['🔧 architect: 1 tool — >_ Run tests @local\n• >_ Run tests @local'])
    expect(edits(client)).toHaveLength(0)
    finishPrompt()
    await settleTurn()
  })

  it('recreates the block when the edit target is gone', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g10')
    await emitTool(agents, sessionId, { toolCallId: 'tc-1', title: 'Run tests' })
    await settleTurn()
    client.sendMessage.mockRejectedValueOnce(
      Object.assign(new Error('M_NOT_FOUND: unknown event'), { status: 404 }),
    )
    await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'completed' })
    await settleTurn()
    expect(lines(client)).toEqual([
      '🔧 architect: 1 tool — >_ Run tests @local\n• >_ Run tests @local',
      '🔧 architect: 1 tool — >_ Run tests @local\n✓ >_ Run tests @local',
    ])
    finishPrompt()
    await settleTurn()
  })

  it('does not recreate on an unrelated "not found" error (403 Room not found)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g11')
    await emitTool(agents, sessionId, { toolCallId: 'tc-1', title: 'Run tests' })
    await settleTurn()
    client.sendMessage.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'sendEvent(m.room.message) failed: 403 {"errcode":"M_FORBIDDEN","error":"Room not found"}',
        ),
        { status: 403 },
      ),
    )
    await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'completed' })
    await settleTurn()
    expect(lines(client)).toEqual(['🔧 architect: 1 tool — >_ Run tests @local\n• >_ Run tests @local'])
    finishPrompt()
    await settleTurn()
  })

  it('carries params and output, refreshed in place on the same entry', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g13')
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-1',
      title: 'bash',
      status: 'pending',
      rawInput: { command: 'pnpm test' },
    })
    const id = await createdId(
      client,
      '🔧 architect: 1 tool — >_ @local pnpm test\n• >_ @local pnpm test',
    )
    await updateTool(agents, sessionId, {
      toolCallId: 'tc-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok, 12 passed' } }],
    })
    await settleTurn()
    // Same block, same entry: the update refreshed status and output in place.
    // The command is already on the tagline, so it is dropped from the params.
    expect(lines(client)).toEqual([
      '🔧 architect: 1 tool — >_ @local pnpm test\n• >_ @local pnpm test',
    ])
    expect(edits(client)).toHaveLength(1)
    expect(appliedEditBody(client, id)).toBe(
      '🔧 architect: 1 tool — >_ @local pnpm test\n✓ >_ @local pnpm test\nok, 12 passed',
    )
    const newContent = contentOf(edits(client)[0]![0])['m.new_content'] as Record<string, unknown>
    expect(newContent['dev.zooid.mirror']).toBe(true)
    expect(newContent['m.relates_to']).toEqual({ rel_type: 'm.thread', event_id: '$g13' })
    // The HTML edit carries the collapsible group with the tool's own nested
    // <details>; the tool line is the inner <summary> and the output is a
    // <pre><code> block (the command is on the tagline, so no params block).
    expect(newContent).toMatchObject({
      format: 'org.matrix.custom.html',
      formatted_body:
        '<details><summary>🔧 architect: 1 tool — &gt;_ @local pnpm test</summary>' +
        '<details><summary>✓ &gt;_ @local pnpm test</summary>' +
        '<pre><code>ok, 12 passed</code></pre></details>' +
        '</details>',
    })
    finishPrompt()
    await settleTurn()
  })


  it("renders an edit as a unified diff, refreshed in place on the same entry", async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession("$g40")
    await emitTool(agents, sessionId, {
      toolCallId: "tc-1",
      title: "edit src/x.ts",
      status: "in_progress",
      rawInput: { filePath: "src/x.ts", oldString: "a\nb\n", newString: "a\nc\n" },
    })
    await settleTurn()
    // One line: the diff, and nothing else — the path is on the tagline and the
    // old/new text appears only in the diff, so the params block is empty.
    expect(lines(client)).toEqual([
      [
        "🔧 architect: 1 tool — ✏️ src/x.ts",
        "⏳ ✏️ src/x.ts",
        "--- a/src/x.ts",
        "+++ b/src/x.ts",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "+c",
      ].join("\n"),
    ])
    // The HTML body is the same diff in a language-diff code block.
    const created = contentOf(creates(client)[0]![0])
    expect(created["formatted_body"]).toContain(
      '<pre><code class="language-diff">--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,2 @@\n a\n-b\n+c</code></pre>',
    )
    const id = ((await client.sendMessage.mock.results[
      client.sendMessage.mock.calls.findIndex(([a]) => contentOf(a)["dev.zooid.mirror"] === true && !isEdit(a))
    ]!.value) as { event_id: string }).event_id
    await updateTool(agents, sessionId, { toolCallId: "tc-1", status: "completed" })
    await settleTurn()
    // Still one line, one entry — the status glyph changed, the diff did not.
    expect(lines(client)).toHaveLength(1)
    expect(appliedEditBody(client, id)).toContain("-b\n+c")
    expect(edits(client)).toHaveLength(1)
    finishPrompt()
    await settleTurn()
  })

  it("prefers a diff content block from the tool_call_update over the raw input", async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession("$g41")
    await emitTool(agents, sessionId, {
      toolCallId: "tc-1",
      title: "edit src/y.ts",
      status: "in_progress",
      rawInput: { filePath: "src/y.ts", oldString: "raw", newString: "raw" },
    })
    await updateTool(agents, sessionId, {
      toolCallId: "tc-1",
      status: "completed",
      content: [{ type: "diff", path: "src/y.ts", oldText: "one\n", newText: "two\n" }],
    })
    await settleTurn()
    const body = appliedEditBody(
      client,
      ((await client.sendMessage.mock.results[
        client.sendMessage.mock.calls.findIndex(([a]) => contentOf(a)["dev.zooid.mirror"] === true && !isEdit(a))
      ]!.value) as { event_id: string }).event_id,
    )
    expect(body).toContain("--- a/src/y.ts")
    expect(body).toContain("-one")
    expect(body).toContain("+two")
    // The old/new keys are filtered out of the params line, and the path is
    // already on the tagline, so neither is repeated.
    expect(body).not.toContain("oldString=")
    expect(body).not.toContain("filePath=src/y.ts")
    finishPrompt()
    await settleTurn()
  })

  it("leaves a non-editing tool without a diff block", async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession("$g42")
    await emitTool(agents, sessionId, {
      toolCallId: "tc-1",
      title: "bash",
      status: "completed",
      rawInput: { command: "git status" },
    })
    await settleTurn()
    expect(lines(client)[0]).not.toContain("language-diff")
    // The command is on the tagline, not repeated in the params block.
    expect(lines(client)[0]).toContain(">_ @local git status")
    expect(lines(client)[0]).not.toContain("command=git status")
    finishPrompt()
    await settleTurn()
  })

  it('names the file and the machine in the tagline (read/write, ssh, local bash)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g15')
    // A read tool names its file in rawInput — the path replaces the tool word.
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-1',
      title: 'read',
      status: 'completed',
      rawInput: { filePath: '/workspace/AGENTS.md' },
    })
    const id = await createdId(
      client,
      '🔧 architect: 1 tool — 📖 /workspace/AGENTS.md\n✓ 📖 /workspace/AGENTS.md',
    )
    // An ssh-mcp call carries its profile; a local bash call carries none and
    // is labelled `local` — the ACP event never invents a hostname.
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-2',
      title: 'ssh_run-command',
      status: 'completed',
      rawInput: { profile: 'coolify', command: 'uptime' },
    })
    await emitTool(agents, sessionId, { toolCallId: 'tc-3', title: 'bash', status: 'completed' })
    await settleTurn()
    // The path/command/profile are all on their taglines, so no params lines.
    expect(appliedEditBody(client, id)).toBe(
      [
        '🔧 architect: 3 tools — >_ bash @local',
        '✓ 📖 /workspace/AGENTS.md',
        '',
        '────────────────',
        '✓ >_ @coolify uptime',
        '',
        '────────────────',
        '✓ >_ bash @local',
      ].join('\n'),
    )
    const newContent = contentOf(edits(client).at(-1)![0])['m.new_content'] as Record<string, unknown>
    expect(String(newContent.formatted_body)).toContain(
      '<summary>🔧 architect: 3 tools — &gt;_ bash @local</summary>',
    )
    // Nothing left to collapse: the path/profile/command are on the taglines,
    // so the tool lines render bare rather than as dead <details> triangles.
    expect(String(newContent.formatted_body)).toContain('✓ &gt;_ @coolify uptime')
    expect(String(newContent.formatted_body)).not.toContain('profile=coolify')
    finishPrompt()
    await settleTurn()
  })

  it('drops a non-shell machine key even when params are built before entry.machine', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g16')
    // A lone tool_call (no later update): the params are derived while
    // entry.machine is still unset, but the tagline will show @nas, so host=
    // must not be repeated.
    await emitTool(agents, sessionId, {
      toolCallId: 'tc-1',
      title: 'truenas_list_datasets',
      status: 'completed',
      rawInput: { host: 'nas' },
    })
    await settleTurn()
    expect(lines(client)[0]).toBe(
      '🔧 architect: 1 tool — 💾 list_datasets @nas\n✓ 💾 list_datasets @nas',
    )
    expect(lines(client)[0]).not.toContain('host=nas')
    finishPrompt()
    await settleTurn()
  })

  it('ignores an orphan tool_call_update (no raw-id line)', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g14')
    // An update for an id we never saw as a `tool_call` must not materialise a
    // `• tc-1` line: `ToolCallUpdateEvent` carries no title to name it.
    await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'completed' })
    await settleTurn()
    expect(lines(client)).toEqual([])
    finishPrompt()
    await settleTurn()
  })

  it('mirrors a dev.zooid.error, reusing its body', async () => {
    const { transport, agents, client, finishPrompt } = makeTransport()
    agents.prompt.mockRejectedValueOnce(new Error('boom'))
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$g12',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    expect(
      client.sendCustomEvent.mock.calls.some(
        ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.error',
      ),
    ).toBe(true)
    const notice = client.sendMessage.mock.calls.find(([arg]) => noticeBody(arg).startsWith('⚠'))
    expect(notice).toBeDefined()
    expect(notice![0]).toMatchObject({ threadRoot: '$g12', content: { msgtype: 'm.notice' } })
    finishPrompt()
    await settleTurn()
  })

  it('does not mirror the dev.zooid.turn.end boundary marker', async () => {
    const { agents, client, finishPrompt, sessionId } = await startTurnAndGetSession('$g13')
    await onEvent(agents, 'architect', {
      type: 'agent_message_chunk',
      sessionId,
      content: { type: 'text', text: 'done' },
    })
    finishPrompt()
    await settleTurn()
    expect(
      client.sendCustomEvent.mock.calls.some(
        ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.turn.end',
      ),
    ).toBe(true)
    expect(lines(client)).toEqual([])
  })

  describe('in-place edit throttle', () => {
    const INTERVAL = 5_000
    // Same turn bootstrap as `startTurnAndGetSession`, but waiting on fake
    // timers: the paired tests below drive the throttle clock with
    // advanceTimersByTime, so real-timer settleTurn would never resolve.
    async function startThrottled(root: string) {
      const h = makeTransport({ mirrorEditIntervalMs: INTERVAL })
      await postTxn(h.transport.app, {
        events: [
          {
            type: 'm.room.message',
            event_id: root,
            origin_server_ts: Date.now(),
            room_id: '!r:example.com',
            sender: '@user:example.com',
            content: {
              msgtype: 'm.text',
              body: 'hi',
              'm.mentions': { user_ids: ['@architect:example.com'] },
            },
          },
        ],
      })
      await vi.advanceTimersByTimeAsync(0)
      return { ...h, sessionId: `sess-${root}` }
    }

    it('coalesces a burst to at most one edit per 5s window, latest frame wins', async () => {
      vi.useFakeTimers()
      try {
        const { agents, client, finishPrompt, sessionId } = await startThrottled('$th1')
        await emitTool(agents, sessionId, {
          toolCallId: 'tc-1',
          title: 'bash',
          status: 'in_progress',
        })
        const id = await createdId(
          client,
          '🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local',
        )
        // The first post-create edit is the leading edge and goes out at once.
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'pending' })
        expect(edits(client)).toHaveLength(1)
        // Three more updates inside the window: coalesced, not sent.
        for (const status of ['in_progress', 'completed', 'failed']) {
          await updateTool(agents, sessionId, { toolCallId: 'tc-1', status })
        }
        expect(edits(client)).toHaveLength(1)
        // Crossing the boundary flushes exactly ONE edit with the latest frame.
        await vi.advanceTimersByTimeAsync(INTERVAL)
        expect(edits(client)).toHaveLength(2)
        expect(appliedEditBody(client, id)).toContain('✗ >_ bash @local')
        // Single-entry invariant + thread relation survive the throttle: every
        // edit retargets the one created event, threaded on the turn root.
        const targets = edits(client).map(([a]) =>
          (contentOf(a)['m.relates_to'] as { event_id?: string }).event_id,
        )
        expect(new Set(targets)).toEqual(new Set([id]))
        expect(contentOf(edits(client).at(-1)![0])['m.new_content']).toMatchObject({
          'm.relates_to': { rel_type: 'm.thread', event_id: '$th1' },
        })
        finishPrompt()
        await vi.advanceTimersByTimeAsync(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it('flushes the pending throttled frame immediately on turn end', async () => {
      vi.useFakeTimers()
      try {
        const { agents, client, finishPrompt, sessionId } = await startThrottled('$th2')
        await emitTool(agents, sessionId, {
          toolCallId: 'tc-1',
          title: 'bash',
          status: 'in_progress',
        })
        const id = await createdId(
          client,
          '🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local',
        )
        // Leading-edge pending edit establishes the window...
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'pending' })
        expect(edits(client)).toHaveLength(1)
        // ...then a terminal completed frame arrives inside the window and is
        // coalesced rather than sent.
        await updateTool(agents, sessionId, {
          toolCallId: 'tc-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'ok, 12 passed' } }],
        })
        await vi.advanceTimersByTimeAsync(1_000)
        expect(edits(client)).toHaveLength(1)
        // The turn ends mid-window: the pending frame must flush now, and the
        // terminal summary must still land.
        finishPrompt()
        await vi.advanceTimersByTimeAsync(0)
        expect(edits(client)).toHaveLength(2)
        expect(appliedEditBody(client, id)).toContain('✓ >_ bash @local')
        expect(appliedEditBody(client, id)).toContain('ok, 12 passed')
        expect(lines(client)).toContain('✅ architect: done · 1 tool · 0 files')
      } finally {
        vi.useRealTimers()
      }
    })

    it("flushes the closed group's coalesced frame at the prose boundary, before the prose send", async () => {
      vi.useFakeTimers()
      try {
        const { agents, client, finishPrompt, sessionId } = await startThrottled('$th5')
        await emitTool(agents, sessionId, {
          toolCallId: 'tc-1',
          title: 'bash',
          status: 'in_progress',
        })
        const id = await createdId(
          client,
          '🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local',
        )
        // Leading edge establishes the window...
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'pending' })
        expect(edits(client)).toHaveLength(1)
        // ...then a terminal completed frame coalesces inside it.
        await updateTool(agents, sessionId, {
          toolCallId: 'tc-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'ok, 12 passed' } }],
        })
        expect(edits(client)).toHaveLength(1)
        // Prose closes the group when the next message boundary arrives: its
        // coalesced frame must flush at that boundary, not wait out the 5s
        // window, and must land on the wire before the prose it belongs to.
        await emitText(agents, sessionId, 'now verify.', 'm2')
        await emitText(agents, sessionId, '', 'm3')
        await vi.advanceTimersByTimeAsync(0)
        expect(edits(client)).toHaveLength(2)
        expect(appliedEditBody(client, id)).toContain('✓ >_ bash @local')
        expect(appliedEditBody(client, id)).toContain('ok, 12 passed')
        const calls = client.sendMessage.mock.calls
        const flushedIdx = calls.findIndex(([a]) => {
          const body = String(
            (contentOf(a)['m.new_content'] as { body?: string } | undefined)?.body ?? '',
          )
          return isEdit(a) && body.includes('✓ >_ bash @local')
        })
        const proseIdx = calls.findIndex(([a]) => contentOf(a).body === 'now verify.')
        expect(flushedIdx).toBeGreaterThanOrEqual(0)
        expect(proseIdx).toBeGreaterThanOrEqual(0)
        expect(flushedIdx).toBeLessThan(proseIdx)
        // The frame was released at the boundary, so turn end must not re-send it.
        finishPrompt()
        await vi.advanceTimersByTimeAsync(0)
        expect(edits(client)).toHaveLength(2)
        expect(appliedEditBody(client, id)).toContain('✓ >_ bash @local')
        expect(lines(client)).toContain('✅ architect: done · 1 tool · 0 files')
      } finally {
        vi.useRealTimers()
      }
    })

    it('keeps the latest frame when a coalesced edit reverts to the applied body', async () => {
      vi.useFakeTimers()
      try {
        const { agents, client, finishPrompt, sessionId } = await startThrottled('$th3')
        await emitTool(agents, sessionId, {
          toolCallId: 'tc-1',
          title: 'bash',
          status: 'in_progress',
        })
        const id = await createdId(
          client,
          '🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local',
        )
        // Leading edge: the applied body becomes the pending frame.
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'pending' })
        expect(edits(client)).toHaveLength(1)
        // `completed` queues inside the window...
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'completed' })
        // ...then the next frame reverts to the applied body (last-frame-wins).
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'pending' })
        // The window closes: the stale `completed` frame must NOT flush — there
        // is no net change to apply, so no extra edit is sent.
        await vi.advanceTimersByTimeAsync(INTERVAL)
        expect(edits(client)).toHaveLength(1)
        expect(appliedEditBody(client, id)).toContain('• >_ bash @local')
        expect(appliedEditBody(client, id)).not.toContain('✓')
        finishPrompt()
        await vi.advanceTimersByTimeAsync(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it('re-arms the tail when the oldest coalesced edit collapses to a no-op', async () => {
      vi.useFakeTimers()
      try {
        const { agents, client, finishPrompt, sessionId } = await startThrottled('$th4')
        await emitTool(agents, sessionId, {
          toolCallId: 'tc-1',
          title: 'bash',
          status: 'in_progress',
        })
        await createdId(client, '🔧 architect: 1 tool — >_ bash @local\n⏳ >_ bash @local')
        // Group 1's leading edge goes out, then prose closes the group with
        // nothing queued.
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'pending' })
        await emitText(agents, sessionId, 'now verify.', 'm2')
        // A late update to the closed group queues inside the window, then
        // reverts to the applied body before the window closes — so the oldest
        // queued edit is a no-op.
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'completed' })
        await updateTool(agents, sessionId, { toolCallId: 'tc-1', status: 'pending' })
        // Group 2 opens and queues its own edit behind the no-op.
        await emitTool(agents, sessionId, {
          toolCallId: 'tc-2',
          title: 'Read file',
          status: 'in_progress',
        })
        const id2 = await createdId(
          client,
          '🔧 architect: 1 tool — 📖 Read file\n⏳ 📖 Read file',
        )
        await updateTool(agents, sessionId, { toolCallId: 'tc-2', status: 'completed' })
        expect(edits(client)).toHaveLength(1)
        // First window flushes the no-op; the timer must re-arm for the
        // still-queued group-2 edit rather than stranding it until turn end.
        await vi.advanceTimersByTimeAsync(INTERVAL)
        expect(edits(client)).toHaveLength(1)
        // Second window flushes group 2.
        await vi.advanceTimersByTimeAsync(INTERVAL)
        expect(edits(client)).toHaveLength(2)
        expect(appliedEditBody(client, id2)).toBe(
          '🔧 architect: 1 tool — 📖 Read file\n✓ 📖 Read file',
        )
        finishPrompt()
        await vi.advanceTimersByTimeAsync(0)
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

describe('interactive approvals from a stock client', () => {
  const approvalOptions = [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
  ]
  // ApprovalCorrelator mints UUIDs; the command parser only treats an
  // id-shaped token as an id.
  const APPROVAL_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'

  async function setupPendingApproval(root: string) {
    const { transport, agents, client, finishPrompt, approvals } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: root,
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    const sessionId = `sess-${root}`
    // Deterministic event ids so the tests can target the correlation map.
    client.sendCustomEvent.mockImplementation(async (arg: { eventType: string }) => ({
      event_id: arg.eventType === 'dev.zooid.approval_request' ? '$approval-custom' : '$other',
    }))
    client.sendMessage.mockImplementation(async (arg: { content: { body: string } }) => ({
      event_id: arg.content.body.startsWith('🔐') ? '$approval-notice' : '$prose',
    }))
    approvals.__seed(APPROVAL_ID, approvalOptions)
    approvals.emit('registered', {
      approvalId: APPROVAL_ID,
      sessionId,
      toolCallId: 'tc-1',
      toolKind: 'execute',
      toolTitle: 'bash',
      toolInput: { command: 'git push --force origin main' },
      options: approvalOptions,
    })
    await new Promise((r) => setImmediate(r))
    return { transport, agents, client, finishPrompt, approvals, sessionId }
  }

  const noticeBody = (arg: unknown) => (arg as { content: { body: string } }).content.body

  it('sends the custom approval event plus a mirrored notice', async () => {
    const { client, finishPrompt } = await setupPendingApproval('$ap0')
    expect(
      client.sendCustomEvent.mock.calls.some(
        ([arg]) => (arg as { eventType: string }).eventType === 'dev.zooid.approval_request',
      ),
    ).toBe(true)
    const notice = client.sendMessage.mock.calls.find(([arg]) => noticeBody(arg).startsWith('🔐'))
    expect(notice).toBeDefined()
    expect(noticeBody(notice![0])).toBe(
      '🔐 architect wants to run: git push --force origin main — react 👍/👎',
    )
    // The reply hint is gone (the `approve <id>` path stays functional but is
    // unadvertised).
    expect(noticeBody(notice![0])).not.toContain('reply')
    expect(noticeBody(notice![0])).not.toContain('approve ')
    finishPrompt()
    await settleTurn()
  })

  it('resolves via a 👍 reaction on the custom approval event', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap1')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.reaction',
          event_id: '$react1',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.annotation', event_id: '$approval-custom' },
            key: '👍',
          },
        },
      ],
    })
    expect(approvals.resolveById).toHaveBeenCalledWith(APPROVAL_ID, {
      decision: 'allow',
      optionId: 'allow-once',
    })
    finishPrompt()
    await settleTurn()
  })

  it('resolves via a 👎 reaction on the mirrored notice', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap2')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.reaction',
          event_id: '$react2',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.annotation', event_id: '$approval-notice' },
            key: '👎',
          },
        },
      ],
    })
    expect(approvals.resolveById).toHaveBeenCalledWith(APPROVAL_ID, {
      decision: 'allow',
      optionId: 'reject-once',
    })
    finishPrompt()
    await settleTurn()
  })

  it('ignores a reaction from one of our own bot users', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap3')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.reaction',
          event_id: '$react3',
          room_id: '!r:example.com',
          sender: '@architect:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.annotation', event_id: '$approval-custom' },
            key: '👍',
          },
        },
      ],
    })
    expect(approvals.resolveById).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('ignores a reaction with a non-canonical key', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap4')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.reaction',
          event_id: '$react4',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.annotation', event_id: '$approval-custom' },
            key: '✅',
          },
        },
      ],
    })
    expect(approvals.resolveById).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('resolves via an "approve <id>" message', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap5')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd5',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: { msgtype: 'm.text', body: `approve ${APPROVAL_ID}` },
        },
      ],
    })
    expect(approvals.resolveById).toHaveBeenCalledWith(APPROVAL_ID, {
      decision: 'allow',
      optionId: 'allow-once',
    })
    finishPrompt()
    await settleTurn()
  })

  it('resolves via a "deny <id>" message, selecting the reject option', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap6')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd6',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: { msgtype: 'm.text', body: `deny ${APPROVAL_ID}` },
        },
      ],
    })
    expect(approvals.resolveById).toHaveBeenCalledWith(APPROVAL_ID, {
      decision: 'allow',
      optionId: 'reject-once',
    })
    finishPrompt()
    await settleTurn()
  })

  it('resolves a bare "approve" replied inside the approval thread', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap7')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd7',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'approve',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$ap7' },
          },
        },
      ],
    })
    expect(approvals.resolveById).toHaveBeenCalledWith(APPROVAL_ID, {
      decision: 'allow',
      optionId: 'allow-once',
    })
    finishPrompt()
    await settleTurn()
  })

  it('answers an unknown id with a notice instead of resolving or routing', async () => {
    const { transport, agents, client, approvals, finishPrompt } = await setupPendingApproval('$ap8')
    const ensureCalls = agents.ensureSession.mock.calls.length
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd8',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: { msgtype: 'm.text', body: 'approve 00000000-0000-4000-8000-000000000000' },
        },
      ],
    })
    expect(approvals.resolveById).not.toHaveBeenCalled()
    expect(
      client.sendMessage.mock.calls.some(([arg]) => noticeBody(arg).includes('No pending approval')),
    ).toBe(true)
    // It must not have started a turn for the agent.
    expect(agents.ensureSession.mock.calls.length).toBe(ensureCalls)
    finishPrompt()
    await settleTurn()
  })

  it('is idempotent — a second approve is refused, not re-resolved', async () => {
    const { transport, client, approvals, finishPrompt } = await setupPendingApproval('$ap9')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd9a',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: { msgtype: 'm.text', body: `approve ${APPROVAL_ID}` },
        },
      ],
    })
    expect(approvals.resolveById).toHaveBeenCalledTimes(1)
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd9b',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: { msgtype: 'm.text', body: `approve ${APPROVAL_ID}` },
        },
      ],
    })
    expect(approvals.resolveById).toHaveBeenCalledTimes(1)
    expect(
      client.sendMessage.mock.calls.some(([arg]) => noticeBody(arg).includes('No pending approval')),
    ).toBe(true)
    finishPrompt()
    await settleTurn()
  })

  it('does not swallow a bare "approve" when nothing is pending — it routes normally', async () => {
    const { transport, agents, client, finishPrompt } = makeTransport()
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$ap10',
          origin_server_ts: Date.now(),
          room_id: '!r:example.com',
          sender: '@user:example.com',
          content: {
            msgtype: 'm.text',
            body: 'hi',
            'm.mentions': { user_ids: ['@architect:example.com'] },
          },
        },
      ],
    })
    await settleTurn()
    finishPrompt()
    await settleTurn()
    const ensureBefore = agents.ensureSession.mock.calls.length
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$follow10',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'approve',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$ap10' },
          },
        },
      ],
    })
    await settleTurn()
    expect(agents.ensureSession.mock.calls.length).toBeGreaterThan(ensureBefore)
    expect(client.sendMessage.mock.calls.some(([arg]) => noticeBody(arg).includes('No pending approval'))).toBe(false)
  })

  it('does not resolve a reaction to an unrelated event', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap11')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.reaction',
          event_id: '$react11',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            'm.relates_to': { rel_type: 'm.annotation', event_id: '$some-other-message' },
            key: '👍',
          },
        },
      ],
    })
    expect(approvals.resolveById).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('refuses an explicit id sent from a different thread', async () => {
    const { transport, client, approvals, finishPrompt } = await setupPendingApproval('$ap12')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd12',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: `approve ${APPROVAL_ID}`,
            'm.relates_to': { rel_type: 'm.thread', event_id: '$different-thread' },
          },
        },
      ],
    })
    expect(approvals.resolveById).not.toHaveBeenCalled()
    expect(
      client.sendMessage.mock.calls.some(([arg]) => noticeBody(arg).includes('not pending in this thread')),
    ).toBe(true)
    finishPrompt()
    await settleTurn()
  })

  it('refuses an explicit id sent from a different room', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap13')
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd13',
          room_id: '!other:example.com',
          sender: '@alice:example.com',
          content: { msgtype: 'm.text', body: `approve ${APPROVAL_ID}` },
        },
      ],
    })
    expect(approvals.resolveById).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })

  it('does not swallow prose that merely starts with the command word', async () => {
    const { transport, agents, approvals, finishPrompt } = await setupPendingApproval('$ap14')
    finishPrompt()
    await settleTurn()
    const ensureBefore = agents.ensureSession.mock.calls.length
    await postTxn(transport.app, {
      events: [
        {
          type: 'm.room.message',
          event_id: '$cmd14',
          room_id: '!r:example.com',
          sender: '@alice:example.com',
          content: {
            msgtype: 'm.text',
            body: 'approve please',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$ap14' },
          },
        },
      ],
    })
    await settleTurn()
    expect(approvals.resolveById).not.toHaveBeenCalled()
    // It reached the agent instead of being consumed as a command.
    expect(agents.ensureSession.mock.calls.length).toBeGreaterThan(ensureBefore)
  })

  it('ignores a legacy dev.zooid.approval_response from a bot user', async () => {
    const { transport, approvals, finishPrompt } = await setupPendingApproval('$ap15')
    await postTxn(transport.app, {
      events: [
        {
          type: 'dev.zooid.approval_response',
          event_id: '$resp15',
          room_id: '!r:example.com',
          sender: '@architect:example.com',
          content: {
            approval_id: APPROVAL_ID,
            session_id: 'sess-$ap15',
            decision: 'allow',
            option_id: 'allow-once',
          },
        },
      ],
    })
    expect(approvals.resolve).not.toHaveBeenCalled()
    finishPrompt()
    await settleTurn()
  })
})
