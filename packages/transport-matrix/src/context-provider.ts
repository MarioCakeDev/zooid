import type {
  TransportContextProvider,
  HistoryOptions,
  HistoryPage,
  Member,
  RoomInfo,
  SendMessageInput,
  SendMessageResult,
  SendAttachmentInput,
  SendAttachmentResult,
  Message,
  ThreadOverview,
  ThreadOverviewPage,
} from '@zooid/core'
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { MatrixClient } from './matrix-client.js'
import type { MediaClientLike } from './transport.js'
import { INLINE_IMAGE_MIMES, MAX_DOWNLOAD_BYTES, MAX_INLINE_IMAGE_BYTES } from './media-client.js'
import { resolveAttachmentPath } from './attachment-path.js'
import { mimeFromFilename } from './mime.js'
import { toErrorBody } from './event-encoders.js'
import type { RoomBinding } from '@zooid/core'

interface MatrixMessageEvent {
  event_id: string
  sender: string
  origin_server_ts: number
  type: string
  content?: {
    msgtype?: string
    body?: string
    'm.relates_to'?: { rel_type?: string; event_id?: string }
  }
  unsigned?: {
    'm.relations'?: {
      'm.thread'?: {
        count?: number
        latest_event?: { origin_server_ts?: number }
      }
    }
  }
}

export interface MatrixContextProviderOpts {
  client: MatrixClient
  /**
   * The **agent's own** Matrix user (`@{workstation}.{name}:server`), which
   * every read is impersonated as via `?user_id=`. Not the AS bot: that would
   * read every room on the homeserver and make this class the only thing
   * standing between an agent and someone else's conversation.
   *
   * This is load-bearing. It is what makes the homeserver — not our own
   * bookkeeping — the authorization boundary for context reads, so a room or
   * thread the agent is not in fails at Matrix with 403/404. Anything that
   * widens who can name a room (a CLI, a new tool parameter) is safe only
   * while this holds.
   */
  asUserId: string
  /** Map of Matrix user IDs → agent names, for is_agent / agent_name flags. */
  agentBots: Map<string, string>
  /**
   * This agent's own room bindings — the live array `BotPool.bootstrap`
   * rewrites `.alias` on in place, so reads through this field after
   * bootstrap see canonical room IDs. Backs `getRooms()` and the
   * `sendMessage()` authorization check. Absent/empty = no rooms known
   * (context providers built before this field existed, or in tests that
   * don't exercise either method).
   */
  rooms?: RoomBinding[]
  /** Uploads as asUserId. Absent = sendAttachment throws attachment_failed. */
  media?: MediaClientLike
  /**
   * Host workdir, the prefix the agent sees it at, and whether the agent is
   * confined to it (container runtimes). Absent = sendAttachment throws attachment_failed.
   */
  workspace?: { hostDir: string; agentPath: string; confined: boolean }
}

/**
 * True when the homeserver refused a message because its `m.relates_to` thread
 * relation points at a root event in another room. Synapse/Tuwunel answer this
 * with `400 M_INVALID_PARAM` and the body "Relations must be in the same room".
 * Match the phrase, not the errcode — `M_INVALID_PARAM` covers many unrelated
 * 400s, and treating those as a relation mismatch would silently drop a valid
 * thread instead of surfacing the real error.
 */
function isRelationRoomMismatch(err: unknown): boolean {
  const e = err as { status?: number; message?: string }
  return e?.status === 400 && /relations must be in the same room/i.test(e.message ?? '')
}

function topLevelFallback(rootId: string, roomId: string): string {
  return `thread ${rootId} is not in ${roomId}; posted top-level instead`
}

/** Events fetched per round when collecting recent threads. */
const RECENT_THREADS_BATCH = 50
/** Max /messages rounds per getRecentThreads call (peeks not counted). */
const RECENT_THREADS_MAX_ROUNDS = 5

/** Index of the nth non-null item (1-based n), or -1 if there are fewer. */
function indexOfNth<T>(items: Array<T | null>, n: number): number {
  let seen = 0
  for (let i = 0; i < items.length; i++) {
    if (items[i] !== null && ++seen === n) return i
  }
  return -1
}

