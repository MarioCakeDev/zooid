import { describe, it, expect, afterEach, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { SpawnRegistry } from './spawn-registry.js'
import { startDaemonSocketServer, callDaemon, MAX_LINE_LENGTH } from './daemon-socket.js'
import type { TaskActions, TransportContextProvider } from '@zooid/core'

function fakeProvider(over: Partial<TransportContextProvider> = {}): TransportContextProvider {
  return {
    getRoomHistory: async () => ({ messages: [], has_more: false }),
    getRecentThreads: async () => ({ threads: [], has_more: false }),
    getThreadHistory: async () => ({ messages: [], has_more: false }),
    getChannelMembers: async () => [],
    getRoomInfo: async () => ({ id: 'r', name: 'r', transport: 'matrix' }),
    getRooms: async () => [],
    sendMessage: async () => ({ event_id: '$sent' }),
    ...over,
  }
}

function fakeTasks(over: Partial<TaskActions> = {}): TaskActions {
  return {
    startTasks: async () => ({ results: [], notify: 'caller', delivery: 'd' }),
    completeTask: async () => ({ status: 'recorded' }),
    describeRole: async () => ({ is_task_assignee: false, can_start_task_threads: true }),
    handoff: async () => ({ status: 'refused', reason: 'stub' }),
    ...over,
  }
}

const defaultProvider = fakeProvider({
  getRoomHistory: async () => ({
    messages: [
      { id: 'e1', sender: 'alice', text: 'hi', timestamp: '2026-05-11T00:00:00Z', is_agent: false },
    ],
    has_more: false,
  }),
  getChannelMembers: async () => [{ id: '@alice:hs', name: 'alice', is_agent: false }],
  getRoomInfo: async () => ({ id: '!r:hs', name: 'general', transport: 'matrix' }),
})

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup) await fn()
  cleanup.length = 0
})

