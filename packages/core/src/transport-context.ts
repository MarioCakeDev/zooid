export interface HistoryOptions {
  /** Max messages to return. Default 50, max 200 (enforced by the MCP server). */
  limit?: number
  /** Pagination cursor — opaque to the agent. Provider-defined shape. */
  before?: string
}

export interface Message {
  id: string
  sender: string
  text: string
  timestamp: string
  is_agent: boolean
  agent_name?: string
  /**
   * Thread root event id when this message belongs to a thread. Absent for
   * top-level messages. Lets agents group messages by thread or drill into
   * a specific thread root.
   */
  thread_id?: string
}

export interface Member {
  id: string
  name: string
  is_agent: boolean
  agent_name?: string
}

/** Renamed from ChannelInfo — "channel" is not a Matrix primitive ([[ZOD084]]). */
export interface RoomInfo {
  id: string
  name: string
  transport: 'http' | 'matrix'
}

export interface SendMessageInput {
  room: string
  thread_id?: string
  text: string
}

export interface SendMessageResult {
  event_id: string
  thread_id?: string
  /**
   * Set when the message was delivered, but not exactly as requested — e.g. a
   * `thread_id` that lives in a different room, so the reply was posted
   * top-level in the requested room instead of failing with a bare 400. The
   * send itself still succeeded; `event_id` is the message that landed.
   */
  warning?: string
}

export interface SendAttachmentInput {
  /** As the agent sees it. Relative paths resolve against the agent's workspace. */
  path: string
  /** Display filename. Default: basename of `path`. */
  name?: string
  /** Sent as a threaded m.notice right after the media event. Empty/absent = none. */
  caption?: string
}

export interface SendAttachmentResult {
  /** The media event, not the caption. */
  event_id: string
  mxc_uri: string
}

export interface HistoryPage {
  messages: Message[]
  next_before?: string
  has_more: boolean
}

/**
 * A top-level entry in a room — either a standalone message or a thread
 * root. Lets the agent scan a room without thread-reply noise. Drill into
 * a thread with `getThreadHistory(thread_id)` where `thread_id` is this
 * entry's `id`.
 */
export interface ThreadOverview {
  id: string
  sender: string
  text: string
  timestamp: string
  is_agent: boolean
  agent_name?: string
  /** Number of replies in the thread under this entry. 0 = no replies yet. */
  reply_count: number
  /**
   * ISO 8601 of the latest activity in the thread (latest reply, or this
   * entry's own timestamp when there are no replies). Useful for sorting.
   */
  last_activity_at: string
}

export interface ThreadOverviewPage {
  threads: ThreadOverview[]
  next_before?: string
  has_more: boolean
}

/**
 * Read-only conversation-context surface for a single transport.
 * Implemented per-transport when the transport owns (or fronts) durable
 * conversation context. Transports that don't (e.g. current HTTP) return
 * `null` from `Transport.getContextProvider()`.
 *
 * Lets agents navigate a room the way a human does:
 *   - `getRoomHistory`     — every message chronologically
 *   - `getRecentThreads`   — top-level entries only (scan-the-room view)
 *   - `getThreadHistory`   — drill into one specific thread
 */
export interface TransportContextProvider {
  getRoomHistory(channelId: string, opts: HistoryOptions): Promise<HistoryPage>
  getRecentThreads(channelId: string, opts: HistoryOptions): Promise<ThreadOverviewPage>
  getThreadHistory(
    channelId: string,
    threadId: string,
    opts: HistoryOptions,
  ): Promise<HistoryPage>
  getChannelMembers(channelId: string): Promise<Member[]>
  /** Renamed from getChannelInfo. */
  getRoomInfo(channelId: string): Promise<RoomInfo>
  /** Rooms this agent is bound to. Targets for sendMessage. */
  getRooms(): Promise<RoomInfo[]>
  /**
   * Resolve an agent-supplied room selector (canonical ID or configured alias)
   * against this agent's own bindings, locally: no transport read. Returns
   * the canonical room ID, or undefined when the agent is not in that room.
   * Absent = the provider cannot name rooms, so an explicit-room read is
   * refused ([[ZOD084]]).
   */
  resolveRoom?(selector: string): string | undefined
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>
  /**
   * Post a file to the given thread as the agent. Optional: absent = the
   * transport cannot send attachments ([[ZOD068]]).
   */
  sendAttachment?(
    channelId: string,
    threadId: string,
    input: SendAttachmentInput,
  ): Promise<SendAttachmentResult>
}