export class MatrixContextProvider implements TransportContextProvider {
  /**
   * Thread root event id → the room it lives in. A thread belongs to exactly
   * one room, so a positive hit lets `sendMessage` reject a mismatched target
   * room without a probe. Misses (`threadRoomMisses`) are cached too: an event
   * id is immutable, so "root not in room X" cannot become true later.
   */
  private readonly threadRooms = new Map<string, string>()
  private readonly threadRoomMisses = new Set<string>()

  constructor(private readonly opts: MatrixContextProviderOpts) {}

  async getRoomHistory(channelId: string, hopts: HistoryOptions): Promise<HistoryPage> {
    // Server-side filter: only `m.room.message` events. Without this we'd
    // burn the page budget on reactions, `dev.zooid.*` custom events, typing
    // notifications, etc., and routinely return empty pages with a stale
    // `has_more` cursor.
    const filter = { types: ['m.room.message'] }
    const { chunk, end } = await this.opts.client.fetchRoomMessages({
      roomId: channelId,
      asUserId: this.opts.asUserId,
      limit: hopts.limit,
      from: hopts.before,
      filter,
    })
    const messages: Message[] = []
    for (let i = chunk.length - 1; i >= 0; i--) {
      const ev = chunk[i] as unknown as MatrixMessageEvent
      const msg = this.toMessage(ev)
      if (msg) messages.push(msg)
    }
    const hasMore = await this.hasMessagesPast(channelId, end, filter)
    return {
      messages,
      next_before: hasMore ? end : undefined,
      has_more: hasMore,
    }
  }

  async getRecentThreads(
    channelId: string,
    hopts: HistoryOptions,
  ): Promise<ThreadOverviewPage> {
    // Server-side filter: `m.room.message` only, and ask to exclude thread
    // replies (`not_rel_types: ['m.thread']`). Tuwunel honors `types` but
    // ignores `not_rel_types` (zooid-ai/zooid#123), so replies still arrive
    // and are dropped by toThreadOverview(). A page of `limit` events can
    // then hold few or no entries. Instead, fetch in batches and keep going
    // until `limit` entries are collected, history runs out, or the round
    // budget is spent.
    const filter = { types: ['m.room.message'], not_rel_types: ['m.thread'] }
    const limit = hopts.limit ?? 50
    const threads: ThreadOverview[] = []
    let cursor = hopts.before
    for (let round = 0; round < RECENT_THREADS_MAX_ROUNDS; round++) {
      const remaining = limit - threads.length
      const page = await this.opts.client.fetchRoomMessages({
        roomId: channelId,
        asUserId: this.opts.asUserId,
        limit: Math.max(remaining, RECENT_THREADS_BATCH),
        from: cursor,
        filter,
      })
      // /messages returns newest-first; keep that order for the overview.
      const entries = (page.chunk as unknown as MatrixMessageEvent[]).map((ev) =>
        this.toThreadOverview(ev),
      )
      const cut = indexOfNth(entries, remaining)
      if (cut !== -1) {
        // The batch holds more entries than we need. A Matrix cursor can't
        // point inside a page, so returning the first `remaining` entries
        // with `page.end` would skip the rest. Re-request exactly the events
        // through the last entry kept so `end` lands right after it.
        let end = page.end
        let kept = entries.slice(0, cut + 1)
        if (cut < entries.length - 1) {
          const exact = await this.opts.client.fetchRoomMessages({
            roomId: channelId,
            asUserId: this.opts.asUserId,
            limit: cut + 1,
            from: cursor,
            filter,
          })
          end = exact.end
          kept = (exact.chunk as unknown as MatrixMessageEvent[]).map((ev) =>
            this.toThreadOverview(ev),
          )
        }
        for (const t of kept) if (t) threads.push(t)
        const hasMore = await this.hasMessagesPast(channelId, end, filter)
        return { threads, next_before: hasMore ? end : undefined, has_more: hasMore }
      }
      for (const t of entries) if (t) threads.push(t)
      // An empty batch or a missing cursor means history is exhausted. A
      // non-empty batch doesn't prove the opposite (Tuwunel returns `end` on
      // the oldest page), but the next round's fetch settles it.
      if (page.chunk.length === 0 || page.end === undefined) {
        return { threads, next_before: undefined, has_more: false }
      }
      cursor = page.end
    }
    // Round budget spent: return what we have and let the caller page on.
    const hasMore = await this.hasMessagesPast(channelId, cursor, filter)
    return { threads, next_before: hasMore ? cursor : undefined, has_more: hasMore }
  }