describe('daemon-socket', () => {
  it('routes a getRoomHistory call to the bound provider and returns the payload', async () => {
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'a',
      threadRef: { channelId: 'c', threadId: 't' },
      provider: defaultProvider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    const res = await callDaemon(sockPath, {
      spawnId,
      method: 'getRoomHistory',
      params: { limit: 50 },
    })

    expect(res).toEqual({
      messages: [
        { id: 'e1', sender: 'alice', text: 'hi', timestamp: '2026-05-11T00:00:00Z', is_agent: false },
      ],
      has_more: false,
    })
  })

  it('routes getRecentThreads and getThreadHistory with thread metadata', async () => {
    const provider = fakeProvider({
      getRecentThreads: async () => ({
        threads: [
          {
            id: '$root',
            sender: 'alice',
            text: 'kickoff',
            timestamp: 'T',
            is_agent: false,
            reply_count: 2,
            last_activity_at: 'T2',
          },
        ],
        has_more: false,
      }),
      getThreadHistory: async (_c, threadId) => ({
        messages: [
          { id: threadId, sender: 'alice', text: 'root', timestamp: 'T', is_agent: false, thread_id: threadId },
        ],
        has_more: false,
      }),
    })
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'a',
      threadRef: { channelId: 'c', threadId: 't' },
      provider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    const overview = (await callDaemon(sockPath, {
      spawnId,
      method: 'getRecentThreads',
      params: {},
    })) as { threads: Array<{ id: string; reply_count: number }> }
    expect(overview.threads[0]).toMatchObject({ id: '$root', reply_count: 2 })

    const detail = (await callDaemon(sockPath, {
      spawnId,
      method: 'getThreadHistory',
      params: { threadId: '$root' },
    })) as { messages: Array<{ id: string; thread_id: string }> }
    expect(detail.messages[0]).toMatchObject({ id: '$root', thread_id: '$root' })
  })

  it('returns an error envelope for unknown spawn-ids', async () => {
    const registry = new SpawnRegistry()
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    await expect(
      callDaemon(sockPath, { spawnId: 'unknown', method: 'getRoomHistory', params: {} }),
    ).rejects.toThrow(/binding not owned by caller/)
  })

  // Regression: opencode keeps every ACP mcpServers entry in a directory-scoped
  // registry for the life of its process, so a spawn whose ACP session ended
  // stays advertised. Releasing its binding must make those stale calls fail
  // loudly (NOT_OWNED) instead of acting on a dead session's room/thread/task.
  it('rejects calls for a released spawn instead of serving its old binding', async () => {
    const registry = new SpawnRegistry()
    const sent = vi.fn(async () => ({ event_id: '$sent' }))
    const spawnId = registry.register({
      agentName: 'a',
      threadRef: { channelId: '!room:hs', threadId: '$dead-thread' },
      sessionKey: '$dead-thread',
      provider: fakeProvider({ sendMessage: sent }),
    })
    const liveSpawn = registry.register({
      agentName: 'a',
      threadRef: { channelId: '!room:hs', threadId: '$live-thread' },
      sessionKey: '$live-thread',
      provider: defaultProvider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    await expect(
      callDaemon(sockPath, {
        spawnId,
        method: 'sendMessage',
        params: { room_id: '!room:hs', text: 'hello' },
      }),
    ).resolves.toEqual({ event_id: '$sent' })

    expect(registry.releaseSession('a', '$dead-thread')).toBe(spawnId)

    await expect(
      callDaemon(sockPath, {
        spawnId,
        method: 'sendMessage',
        params: { room_id: '!room:hs', text: 'hello after release' },
      }),
    ).rejects.toThrow(/binding not owned by caller/)
    expect(sent).toHaveBeenCalledTimes(1)
    // The concurrently live session is unaffected.
    await expect(
      callDaemon(sockPath, { spawnId: liveSpawn, method: 'getRoomInfo', params: {} }),
    ).resolves.toEqual({ id: '!r:hs', name: 'general', transport: 'matrix' })
  })

  it('routes getChannelMembers and getRoomInfo', async () => {
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'a',
      threadRef: { channelId: 'c', threadId: 't' },
      provider: defaultProvider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    const members = await callDaemon(sockPath, { spawnId, method: 'getChannelMembers', params: {} })
    expect(members).toEqual([{ id: '@alice:hs', name: 'alice', is_agent: false }])

    const info = await callDaemon(sockPath, { spawnId, method: 'getRoomInfo', params: {} })
    expect(info).toEqual({ id: '!r:hs', name: 'general', transport: 'matrix' })
  })

  it('serves two different spawns on one shared socket — each routed to its own provider', async () => {
    const providerA = fakeProvider({
      getRoomHistory: async () => ({
        messages: [{ id: 'A1', sender: 'alice', text: 'from A', timestamp: 'T', is_agent: false }],
        has_more: false,
      }),
      getRoomInfo: async () => ({ id: '!a:hs', name: 'room-A', transport: 'matrix' }),
    })
    const providerB = fakeProvider({
      getRoomHistory: async () => ({
        messages: [{ id: 'B1', sender: 'bob', text: 'from B', timestamp: 'T', is_agent: false }],
        has_more: false,
      }),
      getRoomInfo: async () => ({ id: '!b:hs', name: 'room-B', transport: 'matrix' }),
    })
    const registry = new SpawnRegistry()
    const spawnA = registry.register({
      agentName: 'a',
      threadRef: { channelId: '!a:hs', threadId: '!a:hs' },
      provider: providerA,
    })
    const spawnB = registry.register({
      agentName: 'a',
      threadRef: { channelId: '!b:hs', threadId: '!b:hs' },
      provider: providerB,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    const [resA, resB] = await Promise.all([
      callDaemon(sockPath, { spawnId: spawnA, method: 'getRoomHistory', params: {} }),
      callDaemon(sockPath, { spawnId: spawnB, method: 'getRoomHistory', params: {} }),
    ])

    expect((resA as { messages: Array<{ id: string }> }).messages[0].id).toBe('A1')
    expect((resB as { messages: Array<{ id: string }> }).messages[0].id).toBe('B1')

    const infoB = await callDaemon(sockPath, { spawnId: spawnB, method: 'getRoomInfo', params: {} })
    expect((infoB as { id: string }).id).toBe('!b:hs')
  })

  it('handles many sequential calls from one client connection without leaking state', async () => {
    const providerA = fakeProvider({
      getRoomHistory: async () => ({
        messages: [{ id: 'A', sender: 'a', text: 'a', timestamp: 'T', is_agent: false }],
        has_more: false,
      }),
    })
    const providerB = fakeProvider({
      getRoomHistory: async () => ({
        messages: [{ id: 'B', sender: 'b', text: 'b', timestamp: 'T', is_agent: false }],
        has_more: false,
      }),
    })
    const registry = new SpawnRegistry()
    const spawnA = registry.register({
      agentName: 'a',
      threadRef: { channelId: 'a', threadId: 'a' },
      provider: providerA,
    })
    const spawnB = registry.register({
      agentName: 'a',
      threadRef: { channelId: 'b', threadId: 'b' },
      provider: providerB,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    for (let i = 0; i < 20; i++) {
      const spawnId = i % 2 === 0 ? spawnA : spawnB
      const expected = i % 2 === 0 ? 'A' : 'B'
      const res = (await callDaemon(sockPath, {
        spawnId,
        method: 'getRoomHistory',
        params: {},
      })) as { messages: Array<{ id: string }> }
      expect(res.messages[0].id).toBe(expected)
    }
  })

  it('routes describeRole to task actions with the bound caller', async () => {
    const seen: unknown[] = []
    const registry = new SpawnRegistry()
    registry.setTaskActions(
      fakeTasks({
        describeRole: async (caller) => {
          seen.push(caller)
          return { is_task_assignee: false, can_start_task_threads: true }
        },
      }),
    )
    const spawnId = registry.register({
      agentName: 'agent-a',
      threadRef: { channelId: 'c', threadId: '$root' },
      provider: defaultProvider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'agent-a' })
    cleanup.push(() => server.close())

    const res = await callDaemon(sockPath, { spawnId, method: 'describeRole', params: {} })
    expect(res).toEqual({ is_task_assignee: false, can_start_task_threads: true })
    expect(seen[0]).toMatchObject({ agentName: 'agent-a', threadRoot: '$root' })
  })

  it('routes handoff to task actions with the bound caller ([[ZOD092]])', async () => {
    const seen: unknown[] = []
    const registry = new SpawnRegistry()
    registry.setTaskActions(
      fakeTasks({
        handoff: async (caller, input) => {
          seen.push({ caller, input })
          return { status: 'started', call_id: 'c1', callee: '@b:hs', delivery: 'd' }
        },
      }),
    )
    const spawnId = registry.register({
      agentName: 'agent-a',
      threadRef: { channelId: 'c', threadId: '$root' },
      provider: defaultProvider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'agent-a' })
    cleanup.push(() => server.close())

    const res = await callDaemon(sockPath, {
      spawnId,
      method: 'handoff',
      params: { agent: 'b', prompt: 'go' },
    })
    expect(res).toMatchObject({ status: 'started', callee: '@b:hs' })
    expect(seen[0]).toMatchObject({
      caller: { agentName: 'agent-a', threadRoot: '$root' },
      input: { agent: 'b', prompt: 'go' },
    })
  })

  it('routes sendMessage and getRooms to the provider', async () => {
    const providerCalls: unknown[] = []
    const provider = fakeProvider({
      sendMessage: async (input) => {
        providerCalls.push({ method: 'sendMessage', input })
        return { event_id: '$e' }
      },
      getRooms: async () => {
        providerCalls.push({ method: 'getRooms' })
        return [{ id: '!a:localhost', name: 'general', transport: 'matrix' as const }]
      },
    })
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'a',
      threadRef: { channelId: 'c', threadId: 't' },
      provider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    await callDaemon(sockPath, {
      spawnId,
      method: 'sendMessage',
      params: { room: '!a:localhost', text: 'noted' },
    })
    await callDaemon(sockPath, { spawnId, method: 'getRooms', params: {} })
    expect(providerCalls).toEqual([
      { method: 'sendMessage', input: { room: '!a:localhost', text: 'noted' } },
      { method: 'getRooms' },
    ])
  })

  describe('sendAttachment', () => {
    const start = async (provider: TransportContextProvider, agentName = 'a') => {
      const registry = new SpawnRegistry()
      const spawnId = registry.register({
        agentName: 'a',
        threadRef: { channelId: '!r:hs', threadId: '$root' },
        provider,
      })
      const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
      const server = await startDaemonSocketServer({ sockPath, registry, agentName })
      cleanup.push(() => server.close())
      return { spawnId, sockPath }
    }

    it('routes with the binding scope and ignores room / thread_id params', async () => {
      const calls: unknown[][] = []
      const { spawnId, sockPath } = await start(
        fakeProvider({
          sendAttachment: async (...args) => {
            calls.push(args)
            return { event_id: '$m', mxc_uri: 'mxc://hs/a' }
          },
        }),
      )
      const res = await callDaemon(sockPath, {
        spawnId,
        method: 'sendAttachment',
        params: { path: 'a.png', room: '!other:hs', thread_id: '$x' },
      })
      expect(calls).toEqual([['!r:hs', '$root', { path: 'a.png' }]])
      expect(res).toEqual({ event_id: '$m', mxc_uri: 'mxc://hs/a' })
    })

    it('refuses when the provider cannot send attachments', async () => {
      const { spawnId, sockPath } = await start(fakeProvider())
      await expect(
        callDaemon(sockPath, { spawnId, method: 'sendAttachment', params: { path: 'a.png' } }),
      ).rejects.toThrow('attachment_unsupported: this transport cannot send attachments')
    })

    it('refuses another agent’s binding', async () => {
      const { spawnId, sockPath } = await start(
        fakeProvider({ sendAttachment: async () => ({ event_id: '$m', mxc_uri: 'x' }) }),
        'bob',
      )
      await expect(
        callDaemon(sockPath, { spawnId, method: 'sendAttachment', params: { path: 'a.png' } }),
      ).rejects.toThrow('binding not owned by caller')
    })
  })

  it('refuses sendMessage into a room the caller is not bound to', async () => {
    const provider = fakeProvider({
      sendMessage: async () => {
        throw new Error('not_in_room: this agent is not a member of !elsewhere:localhost')
      },
    })
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'a',
      threadRef: { channelId: 'c', threadId: 't' },
      provider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    await expect(
      callDaemon(sockPath, {
        spawnId,
        method: 'sendMessage',
        params: { room: '!elsewhere:localhost', text: 'hi' },
      }),
    ).rejects.toThrow(/not_in_room/)
  })
})

describe('line length cap', () => {
  async function connect(sockPath: string) {
    const client = createConnection(sockPath)
    client.setEncoding('utf8')
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve())
      client.once('error', reject)
    })
    return client
  }

  it('replies with an error and closes the connection when a line outgrows the cap', async () => {
    const sockPath = join(tmpdir(), `zooid-cap-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({
      sockPath,
      registry: new SpawnRegistry(),
      agentName: 'a',
    })
    cleanup.push(() => server.close())
    const client = await connect(sockPath)
    let received = ''
    client.on('data', (c) => (received += c))
    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()))
    client.on('error', () => {})

    // No newline anywhere: the server must give up rather than keep buffering.
    client.write('x'.repeat(MAX_LINE_LENGTH + 1))

    const outcome = await Promise.race([
      closed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 2000)),
    ])
    client.destroy()
    expect(outcome).toBe('closed')
    expect(JSON.parse(received.trim())).toEqual({ ok: false, error: 'request line too long' })
  })

  it('still serves a request line just under the cap', async () => {
    const registry = new SpawnRegistry()
    const sockPath = join(tmpdir(), `zooid-cap-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())

    await expect(
      callDaemon(sockPath, {
        spawnId: 'nope',
        method: 'getRooms',
        params: { pad: 'x'.repeat(MAX_LINE_LENGTH - 1000) },
      }),
    ).rejects.toThrow('binding not owned by caller')
  })
})

describe('close()', () => {
  it('does not hang on a connected client that never disconnects', async () => {
    // The context-mcp servers spawned beside each agent outlive
    // AcpClient.stop() (it SIGTERMs the agent and doesn't wait; these are its
    // grandchildren). net.Server.close() waits for every open connection and,
    // unlike http.Server, never drops idle ones — so before this was fixed,
    // `zooid dev` hung on shutdown for as long as those processes lived.
    const sockPath = join(tmpdir(), `zooid-close-${randomUUID()}.sock`)
    const registry = new SpawnRegistry()
    const handle = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })

    const client = createConnection(sockPath)
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve())
      client.once('error', reject)
    })

    const closed = await Promise.race([
      handle.close().then(() => 'closed' as const),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2000)),
    ])
    client.destroy()
    expect(closed).toBe('closed')
  })
})

