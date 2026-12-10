import { mkdtempSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { MAX_DOWNLOAD_BYTES, MAX_INLINE_IMAGE_BYTES } from './media-client.js'
import { BotPool } from './bot-pool.js'
import { MatrixContextProvider } from './context-provider.js'
import type { MatrixClient } from './matrix-client.js'

function fakeClient(overrides: Partial<MatrixClient> = {}): MatrixClient {
  return {
    fetchRoomMessages: vi.fn(),
    getJoinedMembers: vi.fn(),
    fetchRoomName: vi.fn(),
    fetchEvent: vi.fn(),
    fetchThreadRelations: vi.fn(),
    resolveAlias: vi.fn(),
    ...overrides,
  } as unknown as MatrixClient
}

function threadReply(id: string) {
  return {
    event_id: id,
    sender: '@bob:hs',
    origin_server_ts: 1500,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  }
}

function roomMsg(id: string) {
  return {
    event_id: id,
    sender: '@alice:hs',
    origin_server_ts: 1000,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: id },
  }
}

describe('MatrixContextProvider', () => {
  it('maps Matrix m.room.message events into Message[] oldest-first', async () => {
    const client = fakeClient({
      fetchRoomMessages: vi.fn().mockResolvedValueOnce({
        chunk: [
          {
            event_id: '$e2',
            sender: '@bob:hs',
            origin_server_ts: 2000,
            type: 'm.room.message',
            content: { msgtype: 'm.text', body: 'second' },
          },
          {
            event_id: '$e1',
            sender: '@alice:hs',
            origin_server_ts: 1000,
            type: 'm.room.message',
            content: { msgtype: 'm.text', body: 'first' },
          },
        ],
        end: 'matrix-pagination-token',
      })
        // peek past the cursor: an older message remains
        .mockResolvedValueOnce({ chunk: [{ event_id: '$e0', sender: '@alice:hs', origin_server_ts: 500, type: 'm.room.message', content: { msgtype: 'm.text', body: 'zeroth' } }], end: 'peek-end' }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map([['@architect:hs', 'architect']]),
    })

    const page = await provider.getRoomHistory('!room:hs', { limit: 50 })

    expect(page.messages.map((m) => m.id)).toEqual(['$e1', '$e2'])
    expect(page.messages[0].sender).toBe('@alice:hs')
    expect(page.messages[0].is_agent).toBe(false)
    expect(page.next_before).toBe('matrix-pagination-token')
    expect(page.has_more).toBe(true)
  })

  it('flags messages from registered agent bots as is_agent + agent_name', async () => {
    const client = fakeClient({
      fetchRoomMessages: vi.fn().mockResolvedValue({
        chunk: [
          {
            event_id: '$e1',
            sender: '@architect:hs',
            origin_server_ts: 1000,
            type: 'm.room.message',
            content: { msgtype: 'm.text', body: 'thinking...' },
          },
        ],
        end: undefined,
      }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map([['@architect:hs', 'architect']]),
    })
    const page = await provider.getRoomHistory('!room:hs', {})
    expect(page.messages[0]).toMatchObject({
      sender: '@architect:hs',
      is_agent: true,
      agent_name: 'architect',
    })
    expect(page.has_more).toBe(false)
  })

  it('surfaces thread_id on messages that belong to a thread', async () => {
    const client = fakeClient({
      fetchRoomMessages: vi.fn().mockResolvedValue({
        chunk: [
          {
            event_id: '$reply',
            sender: '@alice:hs',
            origin_server_ts: 2000,
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: 'in-thread reply',
              'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
            },
          },
          {
            event_id: '$top',
            sender: '@bob:hs',
            origin_server_ts: 1000,
            type: 'm.room.message',
            content: { msgtype: 'm.text', body: 'top-level' },
          },
        ],
        end: undefined,
      }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRoomHistory('!room:hs', {})
    const byId = new Map(page.messages.map((m) => [m.id, m]))
    expect(byId.get('$reply')?.thread_id).toBe('$root')
    expect(byId.get('$top')?.thread_id).toBeUndefined()
  })

  it('passes channelId and pagination opts through to the matrix client without thread filtering', async () => {
    const fetchRoomMessages = vi.fn().mockResolvedValue({ chunk: [], end: undefined })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    await provider.getRoomHistory('!room:hs', { limit: 25, before: 'cursor-1' })
    expect(fetchRoomMessages).toHaveBeenCalledWith({
      roomId: '!room:hs',
      asUserId: '@_zooid:hs',
      limit: 25,
      from: 'cursor-1',
      filter: { types: ['m.room.message'] },
    })
  })

  it('getRoomHistory reports has_more=false and no cursor when the server returns a cursor but nothing older remains', async () => {
    const fetchRoomMessages = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [roomMsg('$e1')], end: 't1' })
      .mockResolvedValueOnce({ chunk: [], end: 't2' })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRoomHistory('!room:hs', { limit: 50 })
    expect(page.messages.map((m) => m.id)).toEqual(['$e1'])
    expect(page.has_more).toBe(false)
    expect(page.next_before).toBeUndefined()
    expect(fetchRoomMessages).toHaveBeenLastCalledWith({
      roomId: '!room:hs',
      asUserId: '@_zooid:hs',
      limit: 1,
      from: 't1',
      filter: { types: ['m.room.message'] },
    })
  })

  it('getRoomHistory reports has_more=true on a short page when the peek finds older messages (filter thinning / limit clamp)', async () => {
    const fetchRoomMessages = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [roomMsg('$e2')], end: 't1' })
      .mockResolvedValueOnce({ chunk: [roomMsg('$e1')], end: 't2' })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRoomHistory('!room:hs', { limit: 50 })
    expect(page.has_more).toBe(true)
    expect(page.next_before).toBe('t1')
  })

  it('getRoomHistory makes no peek request when the server returns no cursor', async () => {
    const fetchRoomMessages = vi.fn().mockResolvedValue({ chunk: [roomMsg('$e1')] })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRoomHistory('!room:hs', {})
    expect(page.has_more).toBe(false)
    expect(fetchRoomMessages).toHaveBeenCalledTimes(1)
  })

  it('getRecentThreads reports has_more=false and no cursor when the server returns a cursor but nothing older remains', async () => {
    const fetchRoomMessages = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [roomMsg('$top')], end: 't1' })
      .mockResolvedValueOnce({ chunk: [], end: 't2' })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRecentThreads('!room:hs', { limit: 50 })
    expect(page.threads.map((t) => t.id)).toEqual(['$top'])
    expect(page.has_more).toBe(false)
    expect(page.next_before).toBeUndefined()
    expect(fetchRoomMessages).toHaveBeenCalledTimes(2)
    expect(fetchRoomMessages).toHaveBeenLastCalledWith({
      roomId: '!room:hs',
      asUserId: '@_zooid:hs',
      limit: 50,
      from: 't1',
      filter: { types: ['m.room.message'], not_rel_types: ['m.thread'] },
    })
  })

  it('getRecentThreads fetches in batches of at least 50 events, more when limit is larger', async () => {
    for (const [limit, batch] of [
      [5, 50],
      [200, 200],
    ]) {
      const fetchRoomMessages = vi.fn().mockResolvedValue({ chunk: [], end: undefined })
      const provider = new MatrixContextProvider({
        client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
        asUserId: '@_zooid:hs',
        agentBots: new Map(),
      })
      await provider.getRecentThreads('!room:hs', { limit })
      expect(fetchRoomMessages).toHaveBeenCalledWith(expect.objectContaining({ limit: batch }))
    }
  })

  // Tuwunel ignores not_rel_types (zooid-ai/zooid#123), so thread replies
  // eat the batch. A thin batch must not end the page early.
  it('getRecentThreads keeps fetching past batches thinned by thread replies', async () => {
    const fetchRoomMessages = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [roomMsg('$new'), threadReply('$r2')], end: 't1' })
      .mockResolvedValueOnce({ chunk: [threadReply('$r1')], end: 't2' })
      .mockResolvedValueOnce({ chunk: [roomMsg('$old')], end: 't3' })
      .mockResolvedValueOnce({ chunk: [], end: undefined })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRecentThreads('!room:hs', { limit: 5 })
    expect(page.threads.map((t) => t.id)).toEqual(['$new', '$old'])
    expect(page.has_more).toBe(false)
    expect(fetchRoomMessages.mock.calls.map(([o]) => o.from)).toEqual([
      undefined,
      't1',
      't2',
      't3',
    ])
  })

  it('getRecentThreads re-requests exactly through the last kept entry when a batch overshoots, so no entry is skipped', async () => {
    const fetchRoomMessages = vi
      .fn()
      // Batch 1: one entry, one reply. Need 2, have 1.
      .mockResolvedValueOnce({ chunk: [roomMsg('$e3'), threadReply('$r')], end: 't1' })
      // Batch 2: two entries, need only one. Can't return `t2`: it would skip $e1.
      .mockResolvedValueOnce({ chunk: [roomMsg('$e2'), roomMsg('$e1')], end: 't2' })
      // Exact re-request through $e2.
      .mockResolvedValueOnce({ chunk: [roomMsg('$e2')], end: 't1b' })
      // Peek past t1b.
      .mockResolvedValueOnce({ chunk: [roomMsg('$e1')], end: 't2' })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRecentThreads('!room:hs', { limit: 2 })
    expect(page.threads.map((t) => t.id)).toEqual(['$e3', '$e2'])
    expect(page.has_more).toBe(true)
    expect(page.next_before).toBe('t1b')
    expect(fetchRoomMessages.mock.calls[2]?.[0]).toMatchObject({ from: 't1', limit: 1 })
    expect(fetchRoomMessages.mock.calls[3]?.[0]).toMatchObject({ from: 't1b', limit: 1 })
  })

  it('getRecentThreads returns the cursor after 5 rounds rather than fetching forever', async () => {
    let n = 0
    const fetchRoomMessages = vi.fn().mockImplementation(async () => {
      n++
      return { chunk: [threadReply(`$r${n}`)], end: `t${n}` }
    })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchRoomMessages } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRecentThreads('!room:hs', { limit: 5 })
    expect(page.threads).toEqual([])
    // 5 rounds + 1 peek past the last cursor.
    expect(fetchRoomMessages).toHaveBeenCalledTimes(6)
    expect(page.has_more).toBe(true)
    expect(page.next_before).toBe('t5')
  })

  it('getChannelMembers returns joined members with is_agent flags', async () => {
    const client = fakeClient({
      getJoinedMembers: vi.fn().mockResolvedValue({
        joined: {
          '@alice:hs': { display_name: 'Alice' },
          '@architect:hs': { display_name: 'architect' },
        },
      }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map([['@architect:hs', 'architect']]),
    })
    const members = await provider.getChannelMembers('!room:hs')
    expect(members).toEqual([
      { id: '@alice:hs', name: 'Alice', is_agent: false },
      { id: '@architect:hs', name: 'architect', is_agent: true, agent_name: 'architect' },
    ])
  })

  it('getRoomInfo returns the room name and transport: matrix', async () => {
    const client = fakeClient({
      fetchRoomName: vi.fn().mockResolvedValue('engineering'),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const info = await provider.getRoomInfo('!room:hs')
    expect(info).toEqual({ id: '!room:hs', name: 'engineering', transport: 'matrix' })
  })

  it('getRooms maps this agent\'s own room bindings to RoomInfo, fetching each name', async () => {
    const fetchRoomName = vi.fn().mockResolvedValueOnce('general').mockResolvedValueOnce('dev')
    const client = fakeClient({ fetchRoomName } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!a:hs' }, { alias: '!b:hs' }],
    })
    const rooms = await provider.getRooms()
    expect(rooms).toEqual([
      { id: '!a:hs', name: 'general', transport: 'matrix' },
      { id: '!b:hs', name: 'dev', transport: 'matrix' },
    ])
    expect(fetchRoomName).toHaveBeenCalledWith('!a:hs', '@architect:hs')
  })

  it('getRooms returns an empty list when the provider has no room bindings', async () => {
    const provider = new MatrixContextProvider({
      client: fakeClient(),
      asUserId: '@architect:hs',
      agentBots: new Map(),
    })
    expect(await provider.getRooms()).toEqual([])
  })

  it('sendMessage posts as this agent into a bound room, echoing thread_id when replying in-thread', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ event_id: '$sent' })
    const fetchEvent = vi.fn().mockResolvedValue({ event_id: '$root' })
    const client = fakeClient({ sendMessage, fetchEvent } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!a:hs' }],
    })
    const result = await provider.sendMessage({ room: '!a:hs', thread_id: '$root', text: 'noted' })
    expect(result).toEqual({ event_id: '$sent', thread_id: '$root' })
    expect(sendMessage).toHaveBeenCalledWith({
      roomId: '!a:hs',
      asUserId: '@architect:hs',
      content: { msgtype: 'm.notice', body: 'noted' },
      threadRoot: '$root',
    })
  })

  it('sendMessage resolves an alias/bare room name to the bound canonical room id', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ event_id: '$sent' })
    const resolveAlias = vi.fn().mockResolvedValue('!review:hs')
    const provider = new MatrixContextProvider({
      client: fakeClient({ sendMessage, resolveAlias } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!review:hs' }],
    })
    const result = await provider.sendMessage({ room: '#review', text: 'noted' })
    expect(result).toEqual({ event_id: '$sent' })
    expect(resolveAlias).toHaveBeenCalledWith('#review:hs')
    expect(sendMessage).toHaveBeenCalledWith({
      roomId: '!review:hs',
      asUserId: '@architect:hs',
      content: { msgtype: 'm.notice', body: 'noted' },
    })
  })

  it('sendMessage resolves a display name from getRooms to the bound canonical room id', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ event_id: '$sent' })
    const resolveAlias = vi.fn().mockResolvedValue(null)
    const fetchRoomName = vi.fn().mockResolvedValue('review')
    const provider = new MatrixContextProvider({
      client: fakeClient({ sendMessage, resolveAlias, fetchRoomName } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!review:hs' }],
    })
    const result = await provider.sendMessage({ room: 'review', text: 'noted' })
    expect(result).toEqual({ event_id: '$sent' })
    expect(sendMessage).toHaveBeenCalledWith({
      roomId: '!review:hs',
      asUserId: '@architect:hs',
      content: { msgtype: 'm.notice', body: 'noted' },
    })
  })

  it('sendMessage falls back to a display name for #name:server without a directory alias', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ event_id: '$sent' })
    const resolveAlias = vi.fn().mockResolvedValue(null) // no #handoffs:mariocake.de alias
    const fetchRoomName = vi.fn().mockResolvedValue('handoffs')
    const provider = new MatrixContextProvider({
      client: fakeClient({ sendMessage, resolveAlias, fetchRoomName } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!handoffs:hs' }],
    })
    const result = await provider.sendMessage({ room: '#handoffs:mariocake.de', text: 'noted' })
    expect(result).toEqual({ event_id: '$sent' })
    expect(resolveAlias).toHaveBeenCalledWith('#handoffs:mariocake.de')
    expect(sendMessage).toHaveBeenCalledWith({
      roomId: '!handoffs:hs',
      asUserId: '@architect:hs',
      content: { msgtype: 'm.notice', body: 'noted' },
    })
  })

  it('sendMessage refuses an ambiguous display name instead of guessing a room', async () => {
    const provider = new MatrixContextProvider({
      client: fakeClient({
        resolveAlias: vi.fn().mockResolvedValue(null),
        fetchRoomName: vi.fn().mockResolvedValue('general'),
      } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!a:hs' }, { alias: '!b:hs' }],
    })
    await expect(provider.sendMessage({ room: 'general', text: 'hi' })).rejects.toThrow(
      /ambiguous_room/,
    )
  })

  it('sendMessage refuses an alias resolving to an unbound room without falling through to a name match', async () => {
    const fetchRoomName = vi.fn().mockResolvedValue('general')
    const provider = new MatrixContextProvider({
      client: fakeClient({
        resolveAlias: vi.fn().mockResolvedValue('!general:otherserver'),
        fetchRoomName,
      } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!local-general:hs' }],
    })
    await expect(
      provider.sendMessage({ room: '#general:otherserver', text: 'hi' }),
    ).rejects.toThrow(/not_in_room/)
    expect(fetchRoomName).not.toHaveBeenCalled()
  })

  it('sendMessage propagates a directory failure instead of reporting not_in_room', async () => {
    const provider = new MatrixContextProvider({
      client: fakeClient({
        resolveAlias: vi.fn().mockRejectedValue(new Error('resolveAlias(#review:hs) failed: 500')),
      } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!review:hs' }],
    })
    await expect(provider.sendMessage({ room: '#review', text: 'hi' })).rejects.toThrow('500')
  })

  it('sendMessage falls back to top-level when thread_id belongs to another room', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ event_id: '$sent' })
    const fetchEvent = vi.fn().mockResolvedValue(null) // root not in this room
    const provider = new MatrixContextProvider({
      client: fakeClient({ sendMessage, fetchEvent } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!review:hs' }],
    })
    const result = await provider.sendMessage({
      room: '!review:hs',
      thread_id: '$root-in-handoffs',
      text: 'noted',
    })
    expect(sendMessage).toHaveBeenCalledWith({
      roomId: '!review:hs',
      asUserId: '@architect:hs',
      content: { msgtype: 'm.notice', body: 'noted' },
    })
    expect(result).toMatchObject({ event_id: '$sent', warning: expect.stringContaining('top-level') })
    expect(result.thread_id).toBeUndefined()
  })

  it('sendMessage falls back to top-level when the homeserver rejects a cross-room relation', async () => {
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(
          new Error('sendEvent(m.room.message) failed: 400 {"errcode":"M_INVALID_PARAM"} Relations must be in the same room'),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce({ event_id: '$sent' })
    // Probe errors (undefined verdict) leave the relation in place, so the send
    // is what surfaces the mismatch — and the retry must drop it.
    const fetchEvent = vi.fn().mockRejectedValue(new Error('probe failed'))
    const provider = new MatrixContextProvider({
      client: fakeClient({ sendMessage, fetchEvent } as unknown as Partial<MatrixClient>),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!review:hs' }],
    })
    const result = await provider.sendMessage({
      room: '!review:hs',
      thread_id: '$root-in-handoffs',
      text: 'noted',
    })
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage.mock.calls[1][0]).not.toHaveProperty('threadRoot')
    expect(result).toMatchObject({ event_id: '$sent', warning: expect.stringContaining('top-level') })
  })

  it('sendMessage refuses a room this agent is not bound to', async () => {
    const provider = new MatrixContextProvider({
      client: fakeClient(),
      asUserId: '@architect:hs',
      agentBots: new Map(),
      rooms: [{ alias: '!a:hs' }],
    })
    await expect(provider.sendMessage({ room: '!elsewhere:hs', text: 'hi' })).rejects.toThrow(
      /not_in_room/,
    )
  })

  describe('explicit-room thread reads ([[ZOD084]])', () => {
    const rooms = [{ alias: '!a:hs', configuredAlias: '#a:hs' }]

    it('resolveRoom maps ID and alias to the canonical ID without touching the homeserver', () => {
      const client = fakeClient()
      const provider = new MatrixContextProvider({
        client,
        asUserId: '@architect:hs',
        agentBots: new Map(),
        rooms,
      })
      expect(provider.resolveRoom('!a:hs')).toBe('!a:hs')
      expect(provider.resolveRoom('#a:hs')).toBe('!a:hs')
      expect(provider.resolveRoom('!elsewhere:hs')).toBeUndefined()
      for (const fn of Object.values(client)) expect(fn).not.toHaveBeenCalled()
    })

    it('getThreadHistory reads the room it is given, as the agent', async () => {
      const fetchEvent = vi.fn().mockResolvedValue({
        event_id: '$root',
        sender: '@alice:hs',
        origin_server_ts: 1000,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'root' },
      })
      const fetchThreadRelations = vi.fn().mockResolvedValue({ chunk: [threadReply('$r1')] })
      const provider = new MatrixContextProvider({
        client: fakeClient({ fetchEvent, fetchThreadRelations } as unknown as Partial<MatrixClient>),
        asUserId: '@architect:hs',
        agentBots: new Map(),
        rooms,
      })
      const roomId = provider.resolveRoom('#a:hs')!
      const page = await provider.getThreadHistory(roomId, '$root', {})
      expect(page.messages.map((m) => m.id)).toEqual(['$root', '$r1'])
      expect(fetchEvent).toHaveBeenCalledWith('!a:hs', '$root', '@architect:hs')
      expect(fetchThreadRelations).toHaveBeenCalledWith(
        expect.objectContaining({ roomId: '!a:hs', asUserId: '@architect:hs' }),
      )
    })
  })

  describe('sendMessage after bootstrap rewrote the binding (#104)', () => {
    async function bootstrapped(configured: string[]) {
      const rooms = configured.map((alias) => ({ alias }))
      const resolveAlias = vi.fn(async (a: string) => a.replace('#', '!id-of-'))
      const pool = new BotPool(
        {
          registerBot: vi.fn(async () => undefined),
          invite: vi.fn(async () => undefined),
          joinRoom: vi.fn(async () => undefined),
          resolveAlias,
          createRoom: vi.fn(),
          sendStateEvent: vi.fn(async () => undefined),
          setDisplayName: vi.fn(async () => undefined),
        } as never,
        [{ name: 'cpo', userId: '@cpo:zooid.zoon.eco', rooms, trigger: 'mention' }],
      )
      await pool.bootstrap({})
      const sendMessage = vi.fn().mockResolvedValue({ event_id: '$sent' })
      const provider = new MatrixContextProvider({
        client: fakeClient({ sendMessage } as unknown as Partial<MatrixClient>),
        asUserId: '@cpo:zooid.zoon.eco',
        agentBots: new Map(),
        rooms,
      })
      return { provider, sendMessage, rooms }
    }

    it('accepts the configured alias and sends to the canonical room ID', async () => {
      const { provider, sendMessage, rooms } = await bootstrapped(['#product:zooid.zoon.eco'])
      expect(rooms[0]!.alias).toBe('!id-of-product:zooid.zoon.eco')
      await provider.sendMessage({ room: '#product:zooid.zoon.eco', text: 'hi' })
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ roomId: '!id-of-product:zooid.zoon.eco' }),
      )
    })

    it('accepts the bare #localpart the config normalizer expanded', async () => {
      const { provider, sendMessage } = await bootstrapped(['#product:zooid.zoon.eco'])
      await provider.sendMessage({ room: '#product', text: 'hi' })
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ roomId: '!id-of-product:zooid.zoon.eco' }),
      )
    })

    it('still accepts the canonical room ID', async () => {
      const { provider, sendMessage } = await bootstrapped(['#product:zooid.zoon.eco'])
      await provider.sendMessage({ room: '!id-of-product:zooid.zoon.eco', text: 'hi' })
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('refuses an alias that is not bound, listing the rooms the agent is in', async () => {
      const { provider, sendMessage } = await bootstrapped([
        '#product:zooid.zoon.eco',
        '#dev:zooid.zoon.eco',
      ])
      await expect(provider.sendMessage({ room: '#other', text: 'hi' })).rejects.toThrow(
        /not_in_room: this agent is not a member of #other.*!id-of-product:zooid\.zoon\.eco, !id-of-dev:zooid\.zoon\.eco/,
      )
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('refuses a bare #localpart that matches rooms on two servers', async () => {
      const { provider } = await bootstrapped(['#product:a.eco', '#product:b.eco'])
      await expect(provider.sendMessage({ room: '#product', text: 'hi' })).rejects.toThrow(
        /not_in_room/,
      )
    })
  })

  it('getRecentThreads returns top-level entries newest-first with bundled thread metadata, skipping thread replies', async () => {
    const client = fakeClient({
      fetchRoomMessages: vi.fn().mockResolvedValueOnce({
        chunk: [
          {
            event_id: '$top2',
            sender: '@bob:hs',
            origin_server_ts: 3000,
            type: 'm.room.message',
            content: { msgtype: 'm.text', body: 'standalone' },
          },
          {
            event_id: '$reply1',
            sender: '@alice:hs',
            origin_server_ts: 2500,
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: 'in-thread',
              'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
            },
          },
          {
            event_id: '$root',
            sender: '@alice:hs',
            origin_server_ts: 1000,
            type: 'm.room.message',
            content: { msgtype: 'm.text', body: 'thread root' },
            unsigned: {
              'm.relations': {
                'm.thread': { count: 3, latest_event: { origin_server_ts: 2500 } },
              },
            },
          },
        ],
        end: 'next-page',
      })
        .mockResolvedValueOnce({ chunk: [], end: undefined }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRecentThreads('!room:hs', { limit: 50 })
    expect(page.threads.map((t) => t.id)).toEqual(['$top2', '$root'])
    expect(page.threads[0]).toMatchObject({
      id: '$top2',
      reply_count: 0,
      last_activity_at: new Date(3000).toISOString(),
    })
    expect(page.threads[1]).toMatchObject({
      id: '$root',
      reply_count: 3,
      last_activity_at: new Date(2500).toISOString(),
    })
    expect(page.has_more).toBe(false)
    expect(page.next_before).toBeUndefined()
  })

  it('getThreadHistory prepends the root event then appends replies oldest-first', async () => {
    const client = fakeClient({
      fetchEvent: vi.fn().mockResolvedValue({
        event_id: '$root',
        sender: '@alice:hs',
        origin_server_ts: 1000,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'root msg' },
      }),
      fetchThreadRelations: vi.fn().mockResolvedValue({
        chunk: [
          {
            event_id: '$r1',
            sender: '@bob:hs',
            origin_server_ts: 1500,
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: 'first reply',
              'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
            },
          },
          {
            event_id: '$r2',
            sender: '@alice:hs',
            origin_server_ts: 2000,
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: 'second reply',
              'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
            },
          },
        ],
        next_batch: undefined,
      }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getThreadHistory('!room:hs', '$root', {})
    expect(page.messages.map((m) => m.id)).toEqual(['$root', '$r1', '$r2'])
    expect(page.messages.every((m) => m.thread_id === '$root')).toBe(true)
    expect(page.has_more).toBe(false)
  })

  it('getThreadHistory skips the root fetch when paginating (before is set)', async () => {
    const fetchEvent = vi.fn()
    const fetchThreadRelations = vi.fn().mockResolvedValue({
      chunk: [threadReply('$r1')],
      next_batch: 'next-cursor',
    })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchEvent, fetchThreadRelations } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getThreadHistory('!room:hs', '$root', {
      limit: 1,
      before: 'cursor-1',
    })
    expect(fetchEvent).not.toHaveBeenCalled()
    expect(fetchThreadRelations).toHaveBeenNthCalledWith(1, {
      roomId: '!room:hs',
      rootEventId: '$root',
      asUserId: '@_zooid:hs',
      limit: 1,
      from: 'cursor-1',
    })
  })

  it('getThreadHistory reports has_more=false on an exhausted thread even when the server returns next_batch', async () => {
    // zooid-ai/zooid#21: one-message thread, Tuwunel still echoes a cursor.
    const fetchThreadRelations = vi.fn().mockResolvedValue({ chunk: [], next_batch: '5281' })
    const provider = new MatrixContextProvider({
      client: fakeClient({
        fetchEvent: vi.fn().mockResolvedValue({
          event_id: '$root',
          sender: '@alice:hs',
          origin_server_ts: 1000,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'only message' },
        }),
        fetchThreadRelations,
      } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getThreadHistory('!room:hs', '$root', { limit: 50 })
    expect(page.messages.map((m) => m.id)).toEqual(['$root'])
    expect(page.has_more).toBe(false)
    expect(page.next_before).toBeUndefined()
    expect(fetchThreadRelations).toHaveBeenCalledTimes(2) // short page still peeks
  })

  it('getThreadHistory reports has_more=false when a full page ends exactly at the last message', async () => {
    const fetchThreadRelations = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [threadReply('$r1'), threadReply('$r2')], next_batch: 'c1' })
      .mockResolvedValueOnce({ chunk: [], next_batch: 'c2' })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchThreadRelations } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getThreadHistory('!room:hs', '$root', { limit: 2, before: 'c0' })
    expect(page.messages.map((m) => m.id)).toEqual(['$r1', '$r2'])
    expect(page.has_more).toBe(false)
    expect(page.next_before).toBeUndefined()
    expect(fetchThreadRelations).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1, from: 'c1' }))
  })

  it('getThreadHistory reports has_more=true with the page cursor when messages remain', async () => {
    const fetchThreadRelations = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [threadReply('$r1'), threadReply('$r2')], next_batch: 'c1' })
      .mockResolvedValueOnce({ chunk: [threadReply('$r3')], next_batch: 'c2' })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchThreadRelations } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getThreadHistory('!room:hs', '$root', { limit: 2, before: 'c0' })
    expect(page.has_more).toBe(true)
    expect(page.next_before).toBe('c1')
  })

  it('getThreadHistory reports has_more=true on a short page when the peek finds more (server-side limit clamp)', async () => {
    const fetchThreadRelations = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [threadReply('$r1')], next_batch: 'c1' })
      .mockResolvedValueOnce({ chunk: [threadReply('$r2')], next_batch: 'c2' })
    const provider = new MatrixContextProvider({
      client: fakeClient({ fetchThreadRelations } as unknown as Partial<MatrixClient>),
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getThreadHistory('!room:hs', '$root', { limit: 200, before: 'c0' })
    expect(page.messages.map((m) => m.id)).toEqual(['$r1'])
    expect(page.has_more).toBe(true)
    expect(page.next_before).toBe('c1')
    expect(fetchThreadRelations).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1, from: 'c1' }))
  })

  it('falls back to the room id when no name state is set', async () => {
    const client = fakeClient({
      fetchRoomName: vi.fn().mockResolvedValue(null),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const info = await provider.getRoomInfo('!room:hs')
    expect(info.name).toBe('!room:hs')
  })

  it('renders media events as placeholders instead of skipping them', async () => {
    const client = fakeClient({
      fetchRoomMessages: vi.fn().mockResolvedValue({
        chunk: [
          {
            event_id: '$img',
            sender: '@alice:hs',
            origin_server_ts: 1000,
            type: 'm.room.message',
            content: { msgtype: 'm.image', body: 'dog.jpg', url: 'mxc://hs/a' },
          },
          {
            event_id: '$file',
            sender: '@alice:hs',
            origin_server_ts: 2000,
            type: 'm.room.message',
            content: { msgtype: 'm.file', body: 'report.pdf', url: 'mxc://hs/b' },
          },
        ],
        end: undefined,
      }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map(),
    })
    const page = await provider.getRoomHistory('!room:hs', {})
    const byId = new Map(page.messages.map((m) => [m.id, m]))
    expect(byId.get('$img')?.text).toBe('[image: dog.jpg]')
    expect(byId.get('$file')?.text).toBe('[file: report.pdf]')
  })

  it('renders agent prose sent as m.notice — ZNC025 §10 switches agent output to m.notice', async () => {
    const client = fakeClient({
      fetchRoomMessages: vi.fn().mockResolvedValue({
        chunk: [
          {
            event_id: '$e1',
            sender: '@architect:hs',
            origin_server_ts: 1000,
            type: 'm.room.message',
            content: { msgtype: 'm.notice', body: 'agent output' },
          },
        ],
        end: undefined,
      }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map([['@architect:hs', 'architect']]),
    })
    const page = await provider.getRoomHistory('!room:hs', {})
    expect(page.messages[0]?.text).toBe('agent output')
  })

  it('getRecentThreads keeps a thread rooted in an m.notice', async () => {
    const client = fakeClient({
      fetchRoomMessages: vi.fn().mockResolvedValue({
        chunk: [
          {
            event_id: '$root',
            sender: '@architect:hs',
            origin_server_ts: 1000,
            type: 'm.room.message',
            content: { msgtype: 'm.notice', body: 'agent thread root' },
          },
        ],
        end: undefined,
      }),
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@_zooid:hs',
      agentBots: new Map([['@architect:hs', 'architect']]),
    })
    const page = await provider.getRecentThreads('!room:hs', { limit: 50 })
    expect(page.threads.map((t) => t.id)).toEqual(['$root'])
    expect(page.threads[0]?.text).toBe('agent thread root')
  })
})

// The authorization boundary for context reads is the homeserver, not this
// class: every read is impersonated as the *agent's own* Matrix user, so a room
// or thread the agent isn't in fails at Matrix. Nothing asserted that, and a
// stale doc comment claimed the opposite (that asUserId was the AS bot, which
// can read every room) — so a refactor could have quietly swapped in the AS
// user and turned a homeserver-enforced boundary into an honour system.
describe('MatrixContextProvider — reads are impersonated as the agent', () => {
  const AGENT = '@dev.assistant:hs'

  function provider(overrides: Partial<MatrixClient>) {
    return new MatrixContextProvider({
      client: fakeClient(overrides),
      asUserId: AGENT,
      agentBots: new Map(),
    })
  }

  it('threads the agent user through every read, never a different user', async () => {
    const fetchRoomMessages = vi.fn().mockResolvedValue({ chunk: [], end: undefined })
    const getJoinedMembers = vi.fn().mockResolvedValue({ joined: {} })
    const fetchRoomName = vi.fn().mockResolvedValue('room')
    const fetchEvent = vi.fn().mockResolvedValue(null)
    const fetchThreadRelations = vi.fn().mockResolvedValue({ chunk: [], next_batch: undefined })
    const p = provider({
      fetchRoomMessages,
      getJoinedMembers,
      fetchRoomName,
      fetchEvent,
      fetchThreadRelations,
    } as unknown as Partial<MatrixClient>)

    await p.getRoomHistory('!room:hs', { limit: 10 })
    await p.getRecentThreads('!room:hs', { limit: 10 })
    await p.getThreadHistory('!room:hs', '$root', { limit: 10 })
    await p.getChannelMembers('!room:hs')
    await p.getRoomInfo('!room:hs')

    expect(fetchRoomMessages.mock.calls.every(([a]) => a.asUserId === AGENT)).toBe(true)
    expect(fetchThreadRelations).toHaveBeenCalledWith(expect.objectContaining({ asUserId: AGENT }))
    // These two take the user as a positional argument, not a field.
    expect(getJoinedMembers).toHaveBeenCalledWith('!room:hs', AGENT)
    expect(fetchRoomName).toHaveBeenCalledWith('!room:hs', AGENT)
    expect(fetchEvent).toHaveBeenCalledWith('!room:hs', '$root', AGENT)
  })

  // An agent naming a room it isn't in must fail loudly. Swallowing the error
  // and returning `{ messages: [] }` would read as "empty room" to the model —
  // indistinguishable from a real empty room, and it would hide the refusal.
  it('propagates a homeserver refusal instead of returning an empty page', async () => {
    const forbidden = new Error('fetchRoomMessages(!private:hs) failed: 403')
    const p = provider({
      fetchRoomMessages: vi.fn().mockRejectedValue(forbidden),
    } as unknown as Partial<MatrixClient>)

    await expect(p.getRoomHistory('!private:hs', { limit: 10 })).rejects.toThrow('403')
  })

  it('propagates a refusal on the thread path too', async () => {
    const p = provider({
      fetchEvent: vi.fn().mockResolvedValue(null),
      fetchThreadRelations: vi
        .fn()
        .mockRejectedValue(new Error('fetchThreadRelations($x) failed: 403')),
    } as unknown as Partial<MatrixClient>)

    await expect(p.getThreadHistory('!private:hs', '$x', { limit: 10 })).rejects.toThrow('403')
  })
})

describe('sendAttachment', () => {
  function setup(opts: { agentPath?: string; omit?: 'media' | 'workspace'; client?: object } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'zooid-send-att-'))
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ event_id: '$m' })
      .mockResolvedValue({ event_id: '$c' })
    const sendCustomEvent = vi.fn().mockResolvedValue({ event_id: '$err' })
    const upload = vi.fn().mockResolvedValue({ content_uri: 'mxc://hs/abc' })
    const client = fakeClient({
      sendMessage,
      sendCustomEvent,
      ...opts.client,
    } as unknown as Partial<MatrixClient>)
    const provider = new MatrixContextProvider({
      client,
      asUserId: '@architect:hs',
      agentBots: new Map([['@architect:hs', 'architect']]),
      ...(opts.omit === 'media' ? {} : { media: { upload, download: vi.fn() } }),
      ...(opts.omit === 'workspace'
        ? {}
        : { workspace: {
            hostDir: dir,
            agentPath: opts.agentPath ?? dir,
            confined: opts.agentPath !== undefined,
          } }),
    })
    return { dir, provider, sendMessage, sendCustomEvent, upload }
  }
  const send = (
    p: MatrixContextProvider,
    input: { path: string; name?: string; caption?: string },
  ) => p.sendAttachment!('!r:hs', '$root', input)

  function expectErrorEvent(sendCustomEvent: ReturnType<typeof vi.fn>) {
    expect(sendCustomEvent).toHaveBeenCalledTimes(1)
    const arg = sendCustomEvent.mock.calls[0][0]
    expect(arg).toMatchObject({
      roomId: '!r:hs',
      asUserId: '@architect:hs',
      eventType: 'dev.zooid.error',
      content: {
        code: 'attachment_failed',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    })
  }

  it('sends a small png as a threaded m.image', async () => {
    const { dir, provider, sendMessage, upload } = setup()
    const bytes = Buffer.alloc(100, 7)
    writeFileSync(join(dir, 'shot.png'), bytes)
    const result = await send(provider, { path: 'shot.png' })
    expect(upload).toHaveBeenCalledWith({
      data: bytes,
      contentType: 'image/png',
      filename: 'shot.png',
      asUserId: '@architect:hs',
    })
    expect(sendMessage).toHaveBeenCalledWith({
      roomId: '!r:hs',
      asUserId: '@architect:hs',
      threadRoot: '$root',
      content: {
        msgtype: 'm.image',
        body: 'shot.png',
        filename: 'shot.png',
        url: 'mxc://hs/abc',
        info: { mimetype: 'image/png', size: 100 },
      },
    })
    expect(result).toEqual({ event_id: '$m', mxc_uri: 'mxc://hs/abc' })
  })

  it('sends an oversized png as m.file', async () => {
    const { dir, provider, sendMessage } = setup()
    writeFileSync(join(dir, 'big.png'), Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 1))
    await send(provider, { path: 'big.png' })
    const content = sendMessage.mock.calls[0][0].content
    expect(content.msgtype).toBe('m.file')
    expect(content.info.mimetype).toBe('image/png')
  })

  it.each([
    ['r.pdf', 'application/pdf'],
    ['data.bin', 'application/octet-stream'],
  ])('sends %s as m.file with %s', async (file, mimetype) => {
    const { dir, provider, sendMessage } = setup()
    writeFileSync(join(dir, file), 'x')
    await send(provider, { path: file })
    const content = sendMessage.mock.calls[0][0].content
    expect(content.msgtype).toBe('m.file')
    expect(content.info.mimetype).toBe(mimetype)
  })

  it('lets name override the filename and mimetype', async () => {
    const { dir, provider, sendMessage } = setup()
    writeFileSync(join(dir, 'tmp123'), 'a,b')
    await send(provider, { path: 'tmp123', name: 'report.csv' })
    const content = sendMessage.mock.calls[0][0].content
    expect(content).toMatchObject({
      body: 'report.csv',
      filename: 'report.csv',
      info: { mimetype: 'text/csv' },
    })
  })

  it('posts the caption as a threaded notice after the media event', async () => {
    const { dir, provider, sendMessage } = setup()
    writeFileSync(join(dir, 'shot.png'), 'x')
    const result = await send(provider, { path: 'shot.png', caption: 'before/after' })
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage.mock.calls[1][0]).toEqual({
      roomId: '!r:hs',
      asUserId: '@architect:hs',
      threadRoot: '$root',
      content: { msgtype: 'm.notice', body: 'before/after' },
    })
    expect(result.event_id).toBe('$m')
  })

  it('skips a blank caption', async () => {
    const { dir, provider, sendMessage } = setup()
    writeFileSync(join(dir, 'shot.png'), 'x')
    await send(provider, { path: 'shot.png', caption: '   ' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('reports a missing file in the thread and rejects', async () => {
    const { provider, upload, sendCustomEvent } = setup()
    await expect(send(provider, { path: 'nope.png' })).rejects.toThrow(
      /^attachment_failed: cannot read nope\.png/,
    )
    expect(upload).not.toHaveBeenCalled()
    expectErrorEvent(sendCustomEvent)
  })

  it('rejects a directory', async () => {
    const { provider, sendCustomEvent } = setup()
    await expect(send(provider, { path: '.' })).rejects.toThrow('attachment_failed: not a file: .')
    expectErrorEvent(sendCustomEvent)
  })

  it('rejects a file over the download cap without uploading', async () => {
    const { dir, provider, upload } = setup()
    const f = join(dir, 'huge.bin')
    writeFileSync(f, '')
    truncateSync(f, MAX_DOWNLOAD_BYTES + 1)
    await expect(send(provider, { path: 'huge.bin' })).rejects.toThrow(
      'attachment_failed: file too large: 33554433 > 33554432',
    )
    expect(upload).not.toHaveBeenCalled()
  })

  it('refuses a container path outside the workspace', async () => {
    const { provider, upload, sendCustomEvent } = setup({ agentPath: '/workspace' })
    await expect(send(provider, { path: '/etc/passwd' })).rejects.toThrow(
      /attachment_failed: \/etc\/passwd is outside \/workspace/,
    )
    expect(upload).not.toHaveBeenCalled()
    expectErrorEvent(sendCustomEvent)
  })

  it('surfaces an upload failure and sends no media event', async () => {
    const { dir, provider, upload, sendMessage, sendCustomEvent } = setup()
    writeFileSync(join(dir, 'a.png'), 'x')
    upload.mockRejectedValue(new Error('media upload failed: 413'))
    await expect(send(provider, { path: 'a.png' })).rejects.toThrow(
      'attachment_failed: media upload failed: 413',
    )
    expect(sendMessage).not.toHaveBeenCalled()
    expectErrorEvent(sendCustomEvent)
  })

  it('names the sent attachment when the caption fails', async () => {
    const { dir, provider, sendMessage, sendCustomEvent } = setup()
    writeFileSync(join(dir, 'a.png'), 'x')
    sendMessage.mockReset()
    sendMessage.mockResolvedValueOnce({ event_id: '$m' }).mockRejectedValueOnce(new Error('boom'))
    await expect(send(provider, { path: 'a.png', caption: 'hi' })).rejects.toThrow(
      'attachment_failed: caption failed after attachment $m was sent: boom',
    )
    expectErrorEvent(sendCustomEvent)
  })

  it('still rejects with the attachment error when the error event fails too', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { provider, sendCustomEvent } = setup()
    sendCustomEvent.mockRejectedValue(new Error('event down'))
    await expect(send(provider, { path: 'nope.png' })).rejects.toThrow(
      /^attachment_failed: cannot read/,
    )
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it.each(['media', 'workspace'] as const)('fails cleanly without %s', async (omit) => {
    const { provider } = setup({ omit })
    await expect(send(provider, { path: 'a.png' })).rejects.toThrow(/^attachment_failed: /)
  })
})