  /** A top-level entry or thread root for the overview; null for anything else. */
  private toThreadOverview(ev: MatrixMessageEvent): ThreadOverview | null {
    if (ev.type !== 'm.room.message') return null
    // m.notice: agent prose sends as m.notice so
    // .m.rule.suppress_notices silences the chunk storm server-side
    // (ZNC025 §10) — a thread root sent by an agent must still surface here.
    if (
      (ev.content?.msgtype !== 'm.text' && ev.content?.msgtype !== 'm.notice') ||
      typeof ev.content.body !== 'string'
    )
      return null
    const relatesTo = ev.content['m.relates_to']
    if (relatesTo?.rel_type === 'm.thread') return null // skip thread replies
    const agent = this.opts.agentBots.get(ev.sender)
    const bundled = ev.unsigned?.['m.relations']?.['m.thread']
    const replyCount = bundled?.count ?? 0
    const latestTs = bundled?.latest_event?.origin_server_ts ?? ev.origin_server_ts
    return {
      id: ev.event_id,
      sender: ev.sender,
      text: ev.content.body,
      timestamp: new Date(ev.origin_server_ts).toISOString(),
      is_agent: agent !== undefined,
      ...(agent !== undefined ? { agent_name: agent } : {}),
      reply_count: replyCount,
      last_activity_at: new Date(latestTs).toISOString(),
    }
  }

  /**
   * Whether `/messages` has anything older than the cursor `end`. Cursor
   * presence says nothing: Tuwunel returns a cursor even on an exhausted
   * page (zooid-ai/zooid#21, #111), and a short page proves nothing either
   * because the filter can thin a page while older events remain and the
   * homeserver may clamp `limit`. So peek one event past the cursor with the
   * same filter.
   */
  private async hasMessagesPast(
    channelId: string,
    end: string | undefined,
    filter: { types?: string[]; not_rel_types?: string[] },
  ): Promise<boolean> {
    if (end === undefined) return false
    const peek = await this.opts.client.fetchRoomMessages({
      roomId: channelId,
      asUserId: this.opts.asUserId,
      limit: 1,
      from: end,
      filter,
    })
    return peek.chunk.length > 0
  }

  async getThreadHistory(
    channelId: string,
    threadId: string,
    hopts: HistoryOptions,
  ): Promise<HistoryPage> {
    // Root event first (only on the first page when no pagination cursor).
    const messages: Message[] = []
    if (!hopts.before) {
      const root = (await this.opts.client.fetchEvent(
        channelId,
        threadId,
        this.opts.asUserId,
      )) as unknown as MatrixMessageEvent | null
      if (root) {
        const rootMsg = this.toMessage(root)
        if (rootMsg) messages.push({ ...rootMsg, thread_id: threadId })
      }
    }
    const { chunk, next_batch } = await this.opts.client.fetchThreadRelations({
      roomId: channelId,
      rootEventId: threadId,
      asUserId: this.opts.asUserId,
      limit: hopts.limit,
      from: hopts.before,
    })
    for (const ev of chunk as unknown as MatrixMessageEvent[]) {
      const reply = this.toMessage(ev)
      if (reply) messages.push({ ...reply, thread_id: threadId })
    }
    // Tuwunel returns `next_batch` even when the page is exhausted, so cursor
    // presence says nothing about whether messages remain (zooid-ai/zooid#21).
    // A short page doesn't prove exhaustion either: homeservers clamp `limit`
    // on their side. So whenever a cursor is present, peek one event past it.
    let hasMore = false
    if (next_batch !== undefined) {
      const peek = await this.opts.client.fetchThreadRelations({
        roomId: channelId,
        rootEventId: threadId,
        asUserId: this.opts.asUserId,
        limit: 1,
        from: next_batch,
      })
      hasMore = peek.chunk.length > 0
    }
    return {
      messages,
      next_before: hasMore ? next_batch : undefined,
      has_more: hasMore,
    }
  }