describe('daemon-socket caller identity', () => {
  it('refuses bindings belonging to another agent through either addressing key', async () => {
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'alice', threadRef: { channelId: 'c', threadId: 't' }, provider: defaultProvider, sessionKey: 't',
    })
    registry.linkSession('alice', 't', 'acp-session-1')
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'bob' })
    cleanup.push(() => server.close())

    await expect(callDaemon(sockPath, { spawnId, method: 'getRoomHistory', params: {} })).rejects.toThrow(NOT_OWNED)
    await expect(callDaemon(sockPath, { acpSessionId: 'acp-session-1', method: 'getChannelMembers', params: {} })).rejects.toThrow(NOT_OWNED)
  })

  it('serves its owner and makes unknown and unowned ids indistinguishable', async () => {
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'alice', threadRef: { channelId: 'c', threadId: 't' }, provider: defaultProvider,
    })
    const alicePath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const bobPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const alice = await startDaemonSocketServer({ sockPath: alicePath, registry, agentName: 'alice' })
    const bob = await startDaemonSocketServer({ sockPath: bobPath, registry, agentName: 'bob' })
    cleanup.push(() => alice.close())
    cleanup.push(() => bob.close())

    await expect(callDaemon(alicePath, { spawnId, method: 'getChannelMembers', params: {} })).resolves.toEqual([
      { id: '@alice:hs', name: 'alice', is_agent: false },
    ])
    const unowned = await callDaemon(bobPath, { spawnId, method: 'getRoomInfo', params: {} }).catch((e: Error) => e.message)
    const unknown = await callDaemon(bobPath, { acpSessionId: 'no-such-session', method: 'getRoomInfo', params: {} }).catch((e: Error) => e.message)
    expect(unowned).toBe(unknown)
  })
})

describe('daemon-socket cold-connect retry', () => {
  it('retries once when the listener binds just after the first refusal', async () => {
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'a', threadRef: { channelId: 'c', threadId: 't' }, provider: defaultProvider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const serverPromise = new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() =>
      startDaemonSocketServer({ sockPath, registry, agentName: 'a' }),
    )

    const result = await callDaemon(sockPath, { spawnId, method: 'getRoomInfo', params: {} })

    const server = await serverPromise
    cleanup.push(() => server.close())
    expect(result).toMatchObject({ id: '!r:hs' })
  })

  it('surfaces the connection error when the socket never appears', async () => {
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    await expect(
      callDaemon(sockPath, { spawnId: 'x', method: 'getRoomInfo', params: {} }),
    ).rejects.toThrow(/ENOENT|ECONNREFUSED/)
  })
})

const NOT_OWNED = 'binding not owned by caller'

describe('daemon-socket explicit-room getThreadHistory ([[ZOD084]])', () => {
  const boundRooms: Record<string, string> = { '!joined:hs': '!joined:hs', '#joined:hs': '!joined:hs' }

  async function serve(provider: TransportContextProvider) {
    const registry = new SpawnRegistry()
    const spawnId = registry.register({
      agentName: 'a',
      threadRef: { channelId: '!ambient:hs', threadId: 't' },
      provider,
    })
    const sockPath = join(tmpdir(), `zooid-test-${randomUUID()}.sock`)
    const server = await startDaemonSocketServer({ sockPath, registry, agentName: 'a' })
    cleanup.push(() => server.close())
    return { spawnId, sockPath }
  }

  it('reads the named room, resolving an alias to its canonical ID', async () => {
    const getThreadHistory = vi.fn(async (_c: string, threadId: string) => ({
      messages: [{ id: threadId, sender: 'alice', text: 'root', timestamp: 'T', is_agent: false }],
      has_more: false,
    }))
    const { spawnId, sockPath } = await serve(
      fakeProvider({ getThreadHistory, resolveRoom: (s) => boundRooms[s] }),
    )
    const page = (await callDaemon(sockPath, {
      spawnId,
      method: 'getThreadHistory',
      params: { threadId: '$root', room: '#joined:hs' },
    })) as { messages: Array<{ id: string }> }
    expect(page.messages[0]!.id).toBe('$root')
    expect(getThreadHistory).toHaveBeenCalledTimes(1)
    expect(getThreadHistory.mock.calls[0]![0]).toBe('!joined:hs')
    expect(getThreadHistory.mock.calls[0]![1]).toBe('$root')
  })

  it('returns not_in_room and never reaches the provider for a room the agent has not joined', async () => {
    const getThreadHistory = vi.fn(async () => ({ messages: [], has_more: false }))
    const { spawnId, sockPath } = await serve(
      fakeProvider({ getThreadHistory, resolveRoom: (s) => boundRooms[s] }),
    )
    await expect(
      callDaemon(sockPath, {
        spawnId,
        method: 'getThreadHistory',
        params: { threadId: '$root', room: '!elsewhere:hs' },
      }),
    ).rejects.toThrow('not_in_room: this agent is not a member of !elsewhere:hs')
    expect(getThreadHistory).not.toHaveBeenCalled()
  })

  it('refuses an explicit room when the provider cannot resolve rooms', async () => {
    const getThreadHistory = vi.fn(async () => ({ messages: [], has_more: false }))
    const { spawnId, sockPath } = await serve(fakeProvider({ getThreadHistory }))
    await expect(
      callDaemon(sockPath, {
        spawnId,
        method: 'getThreadHistory',
        params: { threadId: '$root', room: '!joined:hs' },
      }),
    ).rejects.toThrow(/not_in_room/)
    expect(getThreadHistory).not.toHaveBeenCalled()
  })

  it('keeps reading the ambient room when room is omitted', async () => {
    const getThreadHistory = vi.fn(async () => ({ messages: [], has_more: false }))
    const resolveRoom = vi.fn()
    const { spawnId, sockPath } = await serve(fakeProvider({ getThreadHistory, resolveRoom }))
    await callDaemon(sockPath, { spawnId, method: 'getThreadHistory', params: { threadId: '$root' } })
    expect(getThreadHistory.mock.calls[0]![0]).toBe('!ambient:hs')
    expect(resolveRoom).not.toHaveBeenCalled()
  })
})