  private toMessage(ev: MatrixMessageEvent): Message | null {
    if (ev.type !== 'm.room.message') return null
    const msgtype = ev.content?.msgtype
    const body = ev.content?.body
    const agent = this.opts.agentBots.get(ev.sender)
    const relatesTo = ev.content?.['m.relates_to']
    const threadId =
      relatesTo?.rel_type === 'm.thread' && relatesTo.event_id ? relatesTo.event_id : undefined

    // Media events render as context placeholders
    if (msgtype === 'm.image' || msgtype === 'm.file' || msgtype === 'm.video' || msgtype === 'm.audio') {
      const kind = msgtype.slice(2) // 'image', 'file', 'video', 'audio'
      const name = typeof body === 'string' && body ? body : 'untitled'
      return {
        id: ev.event_id,
        sender: ev.sender,
        text: `[${kind}: ${name}]`,
        timestamp: new Date(ev.origin_server_ts).toISOString(),
        is_agent: agent !== undefined,
        ...(agent !== undefined ? { agent_name: agent } : {}),
        ...(threadId !== undefined ? { thread_id: threadId } : {}),
      }
    }

    // Agent prose sends as m.notice (ZNC025 §10); m.text is human prose.
    if ((msgtype !== 'm.text' && msgtype !== 'm.notice') || typeof body !== 'string') return null
    return {
      id: ev.event_id,
      sender: ev.sender,
      text: body,
      timestamp: new Date(ev.origin_server_ts).toISOString(),
      is_agent: agent !== undefined,
      ...(agent !== undefined ? { agent_name: agent } : {}),
      ...(threadId !== undefined ? { thread_id: threadId } : {}),
    }
  }

  async getChannelMembers(channelId: string): Promise<Member[]> {
    const { joined } = await this.opts.client.getJoinedMembers(channelId, this.opts.asUserId)
    return Object.entries(joined).map(([id, info]) => {
      const agent = this.opts.agentBots.get(id)
      return {
        id,
        name: info.display_name ?? id,
        is_agent: agent !== undefined,
        ...(agent !== undefined ? { agent_name: agent } : {}),
      }
    })
  }

  async getRoomInfo(channelId: string): Promise<RoomInfo> {
    const name = await this.opts.client.fetchRoomName(channelId, this.opts.asUserId)
    return {
      id: channelId,
      name: name ?? channelId,
      transport: 'matrix',
    }
  }

  async getRooms(): Promise<RoomInfo[]> {
    const rooms = this.opts.rooms ?? []
    return Promise.all(
      rooms.map(async (r) => {
        const name = await this.opts.client.fetchRoomName(r.alias, this.opts.asUserId)
        return { id: r.alias, name: name ?? r.alias, transport: 'matrix' as const }
      }),
    )
  }

  resolveRoom(selector: string): string | undefined {
    return resolveBoundRoom(this.opts.rooms ?? [], selector)
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const rooms = this.opts.rooms ?? []
    const roomId = await this.resolveRoomForDelivery(input.room)
    if (!roomId) {
      const bound = rooms.map((r) => r.alias).join(', ') || 'none'
      throw new Error(
        `not_in_room: this agent is not a member of ${input.room}. Rooms this agent is in: ${bound}`,
      )
    }

    const content = { msgtype: 'm.notice', body: input.text }
    const post = (threadRoot?: string) =>
      this.opts.client.sendMessage({
        roomId,
        asUserId: this.opts.asUserId,
        // m.notice, not m.text: agent prose sends as m.notice so
        // .m.rule.suppress_notices silences it server-side (ZNC025 §10).
        content,
        ...(threadRoot ? { threadRoot } : {}),
      })

    const threadRoot = input.thread_id
    if (!threadRoot) {
      const { event_id } = await post()
      return { event_id }
    }

    // A thread root lives in exactly one room; relating a message in a
    // different room to it is a hard 400. When the root is provably elsewhere,
    // drop the relation and post top-level so a stale/cross-room thread_id
    // degrades to a usable message instead of a bare homeserver error.
    const verdict = await this.threadRootVerdict(roomId, threadRoot)
    if (verdict === 'out') {
      const { event_id } = await post()
      return { event_id, warning: topLevelFallback(threadRoot, roomId) }
    }

    if (verdict === 'unknown') {
      // The probe failed, so we can't prove the mismatch up front. Attempt the
      // relation and let the homeserver arbitrate; on a room-grounds rejection,
      // remember the miss and retry top-level.
      try {
        const { event_id } = await post(threadRoot)
        this.threadRooms.set(threadRoot, roomId)
        return { event_id, thread_id: threadRoot }
      } catch (err) {
        if (!isRelationRoomMismatch(err)) throw err
        this.threadRoomMisses.add(missKey(roomId, threadRoot))
        const { event_id } = await post()
        return { event_id, warning: topLevelFallback(threadRoot, roomId) }
      }
    }

    const { event_id } = await post(threadRoot)
    this.threadRooms.set(threadRoot, roomId)
    return { event_id, thread_id: threadRoot }
  }

  /**
   * Fork-side resolver used for deliveries (`sendMessage`). Resolve a
   * caller-supplied room reference to a canonical room ID this agent is bound
   * to. Accepts the room ID, its alias (`#review` / `#review:server`), or its
   * display name (`review`) — the values an agent sees in `getRooms()`.
   * Anything not bound to this agent resolves to `undefined`, preserving the
   * membership check as the authorization gate. A directory/room-name lookup
   * failure propagates (it is not a membership verdict), and an ambiguous
   * display name throws rather than guessing.
   *
   * Upstream has a public, synchronous, homeserver-free `resolveRoom` on the
   * provider (used by `zooid_get_thread_history --room`); the fork keeps the
   * wider directory fallback for deliveries under its own name so the two
   * contracts do not collide.
   */
  private async resolveRoomForDelivery(input: string): Promise<string | undefined> {
    const rooms = this.opts.rooms ?? []
    // A binding rewritten by bootstrap keeps its configured alias in
    // `configuredAlias`, so try the local (homeserver-free) match first: the
    // canonical room id, the configured alias, or the bare `#localpart` the
    // config normalizer expanded. Anything else falls through to the
    // directory / display-name resolution below.
    const local = resolveBoundRoom(rooms, input)
    if (local) return local
    if (rooms.length === 0) return undefined
    // Room IDs have no alias or display name to match.
    if (input.startsWith('!')) return undefined

    const bare = input.replace(/^#/, '')
    const localpart = bare.split(':')[0]
    if (!localpart) return undefined
    // Alias form: try the caller's server (if given) and this agent's own
    // homeserver, then re-check the resolved id against bound rooms. A
    // `resolveAlias` throw (401/403/5xx) is a real directory failure and must
    // surface as such — only `null` (404) means "no such alias".
    const server = this.opts.asUserId.split(':').slice(1).join(':')
    const aliases = new Set<string>([`#${localpart}:${server}`])
    if (bare.includes(':')) aliases.add(`#${bare}`)
    let sawResolvedAlias = false
    for (const alias of aliases) {
      const resolved = await this.opts.client.resolveAlias(alias)
      if (!resolved) continue
      sawResolvedAlias = true
      const bound = rooms.find((r) => r.alias === resolved)
      if (bound) return bound.alias
    }
    // An alias that resolved to a concrete room the agent is not bound to is a
    // membership refusal — never fall through to a name match, which could
    // silently deliver into a *different* local room that merely shares a name.
    if (sawResolvedAlias) return undefined

    // Display-name form (the `name` in getRooms()), matched case-insensitively
    // on the localpart (so `#handoffs:server` matches a room named "handoffs"
    // even without a directory alias). Ambiguity is a refusal, not a guess.
    const target = localpart.toLowerCase()
    const matches: string[] = []
    for (const r of rooms) {
      const name = await this.opts.client.fetchRoomName(r.alias, this.opts.asUserId)
      if (name?.toLowerCase() === target) matches.push(r.alias)
    }
    if (matches.length > 1) {
      throw new Error(
        `ambiguous_room: "${input}" matches ${matches.length} bound rooms ` +
          `(${matches.join(', ')}); pass a room id instead`,
      )
    }
    return matches[0]
  }

  /**
   * Whether `rootId` is an event in `roomId`. Memoizes both verdicts — an event
   * id is immutable, so a positive hit or a miss in a given room is permanent.
   * `'unknown'` means the probe itself failed; the caller then lets the
   * homeserver arbitrate rather than guessing.
   */
  private async threadRootVerdict(
    roomId: string,
    rootId: string,
  ): Promise<'in' | 'out' | 'unknown'> {
    const known = this.threadRooms.get(rootId)
    if (known !== undefined) return known === roomId ? 'in' : 'out'
    if (this.threadRoomMisses.has(missKey(roomId, rootId))) return 'out'
    try {
      const root = await this.opts.client.fetchEvent(roomId, rootId, this.opts.asUserId)
      if (root) {
        this.threadRooms.set(rootId, roomId)
        return 'in'
      }
      this.threadRoomMisses.add(missKey(roomId, rootId))
      return 'out'
    } catch {
      return 'unknown'
    }
  }

  async sendAttachment(
    channelId: string,
    threadId: string,
    input: SendAttachmentInput,
  ): Promise<SendAttachmentResult> {
    const { client, asUserId, media, workspace } = this.opts
    let mediaEventId: string | undefined
    try {
      if (!media) throw new Error('this agent has no media client')
      if (!workspace) throw new Error('this agent has no workspace to attach from')

      const hostPath = resolveAttachmentPath({ path: input.path, ...workspace })
      let info
      try {
        info = await stat(hostPath)
      } catch (err) {
        throw new Error(`cannot read ${input.path}: ${errMessage(err)}`)
      }
      if (!info.isFile()) throw new Error(`not a file: ${input.path}`)
      if (info.size > MAX_DOWNLOAD_BYTES) {
        throw new Error(`file too large: ${info.size} > ${MAX_DOWNLOAD_BYTES}`)
      }
      let data: Buffer
      try {
        data = await readFile(hostPath)
      } catch (err) {
        throw new Error(`cannot read ${input.path}: ${errMessage(err)}`)
      }

      const name = input.name || basename(input.path)
      let mimetype = mimeFromFilename(name)
      if (mimetype === 'application/octet-stream') mimetype = mimeFromFilename(input.path)
      const { content_uri } = await media.upload({
        data,
        contentType: mimetype,
        filename: name,
        asUserId,
      })
      const msgtype =
        INLINE_IMAGE_MIMES.includes(mimetype) && data.length <= MAX_INLINE_IMAGE_BYTES
          ? 'm.image'
          : 'm.file'
      const sent = await client.sendMessage({
        roomId: channelId,
        asUserId,
        threadRoot: threadId,
        content: {
          msgtype,
          body: name,
          filename: name,
          url: content_uri,
          info: { mimetype, size: data.length },
        },
      })
      mediaEventId = sent.event_id

      const caption = input.caption?.trim()
      if (caption) {
        try {
          await client.sendMessage({
            roomId: channelId,
            asUserId,
            threadRoot: threadId,
            content: { msgtype: 'm.notice', body: input.caption as string },
          })
        } catch (err) {
          throw new Error(
            `caption failed after attachment ${mediaEventId} was sent: ${errMessage(err)}`,
          )
        }
      }
      return { event_id: mediaEventId, mxc_uri: content_uri }
    } catch (err) {
      const reason = errMessage(err)
      await this.reportAttachmentError(channelId, threadId, reason)
      throw new Error(`attachment_failed: ${reason}`)
    }
  }

  /** Same shape as the transport's sendMediaError: visible in the thread, never throws. */
  private async reportAttachmentError(
    channelId: string,
    threadId: string,
    reason: string,
  ): Promise<void> {
    const { client, asUserId, agentBots } = this.opts
    try {
      await client.sendCustomEvent({
        roomId: channelId,
        asUserId,
        eventType: 'dev.zooid.error',
        content: toErrorBody(
          {
            kind: 'error' as const,
            agentId: agentBots.get(asUserId) ?? asUserId,
            sessionId: null,
            turnId: null,
            code: 'attachment_failed',
            message: reason,
            transient: false,
          },
          threadId,
        ),
      })
    } catch (e) {
      console.warn(`[matrix:${asUserId}] dev.zooid.error send failed:`, e)
    }
  }
}

function missKey(roomId: string, rootId: string): string {
  return `${roomId}\u0000${rootId}`
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Resolve an agent-supplied room selector against the agent's own bindings,
 * locally (ZOD084: no homeserver call). Matches the canonical room ID, the
 * configured alias, or a bare `#localpart` of a configured `#localpart:server`
 * alias. Returns the canonical ID, or undefined when nothing (or more than one
 * distinct room) matches.
 */
function resolveBoundRoom(rooms: RoomBinding[], selector: string): string | undefined {
  const exact = rooms.find((r) => r.alias === selector || r.configuredAlias === selector)
  if (exact) return exact.alias
  if (!selector.startsWith('#') || selector.includes(':')) return undefined
  const hits = new Set(
    rooms.filter((r) => r.configuredAlias?.startsWith(`${selector}:`)).map((r) => r.alias),
  )
  return hits.size === 1 ? [...hits][0] : undefined
}
