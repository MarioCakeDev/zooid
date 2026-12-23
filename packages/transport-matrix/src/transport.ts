import {
  ElicitationUnsupportedError,
  type ElicitationResponse,
} from '@zooid/acp-client'
import {
  unsupportedSchemaReasons,
  validateElicitationContent,
  type ApprovalGate,
  type ElicitationCorrelator,
  type ElicitationResolution,
  type PendingElicitation,
} from '@zooid/core'
import {
  ElicitationEventType,
  parseElicitationResponse,
  toElicitationNoticeBody,
  toElicitationOutcomeBody,
  toElicitationRejectedBody,
  toElicitationRequestBody,
  toElicitationResolvedBody,
} from './elicitation-events.js'
import { Hono } from 'hono'
import { timingSafeEqual, randomUUID } from 'node:crypto'
import type {
  AcpRegistry,
  ApprovalCorrelator,
  RegisteredApproval,
  TaskActions,
  PendingInputRegistry,
  StartTaskResult,
  StartTaskSpec,
  ThreadCompletion,
  ThreadStartContent,
  HandoffInput,
  HandoffOutput,
} from '@zooid/core'
import { THREAD_RESULT_FIELD, THREAD_START_FIELD } from '@zooid/core'
import type { AgentEvent, ContentBlock } from '@zooid/acp-client'
import { MatrixClient } from './matrix-client.js'
import { BotPool } from './bot-pool.js'
import {
  route,
  isMediaMsgtype,
  isMirrorNotice,
  isReturnRoute,
  wouldCycleCallers,
  type AgentBinding,
  type ThreadState,
} from './router.js'
import { sessionKeyFor, composeHandoffKey } from './session-keys.js'
import { boundApprovalContent } from './approval-content.js'
import { MatrixApprovalGateController } from './approval-gate-matrix.js'
import { PendingReturns, type ReleasedReturn } from './pending-returns.js'
import { stripMention, extractMentions } from './mentions.js'
import { WorkforceDirectory } from './workforce-publisher.js'
import { buildHandoffContent, readHandoff, resolveHandoffTarget, type HandoffCandidate } from './handoff.js'
import {
  toToolCallBody,
  toUpdateBody,
  toPlanBody,
  toAvailableCommandsBody,
  toErrorBody,
  toTurnEndBody,
  toActivityNoticeBody,
  activityDetail,
  turnFinalBody,
  turnGroupBody,
  turnGroupHtml,
  turnMirrorNoticeContent,
  turnMirrorEditContent,
  toolParamsText,
  toolOutputText,
  toolEntryPath,
  toolCallDiff,
  DIFF_PARAM_KEYS,
  toolEntryMachine,
  toolSubjectParamKeys,
  toolCodeText,
  TURN_MIRROR_MARKER,
  threadCompletionContent,
  completionSummary,
  matrixEventPermalink,
  type TurnToolEntry,
} from './event-encoders.js'
import {
  APPROVE_REACTION,
  DENY_REACTION,
  decisionForCommand,
  isApprovalId,
  parseApprovalCommand,
  reactionCommand,
  type ApprovalCommand,
} from './approval-commands.js'
import {
  contentFromAnswer,
  isElicitationRequestId,
  parseElicitationCommand,
  reactionIndex,
  singleEnumField,
} from './elicitation-commands.js'
import { classify } from '@zooid/acp-client'
import { toMatrixHtml } from './markdown-to-matrix-html.js'
import { PendingMediaStore, type PendingMediaItem } from './pending-media.js'
import { MAX_INLINE_IMAGE_BYTES, INLINE_IMAGE_MIMES } from './media-client.js'
import { writeAttachment } from './attachments.js'
import { SyncLoop } from './sync-loop.js'
import { NO_PENDING_INPUT } from '@zooid/core'
import { TaskRegistry, MAX_OPEN_TASKS_PER_ROOM, type TaskJournal, type TaskRecord } from './task-registry.js'
import { InvocationRegistry } from './invocation-registry.js'
import { createTypingRegistry } from './typing-registry.js'
import { evaluateCompletion, type StopReason } from './task-completion.js'
import {
  buildAssignmentContent,
  checkDelegable,
  renderCompletionPrompt,
  renderInvocationReturn,
  renderAssigneeEnvelope,
  renderDelivery,
  renderHandoffReturn,
  renderHandoffDelivery,
} from './task-dispatch.js'

export interface MediaClientLike {
  download(input: {
    mxcUri: string
    asUserId: string
    maxBytes?: number
  }): Promise<{ data: Uint8Array; contentType: string }>
  upload(input: {
    data: Uint8Array
    contentType: string
    filename?: string
    asUserId: string
  }): Promise<{ content_uri: string }>
}

export interface CreateMatrixTransportOptions {
  agents: AcpRegistry
  approvals: ApprovalCorrelator
  client: MatrixClient
  bindings: AgentBinding[]
  hsToken: string
  /** Admin Matrix user ID. When set, BotPool.bootstrap invites this user into rooms it creates. */
  adminUserId?: string
  /**
   * Full MXIDs a trigger posts as (`triggers.<name>.as`). A trigger-stamped
   * root is never announced; these MXIDs are recorded explicitly because the
   * trigger bot (`@agent.cron`) is not in the agent roster.
   */
  triggerUserIds?: string[]
  /** Homeserver name used as the permalink `via`. Falls back to the room id's server. */
  serverName?: string
  /**
   * Optional destination for the thread completion notice: an alias, an alias
   * with server, a display name, or a room id. When set the notice is posted
   * here instead of the thread's room (the mention and permalink still refer to
   * the thread). Unset = post to the thread's room. Resolved once and cached;
   * a failed resolution falls back to the thread's room.
   */
  statusRoom?: string
  /** Post-turn drain: keep collecting trailing `agent_message_chunk`s until the
   *  buffer is quiet for this long before flushing. Defaults to `DRAIN_QUIET_MS`.
   *  Set to 0 to disable the drain (e.g. in tests). */
  drainQuietMs?: number
  /** Hard cap on the post-turn drain. Defaults to `DRAIN_MAX_MS`. */
  drainMaxMs?: number
  /**
   * Minimum gap between in-place `m.replace` edits to a turn's mirror line.
   * Intermediate tool/plan frames arriving inside the window are coalesced and
   * flushed once it elapses; the turn-end flush is always immediate. `0`
   * disables the throttle (every frame edits at once, as before) and is meant
   * for tests. Defaults to `MIRROR_EDIT_INTERVAL_MS`.
   */
  mirrorEditIntervalMs?: number
  /** Tighter cap on the post-turn drain while no chunk has arrived and nothing
   *  was flushed (a silent turn, or a stream that has not started). Defaults to
   *  `DRAIN_NO_STREAM_MS`; `drainMaxMs` still caps it. */
  drainNoStreamMs?: number
  /** Injected media client for downloading/uploading Matrix media. */
  media?: MediaClientLike
  /** Injected attachment writer (defaults to the real writeAttachment). */
  writeAttachmentFn?: typeof writeAttachment
  /** AS sender-bot MXID (@<sender_localpart>:<server>). Together with the agent
   *  bindings this forms the set of "our bot users" whose ad-hoc invites are
   *  declined. */
  botUserId?: string
  /**
   * Transport ingestion mode.
   * - `'appservice'` (default): Tuwunel pushes events to the HTTP transaction endpoint.
   * - `'client'`: daemon polls via impersonated `/sync` per agent (pull mode).
   */
  mode?: 'appservice' | 'client'
  /** Pull mode: load the persisted `since` cursor for an agent user ID. */
  loadSince?: (agentUserId: string) => string | null
  /** Pull mode: persist the `since` cursor after each sync poll. */
  saveSince?: (agentUserId: string, since: string) => void
  /** Durable lifecycle state; supplied by the daemon when it has a data directory. */
  taskJournal?: TaskJournal
  taskRunId?: string
  pendingInput?: PendingInputRegistry
  elicitations?: ElicitationCorrelator
  elicitationRetryDelayMs?: number
  /** Deferred-return fallback window. Defaults to `RETURN_GRACE_MS`. */
  returnGraceMs?: number
  /** Optional daemon-side approval gate (SSH broker prompts/receipts/revoke). */
  approvalGate?: ApprovalGate
  /** Fallback for a hold on a callee on another workstation ([[ZOD092]] §5). Defaults to `REMOTE_RETURN_GRACE_MS`. */
  remoteReturnGraceMs?: number
}

interface SessionContext {
  agent: AgentBinding
  roomId: string
  /** Always set — every session is thread-scoped via agent-promotion. */
  threadRoot: string
  /** This turn's session key ([[ZOD071]] arc, or the thread-level key). */
  sessionKey: string
}

interface TurnInput {
  roomId: string
  threadRoot: string
  sessionKey: string
  promptText?: string
  event?: MatrixEvent
  /**
   * Set only on the root turn of a task thread, for the assignee. Wraps the
   * computed promptText with `renderAssigneeEnvelope` in runTurn — later
   * turns in the same thread carry no envelope.
   */
  taskEnvelope?: { parentAgent: string }
}

interface MatrixEvent {
  type?: string
  event_id?: string
  origin_server_ts?: number
  room_id?: string
  sender?: string
  /** Present on state events (m.room.member → the affected user). */
  state_key?: string
  content?: Record<string, unknown> & {
    msgtype?: string
    body?: string
    membership?: string
    'm.relates_to'?: { rel_type?: string; event_id?: string }
  }
}

const STARTUP_GRACE_MS = 5_000

/**
 * Fallback for a held return whose callee turn this process cannot account
 * for: a restart mid-turn, a lost `dev.zooid.turn.end`, someone posting as
 * the agent's user. Never a deadline on a running turn ([[ZOD088]]).
 */
const RETURN_GRACE_MS = 90_000

/**
 * A remote callee's running turn is invisible here; one long tool call emits a
 * single tool_call. The window exists only for a remote daemon that died
 * mid-turn ([[ZOD092]] §5). A human interrupt releases immediately.
 */
const REMOTE_RETURN_GRACE_MS = 30 * 60_000

/** Sender-attributable liveness that re-arms a timed return ([[ZOD088]]). */
const ACTIVITY_EVENTS = new Set(['dev.zooid.tool_call', 'dev.zooid.tool_call_update', 'dev.zooid.plan'])

interface MediaBlocksResult {
  blocks: ContentBlock[]
  pathLines: string[]
}

async function buildMediaBlocks(
  items: PendingMediaItem[],
  opts: {
    agent: AgentBinding
    media: MediaClientLike | undefined
    writeAttachmentFn: typeof writeAttachment
    onError: (item: PendingMediaItem, err: unknown) => void
  },
): Promise<MediaBlocksResult> {
  const blocks: ContentBlock[] = []
  const pathLines: string[] = []

  if (!opts.media || items.length === 0) return { blocks, pathLines }

  for (const item of items) {
    try {
      const isInlineCandidate =
        item.msgtype === 'm.image' &&
        INLINE_IMAGE_MIMES.includes(item.info?.mimetype ?? '') &&
        (item.info?.size === undefined || item.info.size <= MAX_INLINE_IMAGE_BYTES)

      if (isInlineCandidate) {
        const { data, contentType } = await opts.media.download({
          mxcUri: item.url,
          asUserId: opts.agent.userId,
        })
        // Double-check actual size (info can lie)
        if (data.byteLength <= MAX_INLINE_IMAGE_BYTES) {
          blocks.push({
            type: 'image',
            data: Buffer.from(data).toString('base64'),
            mimeType: contentType,
          })
          continue
        }
        // Actual size exceeded cap — fall through to file route with the already-downloaded bytes
        if (opts.agent.workspaceDir) {
          const paths = opts.writeAttachmentFn({
            workspaceDir: opts.agent.workspaceDir,
            agentWorkspacePath: opts.agent.agentWorkspacePath ?? opts.agent.workspaceDir,
            eventId: item.eventId,
            filename: item.filename ?? item.body,
            data,
          })
          blocks.push({
            type: 'resource_link',
            uri: `file://${paths.agentPath}`,
            name: item.filename ?? item.body,
          })
          pathLines.push(`Attached file: ${paths.agentPath}`)
        }
      } else {
        // File route (m.file, m.video, m.audio, or oversized image)
        if (!opts.agent.workspaceDir) continue
        const { data } = await opts.media.download({
          mxcUri: item.url,
          asUserId: opts.agent.userId,
        })
        const paths = opts.writeAttachmentFn({
          workspaceDir: opts.agent.workspaceDir,
          agentWorkspacePath: opts.agent.agentWorkspacePath ?? opts.agent.workspaceDir,
          eventId: item.eventId,
          filename: item.filename ?? item.body,
          data,
        })
        blocks.push({
          type: 'resource_link',
          uri: `file://${paths.agentPath}`,
          name: item.filename ?? item.body,
          mimeType: item.info?.mimetype,
          size: item.info?.size,
        })
        pathLines.push(`Attached file: ${paths.agentPath}`)
      }
    } catch (err) {
      opts.onError(item, err)
    }
  }

  return { blocks, pathLines }
}

/**
 * Emit the stock-client mirror for an activity event, if it has one. Returns
 * the notice's event id (for approval correlation) or undefined. Best-effort:
 * a failed mirror never breaks the custom-event path.
 */
async function sendMirrorNotice(
  client: MatrixClient,
  input: {
    roomId: string
    asUserId: string
    threadRoot: string
    eventType: string
    content: Record<string, unknown>
    /** Agent display name, used to name the actor in an approval notice. */
    agentName?: string
  },
): Promise<string | undefined> {
  const body = toActivityNoticeBody(input.eventType, input.content, input.agentName)
  if (!body) return undefined
  try {
    const { event_id } = await client.sendMessage({
      roomId: input.roomId,
      asUserId: input.asUserId,
      threadRoot: input.threadRoot,
      // Marked as the display mirror even though it is a standalone notice: it
      // echoes an error body / approval tool title verbatim, which can quote an
      // `@agent`. `route()` must not treat that as a fresh mention.
      // The approval prompt is a real message, not a notice: m.notice is
      // silenced by .m.rule.suppress_notices, so the 🔐 prompt would never
      // reach a stock Element. Everything else the daemon mirrors stays
      // m.notice.
      content: {
        msgtype: input.eventType === 'dev.zooid.approval_request' ? 'm.text' : 'm.notice',
        body,
        [TURN_MIRROR_MARKER]: true,
      },
    })
    return event_id
  } catch (err) {
    console.warn(`[matrix] mirror notice for ${input.eventType} failed:`, err)
    return undefined
  }
}

async function sendMediaError(
  ctx: { agent: AgentBinding; roomId: string; threadRoot: string },
  _err: unknown,
  message: string,
  client: MatrixClient,
): Promise<void> {
  const content = toErrorBody(
    {
      kind: 'error' as const,
      agentId: ctx.agent.name,
      sessionId: null,
      turnId: null,
      code: 'media_failed',
      message: message.slice(0, 250),
      transient: false,
    },
    ctx.threadRoot,
  )
  await client
    .sendCustomEvent({
      roomId: ctx.roomId,
      asUserId: ctx.agent.userId,
      eventType: 'dev.zooid.error',
      content,
    })
    .catch((e) => console.warn(`[matrix:${ctx.agent.name}] dev.zooid.error send failed:`, e))
  void sendMirrorNotice(client, {
    roomId: ctx.roomId,
    asUserId: ctx.agent.userId,
    threadRoot: ctx.threadRoot,
    eventType: 'dev.zooid.error',
    content,
  })
}
const SEEN_EVENT_CAP = 5_000

// ACP only guarantees that an agent flushes pending `session/update`
// notifications before the `session/prompt` response in the *cancellation*
// path; for a normal turn the ordering is unspecified. Some agents (e.g.
// opencode) emit trailing `agent_message_chunk`s a few ms after the stopReason
// response, so finalizing the moment `prompt()` resolves truncates the reply.
// After the turn resolves we wait for the buffer to stay unchanged for
// DRAIN_QUIET_MS (debounce — re-arms on each late chunk) before flushing,
// capped at DRAIN_MAX_MS so a misbehaving stream can't hang the turn.
const DRAIN_QUIET_MS = 300
// 30s upper bound on how long we wait after `session/prompt` resolves before
// flushing whatever we have (or declaring an empty turn). Set high because
// some agents — opencode especially — resolve the prompt promise *before*
// the agent_message_chunk stream starts, and the chunk burst can be 5–15s
// after that. The drain still short-circuits via DRAIN_QUIET_MS once any
// content has settled, so this cap only kicks in for genuinely-stuck turns.
const DRAIN_MAX_MS = 30_000
// Bound while nothing has arrived at all: no chunk buffered, nothing flushed.
// A genuinely silent turn (the agent returned end_turn and has nothing to say)
// looks identical to opencode's late start from here, so this must outlast the
// longest late start seen (15s, commit 4aab452) or it truncates real replies.
// 20s = that 15s plus 5s margin. Once any chunk lands, only DRAIN_MAX_MS applies.
const DRAIN_NO_STREAM_MS = 20_000

/**
 * Default ceiling on how often a turn's mirror line may be rewritten in place.
 * A busy turn emits a `tool_call`/`tool_call_update` burst (dozens of edits);
 * each was an `m.replace` and the rate tripped `M_LIMIT_EXCEEDED` on the
 * homeserver. Coalescing to one edit per window keeps the line live without the
 * flood. Terminal frames are exempt — see `finalizeTurnMirror`.
 */
const MIRROR_EDIT_INTERVAL_MS = 5_000

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function inboundThreadRoot(evt: MatrixEvent): string | undefined {
  const r = evt.content?.['m.relates_to']
  return r?.rel_type === 'm.thread' && r.event_id ? r.event_id : undefined
}

/**
 * A stock Matrix client cannot send the `dev.zooid.interrupt` custom event, so
 * the transport also accepts the command as prose: `/interrupt` or
 * `/interrupt@<agent>` (the mention form clients append when the room has
 * several agents), case-insensitively. Anchored so a sentence that merely
 * mentions the word (`please /interrupt`) stays ordinary prose.
 */
const INTERRUPT_COMMAND_RE = /^\/interrupt(?:@[^\s]+)?$/i

/**
 * Alternative interrupt trigger: a bare "stop" or "stopp" (surrounding
 * whitespace allowed), case-insensitively. Only the whole message counts, so
 * ordinary prose that merely contains the word ("please stop the build")
 * stays a prompt.
 */
const INTERRUPT_STOP_RE = /^\s*stopp?\s*$/i

function isInterruptTrigger(body: unknown): boolean {
  if (typeof body !== 'string') return false
  return INTERRUPT_COMMAND_RE.test(body.trim()) || INTERRUPT_STOP_RE.test(body)
}

export function createMatrixTransport(opts: CreateMatrixTransportOptions) {
  const {
    agents,
    approvals,
    client,
    bindings,
    hsToken,
    adminUserId,
    botUserId,
    mode = 'appservice',
  } = opts
  const triggerUserIds = new Set(opts.triggerUserIds ?? [])
  const serverNameOpt = opts.serverName
  const statusRoomOpt = opts.statusRoom?.trim() || undefined
  // alias/config-value → resolved room id (or null when unresolvable). Resolved
  // lazily once, so a turn never triggers a directory round-trip more than once.
  const statusRoomCache = new Map<string, string | null>()
  const drainQuietMs = opts.drainQuietMs ?? DRAIN_QUIET_MS
  const drainMaxMs = opts.drainMaxMs ?? DRAIN_MAX_MS
  const mirrorEditIntervalMs = opts.mirrorEditIntervalMs ?? MIRROR_EDIT_INTERVAL_MS
  const drainNoStreamMs = Math.min(opts.drainNoStreamMs ?? DRAIN_NO_STREAM_MS, drainMaxMs)
  const returnGraceMs = opts.returnGraceMs ?? RETURN_GRACE_MS
  const remoteReturnGraceMs = opts.remoteReturnGraceMs ?? REMOTE_RETURN_GRACE_MS
  const mediaClient = opts.media
  const writeAttachmentFn = opts.writeAttachmentFn ?? writeAttachment
  const pendingMedia = new PendingMediaStore()
  const pool = new BotPool(client, bindings)
  const ourBotUserIds = new Set<string>([
    ...(botUserId ? [botUserId] : []),
    ...bindings.map((b) => b.userId),
  ])
  const DECLINE_REASON =
    'Bots are placed in rooms only by the zooid daemon (workforce-as-code). ' +
    'Ad-hoc invites are declined — add the bot to the room in zooid.yaml.'
  const sessions = new Map<string, SessionContext>()
  const buffers = new Map<string, string>()
  // Last messageId seen per session's buffer. opencode streams each assistant
  // message under its own id with no delimiter chunk between them, so a change
  // here marks a message boundary we must break on.
  const bufferMessageIds = new Map<string, string>()
  // Per-session promise tail so out-of-band events (tool_call, plan, etc.)
  // serialize on the wire even though the ACP producer doesn't await us.
  const sendQueue = new Map<string, Promise<void>>()
  // Thread participation index: keyed by thread root event_id.
  const threadStates = new Map<string, ThreadState>()
  const taskRegistry = new TaskRegistry({ journal: opts.taskJournal, runId: opts.taskRunId })
  const interruptedTasks = taskRegistry.restore()
  const invocations = new InvocationRegistry()
  const pendingInput = opts.pendingInput ?? opts.elicitations ?? NO_PENDING_INPUT
  const bindingFor = (name: string) => bindings.find((b) => b.name === name)
  const approvalGateController = opts.approvalGate
    ? new MatrixApprovalGateController({ client, bindings, gate: opts.approvalGate })
    : undefined
  if (approvalGateController) approvalGateController.attach()
  const turnQueues = new Map<string, Promise<void>>()
  // Every workstation's agents, from the space's roster state events; the
  // router uses it to tell another daemon's agent from a human.
  const workforce = new WorkforceDirectory()
  /**
   * Ordinary-thread handoff returns, held until the callee's turn ends
   * leaving no open call ([[ZOD088]]). Delegated task threads never reach
   * this: [[ZOD072]] / [[ZOD079]] own their returns.
   */
  const returns = new PendingReturns({ graceMs: returnGraceMs, remoteGraceMs: remoteReturnGraceMs, onRelease: deliverReturn })

  // ── Element-compatible mirror + interactive approvals ───────────────────
  // Correlation for approvals answered from a stock Matrix client instead of a
  // `dev.zooid.approval_response` custom event. `approvalByEvent` maps the
  // event ids of the approval's custom event and its mirrored notice back to
  // the approval; `approvalMeta` maps the approval to where it lives so a
  // command can be scope-checked to the right room/thread and a confirmation
  // posted in the right place.
  interface ApprovalMeta {
    roomId: string
    threadRoot: string
    asUserId: string
  }
  const approvalByEvent = new Map<string, string>()
  const approvalMeta = new Map<string, ApprovalMeta>()

  function forgetApproval(approvalId: string): void {
    approvalMeta.delete(approvalId)
    for (const [eventId, id] of approvalByEvent) {
      if (id === approvalId) approvalByEvent.delete(eventId)
    }
  }

  // ── Element-compatible elicitation mirror + answer capture ──────────────
  // A human answers an ACP form from a stock Matrix client with a reply command
  // or a number-keycap reaction. `elicitationByEvent` maps the request's custom
  // event and its mirrored notice to the request; `elicitationMeta` holds where
  // the notice lives and what it says, so a command can be scope-checked and
  // the notice edited to show its outcome.
  interface ElicitationMeta {
    roomId: string
    threadRoot: string
    asUserId: string
    /** Original notice body, so an outcome/rejection edit keeps the question. */
    baseBody: string
    noticeEventId?: string
    /** Set only for a single-enum form, enabling number-keycap answers. */
    reaction?: { field: string; choices: string[] }
  }
  const elicitationByEvent = new Map<string, string>()
  const elicitationMeta = new Map<string, ElicitationMeta>()

  function forgetElicitation(requestId: string): void {
    elicitationMeta.delete(requestId)
    for (const [eventId, id] of elicitationByEvent) {
      if (id === requestId) elicitationByEvent.delete(eventId)
    }
  }

  function formatElicitationErrors(errors: Record<string, string>): string {
    return Object.entries(errors)
      .map(([key, msg]) => `${key}: ${msg}`)
      .join('; ')
  }

  /**
   * Send an outbound `dev.zooid.*` activity event and, when it has a mirror
   * (see `toActivityNoticeBody`), a threaded `m.notice` so stock Element
   * clients show it. The custom event is always sent — the Zooid client needs
   * it. Returns both event ids.
   */
  async function sendActivity(input: {
    roomId: string
    asUserId: string
    eventType: string
    content: Record<string, unknown>
    threadRoot: string
    /** Agent display name, forwarded to the mirror notice for approvals. */
    agentName?: string
  }): Promise<{ event_id: string; noticeEventId?: string }> {
    const { event_id } = await client.sendCustomEvent({
      roomId: input.roomId,
      asUserId: input.asUserId,
      eventType: input.eventType,
      content: input.content,
    })
    const noticeEventId = await sendMirrorNotice(client, input)
    return { event_id, noticeEventId }
  }

  // ── Interleaved mirror lines ─────────────────────────────────────────────
  // Every tool/plan activity since the previous prose message is grouped onto
  // ONE threaded notice: the line is created on the first activity after a prose
  // flush and edited in place (`m.replace`) as more tools run, so the timeline
  // reads prose → tool line → prose → tool line and the order of execution is
  // clear. A prose flush closes the group (`closeMirrorGroup`), so the next
  // activity starts a new line; a `tool_call_id` always edits its own line. On
  // turn end a final summary line (`✅ dev: done · N tools · M files`,
  // `⚠️ … failed`) closes the turn. `available_commands_update` is session
  // metadata and is not mirrored. The raw custom events still go out (visible
  // via Element's "show hidden events"). `approval_request` and `error` stay
  // standalone because they must be actionable. Each line is marked (see
  // `TURN_MIRROR_MARKER`) so the router guard drops it as a mention and the
  // Zooid web client can hide it.
  /** One editable line: its event id and the body currently applied to it. */
  interface MirrorLine {
    eventId: string
    lastBody: string
  }
  /**
   * One run of tool/plan activity: every tool call since the previous prose
   * message, rendered as a single line. Created on the first activity after a
   * prose message and edited in place as more tools run.
   */
  interface MirrorGroup extends MirrorLine {
    /** Tool entries first seen in this group, in order. */
    entries: TurnToolEntry[]
    /** `tool_call_id` → index in `entries`. */
    index: Map<string, number>
    /** Latest plan detail for this group, if any. */
    planDetail?: string
  }
  interface TurnMirrorState {
    /** The open group: tool/plan activity since the last prose message. */
    current?: MirrorGroup
    /** `tool_call_id` → the group it first appeared in (for later updates). */
    toolGroup: Map<string, MirrorGroup>
    /** Distinct tool_call_ids this turn (for the turn-end counts). */
    toolIds: Set<string>
    /** Distinct file paths touched this turn (from tool locations). */
    files: Set<string>
    /** True once any line has been posted; gates the turn-end summary. */
    createdAny: boolean
    finalized: boolean
    /** Wall-clock ms of the last in-place edit sent this turn (throttle clock). */
    lastEditAt?: number
    /** Desired edits coalesced while the throttle window is closed, by line. */
    pendingEdits: Map<MirrorGroup, PendingMirrorEdit>
    /** Timer that opens the next throttle window; undefined when none is armed. */
    editTimer?: ReturnType<typeof setTimeout>
  }
  /** A coalesced in-place edit waiting for the throttle window to elapse. */
  interface PendingMirrorEdit {
    ctx: SessionContext
    group: MirrorGroup
    body: string
    formattedBody?: string
  }
  const turnMirrors = new Map<string, TurnMirrorState>()

  /**
   * Close the open tool/plan group. Called whenever a prose message is flushed:
   * the next tool/plan activity starts a NEW line, so a gap between two prose
   * messages is exactly one line. The closed group is still tracked per tool so
   * a late `tool_call_update` edits its own line. Closing at a prose boundary
   * also releases any coalesced edit still queued for the group(s), so their
   * final frames land before the prose send `flushBuffer` chains next.
   */
  function closeMirrorGroup(sessionId: string): void {
    const state = turnMirrors.get(sessionId)
    if (state) state.current = undefined
    flushPendingMirrorEdits(sessionId)
  }

  function newMirrorGroup(): MirrorGroup {
    return { eventId: '', lastBody: '', entries: [], index: new Map() }
  }

  function nonEmptyString(v: unknown): string | undefined {
    return typeof v === 'string' && v.length > 0 ? v : undefined
  }

  function isMissingEventError(err: unknown): boolean {
    // The status is authoritative. The fallback must stay narrow: the thrown
    // message carries the homeserver body, so a broad `/not found/` would
    // misread a `403 Room not found` as a redacted original and recreate the
    // line. Only the Matrix not-found errcode / event wording counts.
    if ((err as { status?: number } | null)?.status === 404) return true
    const msg = err instanceof Error ? err.message : String(err)
    return /M_NOT_FOUND|unknown event|event not found/i.test(msg)
  }

  async function createMirrorLine(
    sessionId: string,
    ctx: SessionContext,
    body: string,
    formattedBody?: string,
  ): Promise<string | undefined> {
    try {
      const { event_id } = await client.sendMessage({
        roomId: ctx.roomId,
        asUserId: ctx.agent.userId,
        threadRoot: ctx.threadRoot,
        content: turnMirrorNoticeContent(body, ctx.threadRoot, formattedBody),
      })
      if (event_id) lastThreadEventId.set(sessionId, event_id)
      return event_id
    } catch (err) {
      console.warn('[matrix] mirror line create failed:', err)
      return undefined
    }
  }

  async function editMirrorLine(
    sessionId: string,
    ctx: SessionContext,
    line: MirrorLine,
    body: string,
    formattedBody?: string,
  ): Promise<void> {
    try {
      await client.sendMessage({
        roomId: ctx.roomId,
        asUserId: ctx.agent.userId,
        content: turnMirrorEditContent(line.eventId, body, ctx.threadRoot, formattedBody),
      })
      line.lastBody = body
    } catch (err) {
      if (isMissingEventError(err)) {
        // The original was redacted or otherwise gone — recreate so the line is
        // not silently lost, and retarget later edits at the new event.
        const eventId = await createMirrorLine(sessionId, ctx, body, formattedBody)
        if (eventId) {
          line.eventId = eventId
          line.lastBody = body
        }
        return
      }
      // Best-effort: a failed edit never breaks the custom-event path.
      console.warn('[matrix] mirror line edit failed:', err)
    }
  }

  /**
   * Append a coalesced edit to the session's serialization queue. The throttle
   * timer fires outside the queue, so enqueuing (rather than sending directly)
   * keeps the edit ordered after in-flight mirror work; `finalizeTurnMirror`,
   * which runs after the queue drains, therefore always sees it first.
   */
  function enqueueMirrorEdit(sessionId: string, task: () => Promise<void>): void {
    const tail = (sendQueue.get(sessionId) ?? Promise.resolve()).then(() =>
      task().catch((err) => console.warn('[matrix] mirror line edit failed:', err)),
    )
    sendQueue.set(sessionId, tail)
  }

  /** Arm the single per-turn timer that opens the next edit window. */
  function armMirrorEditTimer(
    sessionId: string,
    state: TurnMirrorState,
    delayMs: number,
  ): void {
    if (state.editTimer || mirrorEditIntervalMs <= 0) return
    state.editTimer = setTimeout(() => {
      state.editTimer = undefined
      flushMirrorEdit(sessionId)
    }, Math.max(delayMs, 0))
    state.editTimer.unref?.()
  }

  /**
   * Send the oldest coalesced edit and, if others queued while it waited, arm
   * the next window. One edit per window is the whole point: the turn's mirror
   * can never rewrite faster than `mirrorEditIntervalMs`.
   */
  function flushMirrorEdit(sessionId: string): void {
    const state = turnMirrors.get(sessionId)
    if (!state) return
    const next = state.pendingEdits.entries().next().value as
      | [MirrorGroup, PendingMirrorEdit]
      | undefined
    if (!next) return
    const [group, edit] = next
    state.pendingEdits.delete(group)
    enqueueMirrorEdit(sessionId, async () => {
      // A coalesced edit can revert to the body already on the line (last-frame-
      // wins): skip the no-op send, but still re-arm for anything queued behind
      // it — otherwise an oldest no-op strands the rest of the tail.
      if (edit.body !== group.lastBody) {
        state.lastEditAt = Date.now()
        await editMirrorLine(sessionId, edit.ctx, group, edit.body, edit.formattedBody)
      }
      if (state.pendingEdits.size > 0) armMirrorEditTimer(sessionId, state, mirrorEditIntervalMs)
    })
  }

  /**
   * Release every coalesced edit a session has queued, applying it now instead
   * of waiting for the throttle window. Called at a prose boundary (from
   * `closeMirrorGroup`): without this the group just closed keeps its frame
   * parked until the next window (or turn end), so its line shows a stale
   * `⏳/•` body long after the prose it belongs to has posted. The frames are
   * dropped from `pendingEdits` as they are enqueued, so `finalizeTurnMirror`
   * cannot send one a second time.
   */
  function flushPendingMirrorEdits(sessionId: string): void {
    const state = turnMirrors.get(sessionId)
    if (!state || state.pendingEdits.size === 0) return
    // Every queued frame is being released now, so the window's timer has
    // nothing left to fire for; clear it and let the next edit re-anchor the
    // window to `lastEditAt`.
    if (state.editTimer) {
      clearTimeout(state.editTimer)
      state.editTimer = undefined
    }
    const pending = [...state.pendingEdits.values()]
    state.pendingEdits.clear()
    for (const edit of pending) {
      // Last-frame-wins can revert a queued edit to the body already applied:
      // there is nothing to send, so drop it.
      if (edit.body === edit.group.lastBody) continue
      state.lastEditAt = Date.now()
      enqueueMirrorEdit(sessionId, () =>
        editMirrorLine(sessionId, edit.ctx, edit.group, edit.body, edit.formattedBody),
      )
    }
  }

  /**
   * Apply or coalesce an in-place edit. The first edit of a window is sent
   * immediately (the turn stays responsive); anything inside the window
   * replaces the queued body, so a burst collapses to its latest frame and the
   * trailing flush lands at the window boundary.
   */
  async function scheduleMirrorEdit(
    sessionId: string,
    ctx: SessionContext,
    state: TurnMirrorState,
    group: MirrorGroup,
    body: string,
    formattedBody?: string,
  ): Promise<void> {
    if (body === group.lastBody && !state.pendingEdits.has(group)) return
    const now = Date.now()
    const nextAllowed = (state.lastEditAt ?? Number.NEGATIVE_INFINITY) + mirrorEditIntervalMs
    if (state.pendingEdits.size === 0 && now >= nextAllowed) {
      state.lastEditAt = now
      await editMirrorLine(sessionId, ctx, group, body, formattedBody)
      return
    }
    state.pendingEdits.set(group, { ctx, group, body, formattedBody })
    armMirrorEditTimer(sessionId, state, nextAllowed - now)
  }

  /**
   * Add or update a tool entry within `group`. A `tool_call` and a later
   * `tool_call_update` for the same id share one entry (and one line): the
   * update refreshes the title/status in place and merges in the compact
   * `raw_input` params, the truncated `content[]` output, and the tagline's
   * path/machine (both read from the ACP event) — never a duplicate.
   */
  function upsertGroupEntry(
    group: MirrorGroup,
    content: Record<string, unknown>,
  ): TurnToolEntry | undefined {
    const toolCallId = nonEmptyString(content.tool_call_id)
    if (!toolCallId) return undefined
    // The encoder computed the diff from the untruncated ACP event; recompute only
    // if it did not (e.g. a raw_input that arrived on the initial tool_call).
    const diff = nonEmptyString(content.diff) ?? toolCallDiff(content)
    const output = toolOutputText(content.content)
    const path = toolEntryPath(content)
    const machine = toolEntryMachine(content)
    const existing = group.index.get(toolCallId)
    if (existing === undefined) {
      const entry: TurnToolEntry = {
        toolCallId,
        title: nonEmptyString(content.title) ?? toolCallId,
        status: nonEmptyString(content.status),
      }
      if (content.raw_input !== undefined) entry.rawInput = content.raw_input
      if (output) entry.output = output
      if (diff) entry.diff = diff
      entry.params = entryParams(entry)
      if (path) entry.path = path
      if (machine) entry.machine = machine
      group.index.set(toolCallId, group.entries.length)
      group.entries.push(entry)
      return entry
    }
    const entry = group.entries[existing]!
    const title = nonEmptyString(content.title)
    if (title) entry.title = title
    const status = nonEmptyString(content.status)
    if (status) entry.status = status
    if (content.raw_input !== undefined) entry.rawInput = content.raw_input
    if (output) entry.output = output
    if (diff) entry.diff = diff
    entry.params = entryParams(entry)
    // Some agents send rawInput/locations only on a later update — fill them
    // in when they arrive, but never blank a value this entry already has.
    if (path) entry.path = path
    if (machine) entry.machine = machine
    return entry
  }

  /**
   * The params line of a tool entry, derived from its stored `rawInput` with the
   * diff's own keys filtered out when the entry renders a diff, and with any
   * argument the tagline already names filtered out too (an argument shown
   * twice is noise). Derived rather than accumulated, so a `tool_call_update`
   * that carries the diff but no input still re-derives the params of the
   * earlier `tool_call` without the keys the diff now shows.
   */
  function entryParams(entry: TurnToolEntry): string | undefined {
    // Code Mode's `execute` shows its whole script, verbatim and unclamped;
    // every other tool keeps the compact one-line param rendering.
    const code = toolCodeText(entry)
    if (code !== undefined) return code
    const omit = new Set<string>(entry.diff ? DIFF_PARAM_KEYS : [])
    for (const key of toolSubjectParamKeys(entry)) omit.add(key)
    return toolParamsText(entry.rawInput, omit.size > 0 ? omit : undefined)
  }

  async function updateTurnMirror(
    sessionId: string,
    ctx: SessionContext,
    input: { eventType: string; content: Record<string, unknown> },
  ): Promise<void> {
    const { eventType, content } = input
    // `available_commands_update` is session metadata the shim advertises during
    // `ensureSession`; it is never mirrored (a prose-only turn stays silent).
    if (eventType === 'dev.zooid.available_commands_update') return
    const isTool =
      eventType === 'dev.zooid.tool_call' || eventType === 'dev.zooid.tool_call_update'
    const isPlan = eventType === 'dev.zooid.plan'
    if (!isTool && !isPlan) return

    let state = turnMirrors.get(sessionId)
    if (state?.finalized) return
    if (!state) {
      state = {
        toolGroup: new Map(),
        toolIds: new Set(),
        files: new Set(),
        createdAny: false,
        finalized: false,
        pendingEdits: new Map(),
      }
      turnMirrors.set(sessionId, state)
    }
    const locations = content.locations
    if (Array.isArray(locations)) {
      for (const loc of locations) {
        const path = (loc as { path?: unknown } | null)?.path
        if (typeof path === 'string') state.files.add(path)
      }
    }

    let group: MirrorGroup
    if (isTool) {
      const toolCallId = nonEmptyString(content.tool_call_id)
      if (!toolCallId) return
      const seen = state.toolGroup.get(toolCallId)
      if (seen) {
        // A late update belongs to the line its tool first appeared on, even if
        // prose has since closed that group.
        group = seen
      } else {
        // A `tool_call_update` for an id we never saw as a `tool_call` is
        // orphaned: `ToolCallUpdateEvent` carries no title, so it could only
        // materialise a useless raw-id line (`• tc-1`). Drop it — only a real
        // `tool_call` starts an entry.
        if (eventType === 'dev.zooid.tool_call_update') return
        group = state.current ?? newMirrorGroup()
        state.current = group
        state.toolGroup.set(toolCallId, group)
      }
      state.toolIds.add(toolCallId)
      upsertGroupEntry(group, content)
    } else {
      group = state.current ?? newMirrorGroup()
      state.current = group
      group.planDetail = activityDetail(eventType, content) ?? 'plan'
    }

    const body = turnGroupBody(ctx.agent.name, group.entries, group.planDetail)
    const formattedBody = turnGroupHtml(ctx.agent.name, group.entries, group.planDetail)
    if (!group.eventId) {
      const eventId = await createMirrorLine(sessionId, ctx, body, formattedBody)
      if (eventId) {
        group.eventId = eventId
        group.lastBody = body
        state.createdAny = true
      }
      return
    }
    await scheduleMirrorEdit(sessionId, ctx, state, group, body, formattedBody)
  }

  async function finalizeTurnMirror(
    sessionId: string,
    ctx: SessionContext,
    failed: boolean,
  ): Promise<void> {
    const state = turnMirrors.get(sessionId)
    if (!state || state.finalized) return
    state.finalized = true
    if (state.editTimer) {
      clearTimeout(state.editTimer)
      state.editTimer = undefined
    }
    // A turn with no tool/plan activity gets no mirror line at all — do not add
    // a summary line for it.
    if (state.createdAny) {
      // Flush every coalesced edit immediately, ahead of the terminal line: the
      // last tool frame must never be stranded on a stale throttled body. This
      // is the terminal exception to the edit throttle.
      const pending = [...state.pendingEdits.values()]
      state.pendingEdits.clear()
      for (const edit of pending) {
        // Skip a coalesced edit that reverted to the body already on the line.
        if (edit.body === edit.group.lastBody) continue
        await editMirrorLine(sessionId, edit.ctx, edit.group, edit.body, edit.formattedBody)
      }
      const body = turnFinalBody(
        ctx.agent.name,
        { toolCount: state.toolIds.size, fileCount: state.files.size },
        failed,
      )
      await createMirrorLine(sessionId, ctx, body)
    }
    turnMirrors.delete(sessionId)
  }

  function firstAgentUserIdForRoom(roomId: string): string | undefined {
    return bindings.find((b) => b.rooms.some((r) => r.alias === roomId))?.userId
  }

  async function postApprovalNotice(
    roomId: string | undefined,
    threadRoot: string | undefined,
    asUserId: string | undefined,
    body: string,
  ): Promise<void> {
    if (!roomId) return
    const sender = asUserId ?? firstAgentUserIdForRoom(roomId)
    if (!sender) return
    await client
      .sendMessage({
        roomId,
        asUserId: sender,
        ...(threadRoot ? { threadRoot } : {}),
        content: { msgtype: 'm.notice', body },
      })
      .catch((e) => console.warn('[matrix] approval notice send failed:', e))
  }

  /**
   * Resolve a pending approval from a command. The read of `get()` and the
   * `resolveById()` below happen in the same synchronous tick with no `await`
   * between them, and `resolveById` deletes the entry, so two commands for the
   * same approval cannot both win — the loser sees `already resolved`.
   */
  function resolveApprovalCommand(
    approvalId: string,
    command: ApprovalCommand,
  ): { resolved: boolean; reason?: string } {
    const approval = approvals.get(approvalId)
    if (!approval) return { resolved: false, reason: 'already resolved' }
    const mapped = decisionForCommand(command, approval.options)
    if (!mapped.ok) return { resolved: false, reason: mapped.reason }
    const ok = approvals.resolveById(approvalId, mapped.decision)
    return { resolved: ok, reason: ok ? undefined : 'already resolved' }
  }

  /**
   * Resolve a pending approval and post the outcome notice in its thread.
   * Shared by the reaction, explicit-id, and bare-command paths.
   */
  async function applyApprovalCommand(
    approvalId: string,
    command: ApprovalCommand,
    meta: ApprovalMeta,
  ): Promise<void> {
    const result = resolveApprovalCommand(approvalId, command)
    await postApprovalNotice(
      meta.roomId,
      meta.threadRoot,
      meta.asUserId,
      approvalOutcomeNotice(approvalId, command, result),
    )
  }

  function approvalOutcomeNotice(
    approvalId: string,
    command: ApprovalCommand,
    result: { resolved: boolean; reason?: string },
  ): string {
    if (result.resolved) return `✅ Approval ${command === 'approve' ? 'granted' : 'denied'}.`
    // A `decisionForCommand` failure leaves the approval pending — say so,
    // rather than claiming it was resolved.
    if (result.reason && result.reason !== 'already resolved') {
      return `Could not ${command} approval ${approvalId}: ${result.reason}.`
    }
    return `Approval ${approvalId} was already resolved.`
  }

  /** Returns true when the reaction was an approval decision we handled. */
  async function handleApprovalReaction(evt: MatrixEvent): Promise<boolean> {
    const rel = evt.content?.['m.relates_to'] as
      | { rel_type?: string; event_id?: string; key?: string }
      | undefined
    if (!rel || rel.rel_type !== 'm.annotation' || !rel.event_id) return false
    // The reaction key is top-level `key` per the m.reaction schema; some
    // clients duplicate it into the relation. Accept either.
    const command = reactionCommand(evt.content?.key ?? rel.key)
    if (!command) return false
    // Agents must not approve their own (or each other's) requests.
    if (evt.sender && ourBotUserIds.has(evt.sender)) return false
    const approvalId = approvalByEvent.get(rel.event_id)
    if (!approvalId) return false
    const meta = approvalMeta.get(approvalId)
    if (!meta || meta.roomId !== evt.room_id) return false
    await applyApprovalCommand(approvalId, command, meta)
    return true
  }

  async function maybeHandleApprovalMessage(evt: MatrixEvent): Promise<boolean> {
    const body = typeof evt.content?.body === 'string' ? evt.content.body : ''
    const parsed = parseApprovalCommand(body)
    if (!parsed) return false
    if (evt.sender && ourBotUserIds.has(evt.sender)) return false
    const threadRoot = inboundThreadRoot(evt)

    if (parsed.approvalId) {
      // Only an id-shaped token is treated as a command. Prose that merely
      // starts with the word ("approve please") routes normally instead of
      // being consumed.
      if (!isApprovalId(parsed.approvalId)) return false
      const meta = approvalMeta.get(parsed.approvalId)
      if (!meta) {
        await postApprovalNotice(
          evt.room_id,
          threadRoot,
          undefined,
          `No pending approval \`${parsed.approvalId}\`.`,
        )
        return true
      }
      if (meta.roomId !== evt.room_id || (threadRoot && meta.threadRoot !== threadRoot)) {
        await postApprovalNotice(
          evt.room_id,
          threadRoot,
          undefined,
          `Approval \`${parsed.approvalId}\` is not pending in this thread.`,
        )
        return true
      }
      await applyApprovalCommand(parsed.approvalId, parsed.command, meta)
      return true
    }

    // Bare `approve` / `deny`: only meaningful as a reply *inside* the
    // approval's own thread (approvals are always thread-scoped), and only when
    // exactly one is pending there. Outside a thread, or with zero pending, the
    // message is ordinary prose and routes normally; more than one → refuse
    // rather than guess.
    if (!threadRoot) return false
    const candidates = [...approvalMeta.entries()].filter(
      ([, m]) => m.roomId === evt.room_id && m.threadRoot === threadRoot,
    )
    if (candidates.length === 0) return false
    if (candidates.length > 1) {
      await postApprovalNotice(
        evt.room_id,
        threadRoot,
        undefined,
        `${candidates.length} approvals are pending here — include the id: ` +
          '`approve <id>` or `deny <id>`.',
      )
      return true
    }
    const [approvalId, meta] = candidates[0]
    await applyApprovalCommand(approvalId, parsed.command, meta)
    return true
  }

  const isLocal = (userId: string) => bindings.some((b) => b.userId === userId)
  const agentName = (userId: string) =>
    bindings.find((b) => b.userId === userId)?.name ?? workforce.nameOf(userId) ?? userId
  /** [[ZOD092]] One open handoff per caller per thread: `<callerMxid>::<threadRoot>` → callee MXID. */
  const openHandoffs = new Map<string, string>()
  const openKey = (caller: string, threadRoot: string) => `${caller}::${threadRoot}`
  function handoffCandidates(): HandoffCandidate[] {
    const byId = new Map<string, HandoffCandidate>()
    for (const e of workforce.entries()) byId.set(e.userId, e)
    for (const b of bindings)
      byId.set(b.userId, {
        userId: b.userId,
        name: b.name,
        workstation: byId.get(b.userId)?.workstation,
        rooms: b.rooms.map((r) => r.alias),
      })
    return [...byId.values()]
  }

  // Release and queue are one transition: the caller's turn is enqueued on its
  // session FIFO in the same tick the hold clears.
  function deliverReturn(r: ReleasedReturn): void {
    for (const target of r.targets) {
      openHandoffs.delete(openKey(target.userId, r.threadRoot))
      console.log(`[matrix] → ${target.name} (${target.userId}) [return from ${agentName(r.callee)}]`)
      void enqueueTurn(target, {
        roomId: r.roomId,
        threadRoot: r.threadRoot,
        // Pinned when the call was recorded: a caller that entered a new handoff
        // arc in this thread meanwhile must not hijack its own earlier return.
        sessionKey:
          r.callerSessionKey ??
          sessionKeyFor(target.userId, r.threadRoot, threadStates.get(r.threadRoot)),
        promptText: renderHandoffReturn({ callee: agentName(r.callee), text: r.text }),
      })
    }
  }
  // Drop events older than this — in push (appservice) mode Tuwunel may replay
  // a backlog after the daemon was offline, and we don't want yesterday's
  // "@docs hi" to fire now. In pull (client) mode the persisted `since` cursor
  // is the authoritative replay boundary (process everything after it — that's
  // exactly the offline-resume feature), so the timestamp guard must NOT apply:
  // the missed-while-offline mention is older than startup by design.
  const cutoffTs = mode === 'client' ? Number.NEGATIVE_INFINITY : Date.now() - STARTUP_GRACE_MS
  // Idempotency: appservice transactions are retried on 4xx/5xx/timeout, and
  // the same event_id can arrive twice. Skip ones we've already taken.
  const seenEventIds = new Set<string>()
  // Messages flushed per session this turn. Lets the drain loop tell "stream
  // not started yet" (0 flushes, empty buffer → keep waiting) from "turn done,
  // last message already flushed mid-stream" (>0 flushes, empty buffer → stop).
  const flushedCounts = new Map<string, number>()
  // Commands a shim advertises during session load/new — i.e. before runTurn
  // registers the session ctx (sessions.set). Stashed here keyed by sessionId
  // and replayed once the ctx exists, so `available_commands_update` (which is
  // only ever emitted at session establishment, never mid-turn) isn't dropped.
  const pendingCommands = new Map<string, AgentEvent>()

  // Build the m.text content for a chunk of assistant prose, attaching a
  // formatted_body only when the HTML render adds rich text the plain body
  // can't carry (marked wraps plain prose in <p>…</p>; skip that — most
  // clients render `body` better than a stripped re-encode).
  const buildTextContent = (
    text: string,
  ): { msgtype: string; body: string; [k: string]: unknown } => {
    const content: { msgtype: string; body: string; [k: string]: unknown } = {
      // m.notice, not m.text: .m.rule.suppress_notices silences the
      // chunk-storm of agent prose server-side (ZNC025 §10) instead of every
      // client having to filter it. dev.zooid.error carries the same tweak
      // for the same reason.
      msgtype: 'm.notice',
      body: text,
    }
    const html = toMatrixHtml(text)
    if (html) {
      const escapedPlain =
        '<p>' + text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>'
      const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
      if (norm(html) !== norm(escapedPlain)) {
        content.format = 'org.matrix.custom.html'
        content.formatted_body = html
      }
    }
    return content
  }

  // Flush a session's buffered assistant text as its own Matrix message and
  // clear the buffer. No-op on an empty buffer. The send is chained onto
  // sendQueue so it orders correctly against tool_call/plan events from the
  // same turn. The buffer is cleared synchronously (before the first await),
  // so a chunk for the *next* message that arrives during the send starts
  // fresh. Returns true when a message was enqueued.
  const lastFlushed = new Map<string, string>()
  // Event id of the last message posted *into the thread* for a session. The
  // completion announcement links here; flushBuffer/createMirrorLine/media
  // sends record it. Falls back to the thread root when nothing was captured.
  const lastThreadEventId = new Map<string, string>()

  /** Homeserver name for a permalink `via`: explicit option, else the room id's server. */
  const permalinkServer = (roomId: string): string => {
    if (serverNameOpt) return serverNameOpt
    const idx = roomId.indexOf(':')
    return idx >= 0 ? roomId.slice(idx + 1) : roomId
  }

  const flushBuffer = (sessionId: string): boolean => {
    const ctx = sessions.get(sessionId)
    const text = buffers.get(sessionId) ?? ''
    if (!ctx || text.length === 0) return false
    buffers.set(sessionId, '')
    // A flushed prose message ends the current tool/plan group: the next tool
    // starts a fresh line, so each line holds exactly the tools since the prose.
    closeMirrorGroup(sessionId)
    // Kept for turn.end's push preview: the prose goes out as `m.notice` and
    // is deliberately silenced server-side, so turn.end is the only event that
    // can tell the user what the agent actually said.
    lastFlushed.set(sessionId, text)
    flushedCounts.set(sessionId, (flushedCounts.get(sessionId) ?? 0) + 1)
    const content = buildTextContent(text)
    const tail = (sendQueue.get(sessionId) ?? Promise.resolve()).then(async () => {
      try {
        const { event_id } = await client.sendMessage({
          roomId: ctx.roomId,
          asUserId: ctx.agent.userId,
          content,
          threadRoot: ctx.threadRoot,
        })
        if (event_id) lastThreadEventId.set(sessionId, event_id)
      } catch (err) {
        console.warn(`[matrix:${ctx.agent.name}] sendMessage flush failed:`, err)
      }
    })
    sendQueue.set(sessionId, tail)
    return true
  }

  /**
 * Tell the owner, in-thread, that a session wedged and what happened next.
 *
 * The failure mode this exists for is silent by construction: the prompt was
 * delivered, the container accepted it, and nothing came back — so from the
 * room's point of view nothing happened at all. "Absence" is not an acceptable
 * signal for a daemon that recovered, so we say what happened and whether
 * their message was replayed.
 */
async function sendSessionWedgeNotice(
  agentName: string,
  event: Extract<AgentEvent, { type: 'session_wedge' }>,
): Promise<void> {
  // After recovery the ctx has been re-keyed onto the fresh session, so look
  // the thread up by the replacement id first and fall back to the wedged one.
  const ctx =
    sessions.get(event.recoveredSessionId ?? '') ?? sessions.get(event.sessionId ?? '')
  if (!ctx) {
    console.warn(
      `[matrix:${agentName}] session_wedge with no session ctx (session=${event.sessionId}); notice dropped`,
    )
    return
  }
  const message = event.recovered
    ? 'Session was wedged — it accepted the message and never answered. ' +
      'Recovered on a fresh session; replaying your last message.'
    : `Session was wedged and could not be recovered after ${event.attempt} attempt(s). ` +
      'Your message was not processed — send it again to retry on a fresh session.'
  const content = toErrorBody(
    {
      kind: 'error' as const,
      agentId: agentName,
      sessionId: event.recoveredSessionId ?? event.sessionId,
      turnId: null,
      code: 'session_wedge',
      message,
      transient: true,
    },
    ctx.threadRoot,
  )
  await client
    .sendCustomEvent({
      roomId: ctx.roomId,
      asUserId: ctx.agent.userId,
      eventType: 'dev.zooid.error',
      content,
    })
    .catch((err) => console.warn(`[matrix:${agentName}] dev.zooid.error (wedge) send failed:`, err))
  void sendMirrorNotice(client, {
    roomId: ctx.roomId,
    asUserId: ctx.agent.userId,
    threadRoot: ctx.threadRoot,
    eventType: 'dev.zooid.error',
    content,
  })
}

agents.onEvent = async (name, event: AgentEvent) => {
    // A wedged session is a daemon-level condition, not agent output: it needs
    // its own handling (a visible in-thread notice) before the ctx lookup,
    // because by the time it arrives the session may already have been
    // replaced and re-keyed.
    if (event.type === 'session_wedge') {
      await sendSessionWedgeNotice(name, event)
      return
    }
    const ctx = sessions.get(event.sessionId)
    if (!ctx) {
      // available_commands_update is advertised during ensureSession (session
      // load/new), before runTurn calls sessions.set — so the ctx isn't there
      // yet. Stash the latest roster and replay it once runTurn registers the
      // ctx. Other event types arriving without a ctx are genuinely orphaned
      // (e.g. replayed history for a thread we're not handling) — drop them.
      if (event.type === 'available_commands') {
        pendingCommands.set(event.sessionId, event)
      } else {
        console.warn(`[matrix:${name}] no session ctx for ${event.sessionId}`)
      }
      return
    }

    if (event.type === 'agent_message_chunk') {
      const block = event.content as {
        type?: string
        text?: string
        data?: string
        mimeType?: string
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        // A change in ACP messageId marks the previous assistant message as
        // complete. opencode streams each assistant message under its own id
        // with no delimiter chunk between them, so a change here is the only
        // boundary signal. Flush the previous message as its own Matrix
        // message — each ACP message lands separately (and interleaves with
        // tool_call/plan events) instead of welding into one turn-end blob.
        const prevMessageId = bufferMessageIds.get(event.sessionId)
        const messageChanged =
          event.messageId !== undefined &&
          prevMessageId !== undefined &&
          event.messageId !== prevMessageId
        if (event.messageId !== undefined) bufferMessageIds.set(event.sessionId, event.messageId)
        // flushBuffer clears the buffer synchronously, so the new message's
        // text below starts fresh.
        if (messageChanged) flushBuffer(event.sessionId)
        // Within a single message, tokens carry their own leading spaces, so we
        // concatenate raw. An empty chunk (some agents emit one between blocks,
        // e.g. after a tool call within the same message) is a paragraph break.
        const current = buffers.get(event.sessionId) ?? ''
        const needsBreak = current.length > 0 && block.text === ''
        const prefix = needsBreak ? '\n\n' : ''
        buffers.set(event.sessionId, current + prefix + block.text)
      } else if (
        block.type === 'image' &&
        typeof block.data === 'string' &&
        typeof block.mimeType === 'string' &&
        mediaClient
      ) {
        // Outbound agent image: upload immediately and send as a threaded m.image.
        const ctx = sessions.get(event.sessionId)
        if (ctx) {
          const bytes = Buffer.from(block.data, 'base64')
          const ext = (block.mimeType.split('/')[1] ?? 'png').replace(/[^a-z0-9]/gi, '')
          const filename = `image.${ext}`
          void mediaClient
            .upload({
              data: bytes,
              contentType: block.mimeType,
              filename,
              asUserId: ctx.agent.userId,
            })
            .then(async ({ content_uri }) => {
              const { event_id } = await client.sendMessage({
                roomId: ctx.roomId,
                asUserId: ctx.agent.userId,
                threadRoot: ctx.threadRoot,
                content: {
                  msgtype: 'm.image',
                  body: filename,
                  url: content_uri,
                  info: { mimetype: block.mimeType, size: bytes.length },
                },
              })
              if (event_id) lastThreadEventId.set(event.sessionId, event_id)
            })
            .catch((err) => {
              console.warn(`[matrix:${name}] outbound image upload failed:`, err)
              void sendMediaError(ctx, err, 'agent image upload failed', client)
            })
        }
      } else {
        console.warn(`[matrix:${name}] dropped chunk block type=${block.type}`, block)
      }
      return
    }

    // An out-of-band event (tool_call / tool_call_update / plan) after some
    // buffered text means that assistant message is complete — flush it first
    // so it lands before this event on the wire, preserving interleaving.
    flushBuffer(event.sessionId)

    const eventType =
      event.type === 'tool_call'
        ? 'dev.zooid.tool_call'
        : event.type === 'tool_call_update'
          ? 'dev.zooid.tool_call_update'
          : event.type === 'available_commands'
            ? 'dev.zooid.available_commands_update'
            : 'dev.zooid.plan'
    const body =
      event.type === 'tool_call'
        ? toToolCallBody(event)
        : event.type === 'tool_call_update'
          ? toUpdateBody(event)
          : event.type === 'available_commands'
            ? toAvailableCommandsBody(event)
            : toPlanBody(event)
    body['m.relates_to'] = { rel_type: 'm.thread', event_id: ctx.threadRoot }
    const tail = (sendQueue.get(event.sessionId) ?? Promise.resolve()).then(async () => {
      try {
        await client.sendCustomEvent({
          roomId: ctx.roomId,
          asUserId: ctx.agent.userId,
          eventType,
          content: body,
        })
      } catch (err) {
        console.warn(`[matrix:${name}] sendCustomEvent(${eventType}) failed:`, err)
      }
      // Folded into the single per-turn mirror line rather than mirrored
      // individually. Best-effort: never affects the custom-event path.
      await updateTurnMirror(event.sessionId, ctx, { eventType, content: body })
    })
    sendQueue.set(event.sessionId, tail)
    await tail
  }

  /**
   * A prompt was moved onto a fresh ACP session because the previous one
   * wedged. Every per-session map here is keyed by session id, so all of them
   * have to follow — otherwise the replayed turn's events arrive for a session
   * this transport knows nothing about and get dropped as orphans, which is
   * the same silence we are fixing.
   */
  agents.onSessionRekey = (name, _threadId, prev, next) => {
    const ctx = sessions.get(prev)
    if (!ctx) {
      console.warn(`[matrix:${name}] rekey ${prev} -> ${next} with no ctx; nothing to move`)
      return
    }
    sessions.delete(prev)
    sessions.set(next, ctx)
    // A wedged turn produced no partial output worth keeping, so start the
    // replayed turn with an empty buffer rather than inheriting a stale one.
    buffers.delete(prev)
    buffers.set(next, '')
    bufferMessageIds.delete(prev)
    bufferMessageIds.set(next, '')
    flushedCounts.delete(prev)
    flushedCounts.set(next, 0)
    pendingCommands.delete(prev)
    lastFlushed.delete(prev)
    lastThreadEventId.delete(prev)
    // The send queue is a per-session serialization tail; keep ordering by
    // handing the old tail to the new session so nothing already in flight
    // interleaves with the replay.
    const tail = sendQueue.get(prev)
    if (tail) sendQueue.set(next, tail)
    sendQueue.delete(prev)
    turnMirrors.delete(prev)
    // A fresh mirror state for the replayed turn: carrying the wedged turn's
    // group/file set across would attribute its (empty) history to this turn,
    // and leaving it missing would make finalizeTurnMirror a no-op so a turn
    // that *does* use tools would post no summary line at all.
    turnMirrors.set(next, {
      toolGroup: new Map(),
      toolIds: new Set(),
      files: new Set(),
      createdAny: false,
      finalized: false,
      pendingEdits: new Map(),
    })
    // The fresh session advertised its command roster during `ensureSession`,
    // i.e. before this hook fired — so it is still stashed under the new id.
    // Carry the old roster across as a fallback and replay it, exactly as
    // runTurn does after a normal ensureSession.
    const stashed = pendingCommands.get(next) ?? pendingCommands.get(prev)
    pendingCommands.delete(prev)
    if (stashed) {
      pendingCommands.set(next, stashed)
      void agents.onEvent?.(name, stashed)
    }
    // Pending approvals on the wedged session can never be answered by anyone.
    approvals.cancelSession(prev)
  }

  // [[ZOD091]] Typing and presence are the room aggregate of in-flight turns.
  const typing = createTypingRegistry({ wire: client })
  const elicitations = opts.elicitations
  const elicitationRetryDelayMs = opts.elicitationRetryDelayMs ?? 500
  // Per request: the publish attempt, so 'resolved' never races the card.
  const elicitationPublishes = new Map<string, Promise<void>>()

  async function sendWithRetry(input: {
    roomId: string
    asUserId: string
    eventType: string
    content: Record<string, unknown>
    txnId: string
  }): Promise<{ event_id: string }> {
    let last: unknown
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // Same txnId every attempt: a lost ack cannot duplicate the event.
        return await client.sendCustomEvent(input)
      } catch (err) {
        last = err
        console.warn(`[matrix] ${input.eventType} attempt ${attempt} failed:`, err)
        if (attempt < 3 && elicitationRetryDelayMs > 0) await delay(elicitationRetryDelayMs * attempt)
      }
    }
    throw last
  }

  if (elicitations) {
    agents.onElicitationRequest = async (name, req, signal) => {
      const ctx = sessions.get(req.sessionId)
      if (!ctx || ctx.agent.name !== name) {
        console.warn(`[matrix:${name}] elicitation for ${req.sessionId} has no Matrix thread`)
        throw new ElicitationUnsupportedError(`session ${req.sessionId} has no Matrix thread`)
      }
      const reasons = unsupportedSchemaReasons(req.requestedSchema)
      if (reasons.length > 0) {
        console.warn(`[matrix:${name}] unsupported elicitation schema: ${reasons.join('; ')}`)
        throw new ElicitationUnsupportedError(reasons.join('; '))
      }
      const { record, response } = elicitations.register({
        agentName: name,
        sessionId: req.sessionId,
        sessionKey: ctx.sessionKey,
        roomId: ctx.roomId,
        threadRoot: ctx.threadRoot,
        request: req,
        signal,
      })
      // Prose the agent wrote before asking lands above the card.
      flushBuffer(req.sessionId)
      void typing.pause(ctx.roomId, ctx.agent, req.sessionId)
      const publish = (sendQueue.get(req.sessionId) ?? Promise.resolve()).then(async () => {
        if (elicitations.get(record.requestId)?.state !== 'pending') return
        try {
          const { event_id } = await sendWithRetry({
            roomId: ctx.roomId,
            asUserId: ctx.agent.userId,
            eventType: ElicitationEventType.Request,
            content: toElicitationRequestBody(record),
            txnId: `elicit-req-${record.requestId}`,
          })
          elicitations.attachRequestEvent(record.requestId, event_id)
          // Additive Element mirror: the custom event above is unchanged; the
          // notice makes the form answerable from a stock client.
          const baseBody = toElicitationNoticeBody(record, ctx.agent.name)
          const single = singleEnumField(record.requestedSchema)
          const meta: ElicitationMeta = {
            roomId: ctx.roomId,
            threadRoot: ctx.threadRoot,
            asUserId: ctx.agent.userId,
            baseBody,
            ...(single ? { reaction: { field: single.name, choices: single.choices } } : {}),
          }
          elicitationMeta.set(record.requestId, meta)
          elicitationByEvent.set(event_id, record.requestId)
          const noticeEventId = await postElicitationNotice(ctx, baseBody)
          if (noticeEventId) {
            meta.noticeEventId = noticeEventId
            elicitationByEvent.set(noticeEventId, record.requestId)
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.error(`[matrix:${name}] could not publish elicitation ${record.requestId}: ${msg}`)
          elicitations.fail(record.requestId, new Error(`could not publish elicitation card: ${msg}`))
        }
      })
      elicitationPublishes.set(record.requestId, publish)
      // The send queue waits for the card, never for the answer — later
      // sends and the turn's final drain must not block on a human.
      sendQueue.set(req.sessionId, publish)
      try {
        return await response
      } finally {
        elicitationPublishes.delete(record.requestId)
        // Answered, cancelled, aborted or never shown: the turn is working again
        // (a no-op if it already ended).
        if (elicitations.countForSession(req.sessionId) === 0) void typing.resume(ctx.roomId, ctx.agent, req.sessionId)
      }
    }

    elicitations.on('resolved', (res: ElicitationResolution) => {
      const { record } = res
      const agent = bindingFor(record.agentName)
      if (!agent) return
      void (elicitationPublishes.get(record.requestId) ?? Promise.resolve()).then(async () => {
        elicitationPublishes.delete(record.requestId)
        const current = elicitations.get(record.requestId)
        if (!current?.requestEventId) return // never shown; nothing to close
        await sendWithRetry({
          roomId: record.roomId,
          asUserId: agent.userId,
          eventType: ElicitationEventType.Resolved,
          content: toElicitationResolvedBody({ ...res, record: current }),
          txnId: `elicit-res-${record.requestId}`,
        }).catch((err) => console.error(`[matrix] elicitation_resolved ${record.requestId} not sent:`, err))
        // Show the outcome on the Element notice, then drop the correlation.
        // (The turn's typing indicator is handled by the registry: the request
        // handler's `finally` resumes it once the answer settles.)
        if (elicitationMeta.has(record.requestId)) {
          await editElicitationNotice(record.requestId, toElicitationOutcomeBody(res))
        }
        forgetElicitation(record.requestId)
      })
    })
  }

  function sendElicitationRejected(
    record: PendingElicitation,
    responseEventId: string,
    reason: 'invalid' | 'stale',
    errors?: Record<string, string>,
  ): void {
    const agent = bindingFor(record.agentName)
    if (!agent) return
    void sendWithRetry({
      roomId: record.roomId,
      asUserId: agent.userId,
      eventType: ElicitationEventType.Rejected,
      content: toElicitationRejectedBody({ record, responseEventId, reason, errors }),
      txnId: `elicit-rej-${responseEventId}`,
    }).catch((err) => console.warn(`[matrix] elicitation_rejected not sent:`, err))
  }

  async function handleElicitationResponse(evt: MatrixEvent): Promise<void> {
    if (!elicitations) return
    const parsed = parseElicitationResponse(evt)
    const sender = evt.sender
    if (!parsed || !sender || !evt.event_id || !evt.room_id) return
    // Agents and service identities never answer on a human's behalf.
    if (ourBotUserIds.has(sender) || workforce.agentIds.has(sender)) {
      console.warn(`[matrix] ignoring elicitation response from agent ${sender}`)
      return
    }
    // A response can arrive while a lost publication acknowledgement is being retried.
    await elicitationPublishes.get(parsed.requestId)
    const record = elicitations.get(parsed.requestId)
    // Unknown: another daemon's question, or one from before a restart.
    if (!record) return
    if (
      record.roomId !== evt.room_id ||
      record.threadRoot !== parsed.threadRoot ||
      record.requestEventId !== parsed.requestEventId
    ) {
      console.warn(`[matrix] elicitation response ${evt.event_id} does not match request ${record.requestId}`)
      return
    }
    const agent = bindingFor(record.agentName)
    if (!agent) return
    try {
      const { joined } = await client.getJoinedMembers(record.roomId, agent.userId)
      if (!Object.hasOwn(joined, sender)) {
        console.warn(`[matrix] elicitation response from non-member ${sender}`)
        return
      }
    } catch (err) {
      console.warn(`[matrix] membership check failed for ${sender}; response ignored:`, err)
      return
    }
    if (elicitations.get(record.requestId)?.state !== 'pending') return sendElicitationRejected(record, evt.event_id, 'stale')
    let response: ElicitationResponse
    if (parsed.action === 'accept') {
      const v = validateElicitationContent(record.requestedSchema, parsed.content)
      if (!v.ok) {
        if (elicitations.get(record.requestId)?.state === 'pending') {
          sendElicitationRejected(record, evt.event_id, 'invalid', v.errors)
        } else {
          sendElicitationRejected(record, evt.event_id, 'stale')
        }
        return
      }
      response = { action: 'accept', content: v.content }
    } else {
      response = { action: parsed.action }
    }
    // Atomic: the first eligible response wins; the rest are stale.
    if (!elicitations.settle(record.requestId, response, { respondedBy: sender, responseEventId: evt.event_id })) {
      sendElicitationRejected(record, evt.event_id, 'stale')
    }
  }

  /** Post the mirror-marked Element notice for an elicitation request. */
  async function postElicitationNotice(
    ctx: { roomId: string; threadRoot: string; agent: AgentBinding },
    body: string,
  ): Promise<string | undefined> {
    try {
      const { event_id } = await client.sendMessage({
        roomId: ctx.roomId,
        asUserId: ctx.agent.userId,
        threadRoot: ctx.threadRoot,
        // Mirror-marked so the router never treats the quoted question as a
        // fresh mention and the Zooid client can hide it.
        content: { msgtype: 'm.notice', body, [TURN_MIRROR_MARKER]: true },
      })
      return event_id
    } catch (err) {
      console.warn('[matrix] elicitation notice send failed:', err)
      return undefined
    }
  }

  /** Best-effort plain notice (unknown/out-of-scope command feedback). */
  async function postElicitationInfo(
    roomId: string | undefined,
    threadRoot: string | undefined,
    body: string,
  ): Promise<void> {
    if (!roomId) return
    const sender = firstAgentUserIdForRoom(roomId)
    if (!sender) return
    await client
      .sendMessage({
        roomId,
        asUserId: sender,
        ...(threadRoot ? { threadRoot } : {}),
        content: { msgtype: 'm.notice', body, [TURN_MIRROR_MARKER]: true },
      })
      .catch((e) => console.warn('[matrix] elicitation info notice send failed:', e))
  }

  /** Edit the request's notice, appending a line below the original question. */
  async function editElicitationNotice(requestId: string, suffix: string): Promise<void> {
    const meta = elicitationMeta.get(requestId)
    if (!meta?.noticeEventId) return
    try {
      await client.sendMessage({
        roomId: meta.roomId,
        asUserId: meta.asUserId,
        content: turnMirrorEditContent(
          meta.noticeEventId,
          `${meta.baseBody}\n\n${suffix}`,
          meta.threadRoot,
        ),
      })
    } catch (err) {
      console.warn('[matrix] elicitation notice edit failed:', err)
    }
  }

  /**
   * Shared scope/membership guard for a stock-client answer, mirroring the
   * custom-event path in `handleElicitationResponse`: agents never answer, the
   * sender must be joined, and the request must live in this room.
   */
  async function guardElicitationAnswer(
    evt: MatrixEvent,
    requestId: string,
  ): Promise<{ record: PendingElicitation; agent: AgentBinding; meta: ElicitationMeta } | null> {
    if (!elicitations) return null
    const sender = evt.sender
    if (!sender) return null
    if (ourBotUserIds.has(sender) || workforce.agentIds.has(sender)) {
      console.warn(`[matrix] ignoring elicitation answer from agent ${sender}`)
      return null
    }
    await elicitationPublishes.get(requestId)
    const record = elicitations.get(requestId)
    const meta = elicitationMeta.get(requestId)
    if (!record || !meta) return null
    if (record.roomId !== evt.room_id || meta.roomId !== evt.room_id) return null
    const agent = bindingFor(record.agentName)
    if (!agent) return null
    try {
      const { joined } = await client.getJoinedMembers(record.roomId, agent.userId)
      if (!joined || !Object.hasOwn(joined, sender)) {
        console.warn(`[matrix] elicitation answer from non-member ${sender}`)
        return null
      }
    } catch (err) {
      console.warn(`[matrix] membership check failed for ${sender}; answer ignored:`, err)
      return null
    }
    return { record, agent, meta }
  }

  /**
   * Settle a validated answer. `get()` and `settle()` run in the same
   * synchronous tick, so two Element answers cannot both win — the loser sees
   * `stale` and the question is left untouched.
   */
  async function finishElicitation(
    evt: MatrixEvent,
    requestId: string,
    record: PendingElicitation,
    response: ElicitationResponse,
  ): Promise<void> {
    if (!elicitations || !evt.event_id) return
    if (elicitations.get(requestId)?.state !== 'pending') {
      sendElicitationRejected(record, evt.event_id, 'stale')
      await editElicitationNotice(requestId, 'This question is no longer open.')
      return
    }
    if (!elicitations.settle(requestId, response, { respondedBy: evt.sender, responseEventId: evt.event_id })) {
      sendElicitationRejected(record, evt.event_id, 'stale')
      await editElicitationNotice(requestId, 'This question is no longer open.')
    }
  }

  /**
   * Reject an Element answer as invalid, but re-check `pending` first: a
   * concurrent winner during the awaited membership check must downgrade this
   * to `stale`, not emit a spurious `invalid` for an already-resolved request
   * (parity with the custom-event path in `handleElicitationResponse`).
   */
  async function rejectElicitationInvalid(
    requestId: string,
    record: PendingElicitation,
    responseEventId: string,
    errors: Record<string, string>,
    suffix: string,
  ): Promise<void> {
    if (elicitations?.get(requestId)?.state === 'pending') {
      sendElicitationRejected(record, responseEventId, 'invalid', errors)
      await editElicitationNotice(requestId, suffix)
    } else {
      sendElicitationRejected(record, responseEventId, 'stale')
    }
  }

  /** Returns true when the reaction was a number-keycap answer we handled. */
  async function handleElicitationReaction(evt: MatrixEvent): Promise<boolean> {
    if (!elicitations) return false
    const rel = evt.content?.['m.relates_to'] as
      | { rel_type?: string; event_id?: string; key?: string }
      | undefined
    if (!rel || rel.rel_type !== 'm.annotation' || !rel.event_id) return false
    const index = reactionIndex(evt.content?.key ?? rel.key)
    if (index === undefined) return false
    if (evt.sender && (ourBotUserIds.has(evt.sender) || workforce.agentIds.has(evt.sender))) return false
    const requestId = elicitationByEvent.get(rel.event_id)
    if (!requestId) return false
    const meta = elicitationMeta.get(requestId)
    if (!meta?.reaction || meta.roomId !== evt.room_id || !evt.event_id) return false
    const { field, choices } = meta.reaction
    const choice = choices[index]
    if (choice === undefined) return false
    const guarded = await guardElicitationAnswer(evt, requestId)
    if (!guarded) return true
    const v = validateElicitationContent(guarded.record.requestedSchema, { [field]: choice })
    if (!v.ok) {
      await rejectElicitationInvalid(
        requestId,
        guarded.record,
        evt.event_id,
        v.errors,
        `⚠️ ${formatElicitationErrors(v.errors)}`,
      )
      return true
    }
    await finishElicitation(evt, requestId, guarded.record, { action: 'accept', content: v.content })
    return true
  }

  /** Returns true when the message was an elicitation answer/decision command. */
  async function maybeHandleElicitationMessage(evt: MatrixEvent): Promise<boolean> {
    if (!elicitations || !evt.event_id) return false
    const body = typeof evt.content?.body === 'string' ? evt.content.body : ''
    const parsed = parseElicitationCommand(body)
    if (!parsed) return false
    // Only an id-shaped token is a command; prose like "answer the question"
    // routes normally instead of being consumed.
    if (!isElicitationRequestId(parsed.requestId)) return false
    if (evt.sender && (ourBotUserIds.has(evt.sender) || workforce.agentIds.has(evt.sender))) return false

    await elicitationPublishes.get(parsed.requestId)
    const record = elicitations.get(parsed.requestId)
    const meta = elicitationMeta.get(parsed.requestId)
    const threadRoot = inboundThreadRoot(evt)
    if (!record) {
      await postElicitationInfo(evt.room_id, threadRoot, `No open question \`${parsed.requestId}\`.`)
      return true
    }
    // An Element answer must be in the request's own thread, exactly like the
    // custom `dev.zooid.elicitation_response` path — a top-level reply from any
    // room member must not settle a question asked in a thread.
    if (record.roomId !== evt.room_id || record.threadRoot !== threadRoot) {
      await postElicitationInfo(
        evt.room_id,
        threadRoot,
        `Question \`${parsed.requestId}\` is not open in this thread — reply in the question's thread.`,
      )
      return true
    }
    if (!meta) {
      // A terminal record whose correlation was already cleaned up: a late
      // answer. Tell the sender it is stale rather than silently dropping it.
      sendElicitationRejected(record, evt.event_id, 'stale')
      return true
    }
    const guarded = await guardElicitationAnswer(evt, parsed.requestId)
    if (!guarded) return true

    if (parsed.action !== 'answer') {
      await finishElicitation(evt, parsed.requestId, guarded.record, { action: parsed.action })
      return true
    }
    const answer = contentFromAnswer(guarded.record.requestedSchema, parsed.value ?? '')
    if (!answer.ok) {
      await rejectElicitationInvalid(parsed.requestId, guarded.record, evt.event_id, { _: answer.error }, `⚠️ ${answer.error}`)
      return true
    }
    const v = validateElicitationContent(guarded.record.requestedSchema, answer.content)
    if (!v.ok) {
      await rejectElicitationInvalid(
        parsed.requestId,
        guarded.record,
        evt.event_id,
        v.errors,
        `⚠️ ${formatElicitationErrors(v.errors)}`,
      )
      return true
    }
    await finishElicitation(evt, parsed.requestId, guarded.record, { action: 'accept', content: v.content })
    return true
  }

  agents.onApprovalRequest = async (name, req) => {
    const handle = approvals.register(name, (req as { sessionId: string }).sessionId, req, {
      timeoutMs: agents.getApprovalTimeoutMs(name),
    })
    return handle.decisionPromise
  }

  approvals.on('registered', (handle: RegisteredApproval) => {
    const ctx = sessions.get(handle.sessionId)
    if (!ctx) return
    const content: Record<string, unknown> = {
      approval_id: handle.approvalId,
      session_id: handle.sessionId,
      tool_call_id: handle.toolCallId,
      options: handle.options,
    }
    content['m.relates_to'] = {
      rel_type: 'm.thread',
      event_id: ctx.threadRoot,
    }
    if (handle.toolKind !== undefined) content.tool_kind = handle.toolKind
    if (handle.toolTitle !== undefined) content.tool_title = handle.toolTitle
    if (handle.toolInput !== undefined) content.tool_input = handle.toolInput
    if (handle.permissionMessage !== undefined) content.permission_message = handle.permissionMessage
    if (handle.codeMode) content.code_mode = true
    if (handle.gatedCalls !== undefined) content.gated_calls = handle.gatedCalls
    approvalMeta.set(handle.approvalId, {
      roomId: ctx.roomId,
      threadRoot: ctx.threadRoot,
      asUserId: ctx.agent.userId,
    })
    void (async () => {
      try {
        const { event_id, noticeEventId } = await sendActivity({
          roomId: ctx.roomId,
          asUserId: ctx.agent.userId,
          eventType: 'dev.zooid.approval_request',
          content: boundApprovalContent(content),
          threadRoot: ctx.threadRoot,
          agentName: ctx.agent.name,
        })
        // Both the custom event and its mirror are valid reaction targets.
        approvalByEvent.set(event_id, handle.approvalId)
        if (noticeEventId) approvalByEvent.set(noticeEventId, handle.approvalId)
        // Seed the two answers as reactions on the visible prompt, so the owner
        // can answer with one tap instead of typing `approve <id>`. Tapping a
        // reaction does not wake an agent by itself, so the prompt also tells
        // the reader to reply — the reaction is recorded first, the reply is
        // what resumes the turn.
        const seedTarget = noticeEventId ?? event_id
        for (const [index, key] of [APPROVE_REACTION, DENY_REACTION].entries()) {
          void client
            .sendCustomEvent({
              roomId: ctx.roomId,
              asUserId: ctx.agent.userId,
              eventType: 'm.reaction',
              content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: seedTarget, key } },
              txnId: `seed-reaction-${handle.approvalId}-${index}`,
            })
            .catch((err) =>
              console.warn('[matrix] approval seed reaction failed:', err),
            )
        }
      } catch (err) {
        console.warn(`[matrix] approval_request send failed:`, err)
      }
    })()
  })

  // Drop correlation state as soon as an approval leaves the pending map, so a
  // late reaction cannot resolve a different approval and the maps don't grow.
  approvals.on('resolved', ({ approvalId }: { approvalId: string }) => forgetApproval(approvalId))
  approvals.on('timeout', ({ approvalId }: { approvalId: string }) => forgetApproval(approvalId))

  function reportTurnFailure(agent: AgentBinding, input: TurnInput, err: unknown): void {
    console.error(`[matrix] runTurn failed for ${agent.name}:`, err)
    const c = classify(err)
    const body = toErrorBody(
      {
        kind: 'error',
        agentId: agent.name,
        sessionId: null,
        turnId: null,
        code: c.code,
        message: err instanceof Error ? err.message : String(err),
        detail: err instanceof Error && err.stack ? err.stack.slice(0, 2000) : undefined,
        transient: c.transient,
        acp_error: c.acp_error,
      },
      input.threadRoot,
    )
    void client
      .sendCustomEvent({
        roomId: input.roomId,
        asUserId: agent.userId,
        eventType: 'dev.zooid.error',
        content: body,
      })
      .catch((e) => console.warn(`[matrix:${agent.name}] dev.zooid.error send failed:`, e))
    void sendMirrorNotice(client, {
      roomId: input.roomId,
      asUserId: agent.userId,
      threadRoot: input.threadRoot,
      eventType: 'dev.zooid.error',
      content: body,
    })
  }

  function enqueueTurn(agent: AgentBinding, input: TurnInput): Promise<void> {
    const key = `${agent.name}::${input.sessionKey}`
    const chained = (turnQueues.get(key) ?? Promise.resolve())
      .then(() => runTurn(agent, input))
      .then(() => {
        let st = threadStates.get(input.threadRoot)
        if (!st) {
          st = {
            participants: [],
            rootMentions: [],
            callers: {},
            handoffs: {},
          }
          threadStates.set(input.threadRoot, st)
        }
        if (st.participants.at(-1) !== agent.name) st.participants.push(agent.name)
      })
      .catch((err) => reportTurnFailure(agent, input, err))
    turnQueues.set(key, chained)
    void chained.finally(() => {
      if (turnQueues.get(key) === chained) turnQueues.delete(key)
    })
    return chained
  }

  // Matrix rejects a thread relation whose parent event itself carries a
  // relation ("Cannot start threads from an event with a relation"): a
  // top-level message that is a reply (`m.in_reply_to`) or an edit
  // (`m.replace`) can therefore never be the thread root the daemon replies
  // under. Walk the relation chain to the first event that can be one — the
  // thread root for an `m.thread` relation, or the first relation-free
  // ancestor otherwise — and fall back to the starting event only when the
  // chain cannot be resolved (no room, no member to read as, fetch failed).
  const relationRootCache = new Map<string, string>()
  const RELATION_ROOT_MAX_HOPS = 8

  async function resolveThreadRoot(evt: MatrixEvent): Promise<string | undefined> {
    const ownId = evt.event_id
    if (!ownId) return undefined
    const thread = inboundThreadRoot(evt)
    if (thread) return thread
    const cached = relationRootCache.get(ownId)
    if (cached) return cached
    // Impersonate an agent in this room; AS reads require room membership.
    const asUser = (
      bindings.find((b) => b.rooms.some((r) => r.alias === evt.room_id)) ?? bindings[0]
    )?.userId
    let rootId = ownId
    let content = evt.content
    for (let hop = 0; hop < RELATION_ROOT_MAX_HOPS; hop++) {
      const rel = content?.['m.relates_to']
      if (!rel?.rel_type) break
      const parentId = rel.event_id
      if (!parentId) break
      if (rel.rel_type === 'm.thread') {
        rootId = parentId
        break
      }
      // A non-thread relation: the referenced event may be relation-free.
      if (!evt.room_id || !asUser) break
      rootId = parentId
      const parent = await client
        .fetchEvent(evt.room_id, parentId, asUser)
        .catch(() => null)
      if (!parent) break
      content = parent.content as MatrixEvent['content']
    }
    relationRootCache.set(ownId, rootId)
    if (relationRootCache.size > SEEN_EVENT_CAP) {
      const first = relationRootCache.keys().next().value
      if (first !== undefined) relationRootCache.delete(first)
    }
    return rootId
  }

  /**
   * Cancel every live session bound to a thread and close its open task.
   * Shared by the `dev.zooid.interrupt` custom event and the typed `/interrupt`
   * command. A live session is cancelled through the agent registry and reports
   * ACP's `cancelled` stop reason at its turn boundary; a restored/no-session
   * task has no such boundary, so it is closed here. Returns the agent user ids
   * that were targeted, for the confirmation notice.
   */
  async function interruptThread(input: {
    threadRoot: string
    reason?: string
    roomId?: string
  }): Promise<{ agentUserIds: string[] }> {
    const { threadRoot, reason, roomId } = input
    // Release any deferred return the interrupt supersedes, whichever entry
    // point fired (custom `dev.zooid.interrupt` event or typed `/interrupt`).
    returns.interrupt(threadRoot)
    const targets: Array<{ sessionId: string; agent: string }> = []
    for (const [sessionId, ctx] of sessions) {
      if (ctx.threadRoot === threadRoot) {
        targets.push({ sessionId, agent: ctx.agent.name })
      }
    }
    for (const t of targets) {
      console.log(
        `[matrix] interrupt session=${t.sessionId} agent=${t.agent} thread=${threadRoot}` +
          ` room=${roomId ?? '?'}` +
          (reason ? ` reason=${reason}` : ''),
      )
      await agents.cancelSession(t.agent, t.sessionId).catch((err) => {
        console.error(`[matrix] cancelSession(${t.agent}, ${t.sessionId}) failed:`, err)
      })
    }
    // A live session will report ACP's `cancelled` stop reason and finish in
    // its turn boundary, preserving any prose it already emitted. A
    // restored/no-session task has no such boundary, so close it here.
    const task = taskRegistry.taskForRoot(threadRoot)
    if (task?.phase === 'open' && !targets.some((t) => t.agent === task.assignee)) {
      const assignee = bindingFor(task.assignee)
      if (assignee) {
        await finishTask(task, {
          agent: assignee,
          completion: { agent: assignee.name, thread_id: threadRoot, status: 'cancelled' },
        })
      }
    }
    return {
      agentUserIds: targets
        .map((t) => bindingFor(t.agent)?.userId)
        .filter((id): id is string => Boolean(id)),
    }
  }

  /**
   * Post the in-thread `/interrupt` acknowledgement. Sent as a mirror notice
   * (`TURN_MIRROR_MARKER`) so `route()` never treats the confirmation itself as
   * content and wakes an agent again.
   */
  async function postInterruptNotice(
    roomId: string,
    threadRoot: string,
    asUserId: string | undefined,
    actor: string | undefined,
  ): Promise<void> {
    const sender = asUserId ?? firstAgentUserIdForRoom(roomId)
    if (!sender) return
    const who = actor?.replace(/^@/, '').split(':')[0] || 'user'
    await client
      .sendMessage({
        roomId,
        asUserId: sender,
        threadRoot,
        content: {
          msgtype: 'm.notice',
          body: `⏹ interrupted by ${who}`,
          [TURN_MIRROR_MARKER]: true,
        },
      })
      .catch((e) => console.warn('[matrix] interrupt notice send failed:', e))
  }

  /**
   * A human typing `/interrupt` (or a bare `stop` / `stopp`) in a stock client.
   * Returns true when the message was consumed as the command (so it is not
   * routed as a prompt). Our own agents are ignored — an agent turn that emits
   * the command as prose must not cancel a peer (or itself) and ripple into a
   * loop.
   */
  async function maybeHandleInterruptMessage(evt: MatrixEvent): Promise<boolean> {
    if (!isInterruptTrigger(evt.content?.body)) return false
    if (evt.sender && ourBotUserIds.has(evt.sender)) return true
    if (!evt.room_id) return true
    // A top-level `/interrupt` carries no thread relation; under the same
    // agent-promotion rule a top-level message uses, its own event id is the
    // root.
    const threadRoot = inboundThreadRoot(evt) ?? evt.event_id
    if (!threadRoot) return true
    console.log(`[matrix] inbound /interrupt in ${evt.room_id} thread=${threadRoot}`)
    const { agentUserIds } = await interruptThread({
      threadRoot,
      reason: 'user_initiated',
      roomId: evt.room_id,
    })
    await postInterruptNotice(evt.room_id, threadRoot, agentUserIds[0], evt.sender)
    return true
  }

  let workforceSpaceId: string | undefined

  async function handleInboundEvent(evt: MatrixEvent): Promise<void> {
    if (evt.event_id) {
      if (seenEventIds.has(evt.event_id)) {
        return
      }
      seenEventIds.add(evt.event_id)
      if (seenEventIds.size > SEEN_EVENT_CAP) {
        const first = seenEventIds.values().next().value
        if (first !== undefined) seenEventIds.delete(first)
      }
    }
    if (
      evt.origin_server_ts !== undefined &&
      evt.origin_server_ts < cutoffTs &&
      evt.type === 'm.room.message'
    ) {
      console.log(
        `[matrix] dropping stale message event ${evt.event_id} ` +
          `(ts=${evt.origin_server_ts}, daemon started at ${cutoffTs + STARTUP_GRACE_MS})`,
      )
      return
    }
    if (evt.type === 'dev.zooid.workforce') {
      if (evt.room_id === workforceSpaceId && evt.state_key !== undefined)
        workforce.apply(evt.state_key, evt.content)
      return
    }
    if (evt.type === 'm.room.member' && evt.content?.membership === 'invite') {
      const target = evt.state_key
      const inviter = evt.sender
      if (
        target &&
        evt.room_id &&
        ourBotUserIds.has(target) &&
        (!inviter || !ourBotUserIds.has(inviter))
      ) {
        console.log(
          `[matrix] declining ad-hoc invite for ${target} in ${evt.room_id} ` +
            `from ${inviter ?? 'unknown'}`,
        )
        await client
          .leaveRoom(evt.room_id, target, { reason: DECLINE_REASON })
          .catch((err) =>
            console.warn(`[matrix] leaveRoom(${evt.room_id}, ${target}) failed:`, err),
          )
      }
      return
    }
    if (evt.type === 'dev.zooid.session_reset') {
      // Spec § /clear: room-scope reset is unsupported. Only thread-scoped
      // resets carry a thread relation; drop bare room-level resets silently.
      const relates = evt.content?.['m.relates_to'] as
        | { rel_type?: string; event_id?: string }
        | undefined
      const threadRoot =
        relates?.rel_type === 'm.thread' && relates.event_id ? relates.event_id : undefined
      if (!threadRoot) {
        console.log('[matrix] dropping dev.zooid.session_reset without thread relation')
        return
      }
      console.log(`[matrix] inbound dev.zooid.session_reset in ${evt.room_id} thread=${threadRoot}`)
      // /clear must not allow a pre-reset deferred return to wake an agent up
      // later via either its old turn.end or the fallback timer.
      returns.dropThread(threadRoot)
      // Spec § Cancellation: clearing cancels a waiting turn's questions and the
      // turn itself before its memory is replaced. Sessions without an open
      // question are left alone (ZOD039 behaviour unchanged).
      if (elicitations) {
        for (const [sessionId, ctx] of [...sessions]) {
          if (ctx.threadRoot !== threadRoot || elicitations.countForSession(sessionId) === 0) continue
          elicitations.cancelSession(sessionId, 'clear')
          await agents.cancelSession(ctx.agent.name, sessionId).catch((err) => {
            console.error(`[matrix] cancelSession(${ctx.agent.name}, ${sessionId}) on clear failed:`, err)
          })
        }
      }
      // [[ZOD092]] No open handoff in this thread survives a reset.
      for (const k of [...openHandoffs.keys()]) if (k.endsWith(`::${threadRoot}`)) openHandoffs.delete(k)
      // [[ZOD071]]: a thread's sessions are the thread-level one plus one per
      // handoff arc — end them all. Reset events aren't m.room.message, so
      // the self-heal rebuild above doesn't cover them; rebuild here if the
      // daemon restarted since the arcs were minted.
      if (!threadStates.has(threadRoot) && evt.room_id) {
        try {
          threadStates.set(
            threadRoot,
            await rebuildThreadState(client, evt.room_id, threadRoot, bindings, workforce.agentIds),
          )
        } catch (err) {
          console.warn(`[matrix] failed to rebuild threadState for reset ${threadRoot}:`, err)
        }
      }
      const st = threadStates.get(threadRoot)
      const cleanup: Array<{ name: string; key: string; result: Promise<void> }> = []
      for (const a of bindings) {
        cleanup.push({
          name: a.name,
          key: threadRoot,
          result: Promise.resolve().then(() => agents.endSession(a.name, threadRoot)),
        })
        taskRegistry.bumpGeneration(a.name, threadRoot)
        for (const arc of st?.handoffs[a.userId] ?? []) {
          const key = composeHandoffKey(threadRoot, arc)
          cleanup.push({
            name: a.name,
            key,
            result: Promise.resolve().then(() => agents.endSession(a.name, key)),
          })
          taskRegistry.bumpGeneration(a.name, key)
        }
      }
      const results = await Promise.allSettled(cleanup.map((item) => item.result))
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          console.warn(`[matrix] session reset cleanup failed for ${cleanup[index]!.name}/${cleanup[index]!.key}:`, result.reason)
        }
      })
      // NB: keep threadStates intact. Per ZOD039 § /clear, only the agent's
      // session memory is wiped — thread-routing state (participants /
      // root-mentions) must survive so the next bare reply still routes to
      // the most-recently-posting agent under the same sessionKey.
      return
    }
    if (evt.type === 'dev.zooid.interrupt') {
      const content = (evt.content ?? {}) as {
        session_id?: string
        reason?: string
      }
      // Thread-relation form (client-friendly): /interrupt in a thread sends
      // an empty event with `m.relates_to: thread/<root>`. Cancel every
      // session whose threadRoot matches.
      const relates = evt.content?.['m.relates_to'] as
        | { rel_type?: string; event_id?: string }
        | undefined
      const threadRoot =
        relates?.rel_type === 'm.thread' && relates.event_id ? relates.event_id : undefined
      if (threadRoot) {
        await interruptThread({ threadRoot, reason: content.reason, roomId: evt.room_id })
        return
      }
      // Legacy form: explicit session_id in content.
      if (!content.session_id) {
        console.warn(`[matrix] dev.zooid.interrupt missing session_id (event_id=${evt.event_id})`)
        return
      }
      const ctx = sessions.get(content.session_id)
      if (!ctx) {
        return
      }
      console.log(
        `[matrix] interrupt session=${content.session_id} agent=${ctx.agent.name}` +
          (content.reason ? ` reason=${content.reason}` : ''),
      )
      returns.interrupt(ctx.threadRoot)
      await agents.cancelSession(ctx.agent.name, content.session_id).catch((err) => {
        console.error(
          `[matrix] cancelSession(${ctx.agent.name}, ${content.session_id}) failed:`,
          err,
        )
      })
      return
    }
    if (evt.type === ElicitationEventType.Response) {
      await handleElicitationResponse(evt)
      return
    }
    // Our own request/resolved/rejected echoes are control events, never prompts.
    if (
      evt.type === ElicitationEventType.Request ||
      evt.type === ElicitationEventType.Resolved ||
      evt.type === ElicitationEventType.Rejected
    ) {
      return
    }
    if (evt.type === 'dev.zooid.approval_response') {
      // Agents never legitimately answer their own permission request — only a
      // human (via the Zooid client) does. Ignore a bot sender so an agent
      // cannot self-approve through this legacy path either.
      if (evt.sender && ourBotUserIds.has(evt.sender)) return
      const content = (evt.content ?? {}) as {
        approval_id?: string
        session_id?: string
        decision?: string
        option_id?: string
      }
      if (!content.session_id || !content.approval_id || !content.decision) return
      const decision = content.option_id
        ? { decision: content.decision, optionId: content.option_id }
        : { decision: content.decision }
      const ok = approvals.resolve(content.session_id, content.approval_id, decision as never)
      if (!ok) console.warn(`[matrix] unknown approval ${content.approval_id}`)
      return
    }

    // Interactive approvals from a stock client: a 👍/👎 reaction on the
    // approval message, or a plain `approve <id>` / `deny <id>` message. These
    // never reach the router — an approval command is not a prompt.
    if (evt.type === 'm.reaction' && (await handleApprovalReaction(evt))) {
      return
    }
    if (evt.type === 'm.room.message' && (await maybeHandleApprovalMessage(evt))) {
      return
    }
    // Daemon-side SSH approval gate: owner reactions on prompt/receipt messages
    // and a `revoke` reply in the thread. Non-owners are ignored by the
    // controller; these are never routed to an agent.
    if (
      approvalGateController &&
      evt.type === 'm.reaction' &&
      (await approvalGateController.handleReaction(evt))
    ) {
      return
    }
    if (
      approvalGateController &&
      evt.type === 'm.room.message' &&
      (await approvalGateController.handleMessage(evt))
    ) {
      return
    }
    // Interactive elicitation from a stock client: a number-keycap reaction on
    // the question's notice, or an `answer/decline/cancel <id>` reply. Neither
    // is a prompt, so they never reach the router.
    if (evt.type === 'm.reaction' && (await handleElicitationReaction(evt))) {
      return
    }
    if (evt.type === 'm.room.message' && (await maybeHandleElicitationMessage(evt))) {
      return
    }
    // A human typing `/interrupt` (or a bare `stop` / `stopp`) is a command,
    // not a prompt: cancel the thread's sessions/task and never enqueue a turn.
    // Agents' own command prose is swallowed so it cannot loop.
    if (evt.type === 'm.room.message' && (await maybeHandleInterruptMessage(evt))) {
      return
    }
    logInbound(evt)

    // The callee's turn boundary: the daemon sends this only after that turn's
    // whole send queue has drained, so every message it produced has already
    // arrived above. Release the return it was holding.
    if (evt.type === 'dev.zooid.turn.end') {
      const endedRoot = inboundThreadRoot(evt)
      // [[ZOD092]] Keyed by the Matrix sender, which the homeserver
      // authenticates: a forged turn.end from anyone else names a different
      // MXID and releases nothing. Local and remote callees alike.
      if (endedRoot && evt.sender) returns.turnEnded(evt.sender, endedRoot)
      return
    }

    // [[ZOD088]] Tool activity is liveness: it re-arms a timed hold's fallback.
    // These events never route, so nothing below applies to them.
    if (ACTIVITY_EVENTS.has(evt.type ?? '')) {
      const root = inboundThreadRoot(evt)
      if (evt.sender && root) returns.activity(evt.sender, root)
      return
    }

    // Capture media events in the pending store; never route them to agents.
    if (
      evt.type === 'm.room.message' &&
      isMediaMsgtype(evt.content?.msgtype) &&
      evt.room_id &&
      evt.event_id &&
      evt.sender &&
      evt.content?.url &&
      !bindings.some((b) => b.userId === evt.sender)
    ) {
      pendingMedia.add(evt.room_id, inboundThreadRoot(evt), {
        eventId: evt.event_id,
        sender: evt.sender,
        msgtype: evt.content.msgtype as string,
        body: (evt.content.body as string | undefined) ?? '',
        filename: evt.content.filename as string | undefined,
        url: evt.content.url as string,
        info: evt.content.info as PendingMediaItem['info'],
      })
      return
    }

    // Agent-promotion: top-level inbound event becomes the thread root.
    // For in-thread messages the existing root is preserved; for a reply or an
    // edit the chain is walked to a root Matrix will accept (see
    // `resolveThreadRoot`).
    const promotedRoot = await resolveThreadRoot(evt)
    // Self-heal: if this is a thread reply but we have no in-memory state
    // for the root (e.g. daemon was just restarted), reconstruct it by
    // fetching the thread root + relations from the server.
    const inboundRel = inboundThreadRoot(evt)
    if (
      evt.type === 'm.room.message' &&
      inboundRel &&
      !threadStates.has(inboundRel) &&
      evt.room_id
    ) {
      try {
        const rebuilt = await rebuildThreadState(
          client,
          evt.room_id,
          inboundRel,
          bindings,
          workforce.agentIds,
        )
        threadStates.set(inboundRel, rebuilt)
        console.log(
          `[matrix] rebuilt threadState for ${inboundRel}: participants=${rebuilt.participants.join(',')} rootMentions=${rebuilt.rootMentions.join(',')}`,
        )
      } catch (err) {
        console.warn(`[matrix] failed to rebuild threadState for ${inboundRel}:`, err)
      }
    }
    const startField = evt.content?.[THREAD_START_FIELD] as ThreadStartContent | undefined
    if (startField?.attempt_id && !inboundRel && evt.event_id)
      taskRegistry.adopt(startField.attempt_id, evt.event_id)
    if (evt.content?.[THREAD_RESULT_FIELD] !== undefined) return
    const taskRec = promotedRoot ? taskRegistry.taskForRoot(promotedRoot) : undefined
    // Only an *open* task makes this a task thread. A closed task's root stays
    // in the registry (trust checks), but its thread must route — and return —
    // like an ordinary one ([[ZOD092]] / #100). Treating it as a task here
    // suppressed both the call edge's `returns.open` and `isReturnRoute`, so an
    // in-thread handoff from a closed task's thread woke its callee but never
    // returned.
    const taskCtx =
      taskRec && taskRec.phase === 'open'
        ? {
            assignee: taskRec.assignee,
            isRoot: !inboundRel && evt.event_id === taskRec.threadRoot,
          }
        : undefined
    // Another workstation's agent posting makes it the thread's last poster,
    // so a human's bare reply goes to it and not to our last local poster.
    // Our own agents are recorded at their turn end (enqueueTurn).
    const inboundState = inboundRel ? threadStates.get(inboundRel) : undefined
    if (
      inboundState &&
      evt.type === 'm.room.message' &&
      evt.sender &&
      isRemoteAgent(evt.sender, evt.content?.msgtype, bindings, workforce.agentIds) &&
      inboundState.participants.at(-1) !== evt.sender
    )
      inboundState.participants.push(evt.sender)
    let matches = route(evt, bindings, threadStates, taskCtx, workforce.agentIds)
    // In a delegated task, agent-to-agent messages dispatch only when the
    // outgoing flush registered a matching invocation. This prevents a
    // circular handoff that was visibly refused from still waking its target.
    // Only while the task is open: handoff() registers invocations only then,
    // so a closed task's thread routes like an ordinary thread.
    if (
      taskCtx &&
      taskRec!.phase === 'open' &&
      !taskCtx.isRoot &&
      evt.event_id &&
      bindings.some((b) => b.userId === evt.sender)
    ) {
      let invocation = invocations.byCallEvent(evt.event_id)
      // The sync echo of a handoff can arrive before its send resolves, so
      // handoff() hasn't attached the event id yet. Match on the call_id the
      // event carries and attach it here instead.
      const call = readHandoff(evt.content)
      if (!invocation && call && call.caller === evt.sender) {
        invocation = invocations.byCallId(call.call_id)
        if (invocation && !invocation.callEventId)
          invocations.attachCallEvent(
            invocation.invocationId,
            evt.event_id,
            composeHandoffKey(inboundRel ?? evt.event_id, evt.event_id),
          )
      }
      matches = invocation ? matches.filter((match) => match.name === invocation!.calleeAgent) : []
    }
    // [[ZOD039]] A return fires at the callee's turn boundary, not per message.
    // Every tool call forces a buffer flush, so one turn posts many
    // `m.room.message`s; routing each as a return woke the caller once per
    // chunk and the pair read as re-triggering each other. Hold them and let
    // the sender's `dev.zooid.turn.end` release the lot as a single wake.
    if (evt.type === 'm.room.message' && promotedRoot && evt.room_id && evt.sender) {
      const senderIsAgentId = isLocal(evt.sender) || workforce.agentIds.has(evt.sender)
      if (senderIsAgentId) {
        const st = threadStates.get(promotedRoot)
        const held = matches.filter((m) => isReturnRoute(evt, m, st))
        if (held.length > 0) {
          matches = matches.filter((m) => !held.includes(m))
          returns.hold(evt.sender, promotedRoot, evt.room_id, held, evt.content?.body, {
            remote: !isLocal(evt.sender),
          })
          console.log(
            `[matrix] holding return ${agentName(evt.sender)} → ${held.map((m) => m.name).join(',')} ` +
              `until turn end (thread=${promotedRoot})`,
          )
        }
      }
    }

    // Suppress the no-match warning for events sent by our own bots.
    const senderIsBot = bindings.some((b) => b.userId === evt.sender)
    if (evt.type === 'm.room.message' && matches.length === 0 && !senderIsBot) {
      console.warn(
        `[matrix] no agent matched message in ${evt.room_id} from ${evt.sender}` +
          ` (bindings: ${bindings.map((b) => `${b.name}@${b.userId}[${b.trigger}]`).join(', ')})`,
      )
    }
    // [[ZOD092]] Call edges come only from structured handoffs, keyed by MXID,
    // whichever workstations the two ends live on — so every daemon holds the
    // whole call graph and acts on the edges where it hosts an end. Recorded
    // BEFORE dispatch: the callee's session key is the arc minted here.
    const handoff = readHandoff(evt.content)
    const callEdge =
      handoff && evt.type === 'm.room.message' && handoff.caller === evt.sender && promotedRoot
        ? handoff
        : undefined
    if (promotedRoot && (matches.length > 0 || callEdge)) {
      let st = threadStates.get(promotedRoot)
      if (!st) {
        st = { participants: [], rootMentions: [], callers: {}, handoffs: {} }
        // Record who rooted the thread, but only when this event *is* the
        // root (a top-level trigger). An in-thread reply that promotes a new
        // state has its root recovered by rebuildThreadState instead.
        if (evt.event_id === promotedRoot) {
          if (evt.sender) st.rootSender = evt.sender
          if (evt.content?.['dev.zooid.trigger'] !== undefined) st.rootIsTrigger = true
        }
        threadStates.set(promotedRoot, st)
      }
      if (taskCtx?.isRoot) {
        if (!st.rootMentions.includes(taskRec!.assignee)) st.rootMentions.push(taskRec!.assignee)
      } else {
        const senderIsAgentId =
          !!evt.sender && (isLocal(evt.sender) || workforce.agentIds.has(evt.sender))
        if (!senderIsAgentId) {
          const msgMentions = new Set(extractMentions(evt as never))
          for (const a of bindings)
            if (msgMentions.has(a.userId) && !st.rootMentions.includes(a.name))
              st.rootMentions.push(a.name)
        }
        if (
          callEdge &&
          callEdge.callee !== callEdge.caller &&
          !wouldCycleCallers(st.callers, callEdge.callee, callEdge.caller)
        ) {
          st.callers[callEdge.callee] = callEdge.caller
          if (evt.event_id) {
            const arcs = (st.handoffs[callEdge.callee] ??= [])
            if (!arcs.includes(evt.event_id)) arcs.push(evt.event_id)
          }
          // [[ZOD088]] The caller's daemon owns the return: open the callee's
          // pending return here, and keep the caller's own return (if it is
          // itself serving a call) pending on this one.
          if (!taskCtx && evt.room_id) {
            const callerBinding = bindings.find((b) => b.userId === callEdge.caller)
            if (callerBinding?.trigger === 'mention')
              returns.open(callEdge.callee, promotedRoot, evt.room_id, callerBinding, {
                remote: !isLocal(callEdge.callee),
                callerSessionKey: sessionKeyFor(
                  callerBinding.userId,
                  promotedRoot,
                  threadStates.get(promotedRoot),
                ),
              })
            returns.markDelegated(callEdge.caller, promotedRoot)
          }
        }
      }
    }
    for (const a of matches) {
      console.log(`[matrix] → ${a.name} (${a.userId})`)
      if (!promotedRoot || !evt.room_id) continue
      const sessionKey = sessionKeyFor(a.userId, promotedRoot, threadStates.get(promotedRoot))
      const taskEnvelope =
        taskCtx?.isRoot && a.name === taskRec!.assignee
          ? { parentAgent: taskRec!.parent.agent }
          : undefined
      void enqueueTurn(a, {
        roomId: evt.room_id,
        threadRoot: promotedRoot,
        sessionKey,
        event: evt,
        ...(taskEnvelope ? { taskEnvelope } : {}),
      })
    }
  }

  const app = new Hono()

  function authOk(authHeader: string | undefined): boolean {
    const h = authHeader ?? ''
    if (!h.startsWith('Bearer ')) return false
    const got = h.slice(7)
    if (got.length !== hsToken.length) return false
    return timingSafeEqual(Buffer.from(got), Buffer.from(hsToken))
  }

  app.put('/_matrix/app/v1/transactions/:txnId', async (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ errcode: 'M_FORBIDDEN' }, 403)
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      events?: MatrixEvent[]
    }
    for (const evt of body.events ?? []) {
      await handleInboundEvent(evt)
    }
    return c.json({})
  })

  app.get('/_matrix/app/v1/users/:userId', (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ errcode: 'M_FORBIDDEN' }, 403)
    }
    return c.json({})
  })
  app.get('/_matrix/app/v1/rooms/:alias', (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ errcode: 'M_FORBIDDEN' }, 403)
    }
    return c.json({ errcode: 'M_NOT_FOUND' }, 404)
  })
  app.post('/_matrix/app/v1/ping', (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ errcode: 'M_FORBIDDEN' }, 403)
    }
    return c.json({})
  })
  app.get('/healthz', (c) => c.text('ok'))

  /**
   * Resolve the configured `status_room` to a canonical room id, or null when
   * unset or unresolvable. Accepts a room id (`!…`), an alias (`#x` /
   * `#x:server`), or a display name (matched case-insensitively against the
   * rooms any agent is bound to). Aliases are expanded against the transport's
   * server name. Resolved once and cached; a null/throw logs a warning and the
   * caller falls back to the thread's room (the notice is never dropped).
   */
  async function resolveStatusRoom(agent: AgentBinding): Promise<string | null> {
    const raw = statusRoomOpt
    if (!raw) return null
    const cached = statusRoomCache.get(raw)
    if (cached !== undefined) return cached
    let resolved: string | null = null
    try {
      if (raw.startsWith('!')) {
        resolved = raw
      } else {
        const bare = raw.replace(/^#/, '')
        const localpart = bare.split(':')[0] ?? ''
        const mxid = botUserId ?? bindings[0]?.userId
        const server =
          serverNameOpt ?? (mxid && mxid.includes(':') ? mxid.slice(mxid.indexOf(':') + 1) : undefined)
        const aliases = new Set<string>()
        if (bare.includes(':')) aliases.add(`#${bare}`)
        if (localpart && server) aliases.add(`#${localpart}:${server}`)
        for (const alias of aliases) {
          const r = await client.resolveAlias(alias)
          if (r) {
            resolved = r
            break
          }
        }
        if (!resolved && localpart) {
          const target = localpart.toLowerCase()
          const roomIds = [...new Set(bindings.flatMap((b) => b.rooms.map((x) => x.alias)))]
          for (const roomId of roomIds) {
            const name = await client.fetchRoomName(roomId, agent.userId).catch(() => null)
            if (name?.toLowerCase() === target) {
              resolved = roomId
              break
            }
          }
        }
      }
    } catch (err) {
      console.warn(`[matrix] resolveStatusRoom(${raw}) failed:`, err)
      resolved = null
    }
    if (!resolved) {
      console.warn(`[matrix] status_room "${raw}" could not be resolved; using the thread room`)
    }
    statusRoomCache.set(raw, resolved)
    return resolved
  }

  /**
   * Opt-in top-level completion notice for a directly-addressed agent. Fires
   * only when *all* hold: the agent opted in, the turn is the thread master
   * (`sessionKey === threadRoot`), the thread is not a delegated task, the
   * thread has a resolvable mention target, the turn genuinely finished (no
   * outstanding invocation, pending human input or open handoff), it produced
   * output, and it did not fail. A failed turn stays silent rather than posting
   * a `⚠️` notice — the in-thread mirror line already marks the failure.
   *
   * The mention target is the thread root's author, whoever that is (a human,
   * or an agent that opened the thread). It is suppressed for trigger-stamped
   * roots (cron/brief/sweep), for the daemon/appservice bot itself, and for
   * configured trigger MXIDs; an unknown root author means silence.
   */
  async function announceThreadCompletion(input: {
    sessionId: string
    agent: AgentBinding
    roomId: string
    threadRoot: string
    sessionKey: string
    producedOutput: boolean
    failed: boolean
  }): Promise<void> {
    const { sessionId, agent, roomId, threadRoot, sessionKey, producedOutput, failed } = input
    if (!agent.announceThreadCompletion) return
    if (failed || !producedOutput) return
    if (sessionKey !== threadRoot) return
    if (taskRegistry.taskForRoot(threadRoot)) return
    const st = threadStates.get(threadRoot)
    if (!st) return
    const mentionUserId = st.rootSender
    if (!mentionUserId) return
    if (st.rootIsTrigger) return
    if (botUserId && mentionUserId === botUserId) return
    if (triggerUserIds.has(mentionUserId)) return
    if (invocations.outstandingFor(sessionKey).length > 0) return
    if (pendingInput.countFor(sessionKey) > 0) return
    if (openHandoffs.has(openKey(agent.userId, threadRoot))) return
    const eventId = lastThreadEventId.get(sessionId) ?? threadRoot
    // The notice may go to a dedicated status room; the mention and permalink
    // still refer to the thread, which lives in `roomId`.
    const targetRoomId = (await resolveStatusRoom(agent)) ?? roomId
    try {
      await client.sendMessage({
        roomId: targetRoomId,
        asUserId: agent.userId,
        content: threadCompletionContent({
          agentId: agent.name,
          summary: completionSummary(lastFlushed.get(sessionId)),
          permalink: matrixEventPermalink(roomId, eventId, permalinkServer(roomId)),
          mentionUserId,
          failed: false,
        }),
      })
    } catch (err) {
      console.warn(`[matrix:${agent.name}] completion notice send failed:`, err)
    }
  }

  async function runTurnBody(agent: AgentBinding, input: TurnInput): Promise<void> {
    const { roomId, threadRoot, sessionKey } = input
    // Agent-promotion: top-level inbound becomes a thread root via the agent's
    // first reply.
    // [[ZOD071]]: the session key is the agent's current handoff arc when it
    // has one, else the thread-level key. The raw threadRoot still travels
    // separately: outbound events relate to it, and it is the context ref so
    // zooid_get_history reads the real thread.
    // `let`: a wedged session is recovered by the registry on a *fresh* ACP
    // session (agents.onSessionRekey re-keys the per-session maps), so
    // everything after the prompt has to read the id the turn really ran on.
    let sessionId = await agents.ensureSession(agent.name, sessionKey, roomId, threadRoot)
    sessions.set(sessionId, { agent, roomId, threadRoot, sessionKey })
    buffers.set(sessionId, '')
    bufferMessageIds.delete(sessionId)
    flushedCounts.set(sessionId, 0)
    // Commands the shim advertised during ensureSession (session load/new)
    // arrived before the ctx above existed and were stashed — replay the latest
    // now that the session is fully registered, so the palette actually fills.
    const stashedCommands = pendingCommands.get(sessionId)
    if (stashedCommands) {
      pendingCommands.delete(sessionId)
      void agents.onEvent?.(agent.name, stashedCommands)
    }

    await typing.enter(roomId, agent, sessionId)

    let turnError: unknown
    let stopReason: StopReason | undefined
    let turnId: string | null | undefined
    try {
      const rawBody = input.event?.content?.body ?? ''
      const strippedPromptText = input.promptText ?? stripMention(rawBody, agent.userId)
      const promptText = input.taskEnvelope
        ? renderAssigneeEnvelope({
            parentAgent: input.taskEnvelope.parentAgent,
            prompt: strippedPromptText,
          })
        : strippedPromptText

      // Drain pending media for this sender+thread and prepend as ACP content blocks.
      const pendingItems = pendingMedia.drain(
        roomId,
        input.event ? inboundThreadRoot(input.event) : undefined,
        input.event?.sender ?? '',
      )
      const { blocks, pathLines } = await buildMediaBlocks(pendingItems, {
        agent,
        media: mediaClient,
        writeAttachmentFn,
        onError: (item, err) => {
          console.warn(`[matrix:${agent.name}] media_failed for ${item.body}:`, err)
          void sendMediaError(
            { agent, roomId, threadRoot },
            err,
            `Could not process attachment: ${item.body}`,
            client,
          )
        },
      })

      const fullPromptText = [promptText, ...pathLines].filter(Boolean).join('\n')
      const promptResult = await agents.prompt(agent.name, {
        threadId: sessionKey,
        channelId: roomId,
        contextThreadId: threadRoot,
        content: [...blocks, { type: 'text', text: fullPromptText }],
      })
      stopReason = promptResult.stopReason as StopReason
      if (promptResult.sessionId && promptResult.sessionId !== sessionId) {
        console.warn(
          `[matrix:${agent.name}] turn ran on recovered session ${promptResult.sessionId} (was ${sessionId})`,
        )
        sessionId = promptResult.sessionId
      }
      turnId = promptResult.turnId
      // Drain: the prompt promise resolves on the stopReason response, but
      // trailing chunks may still arrive (see DRAIN_* above). Wait until the
      // buffer is quiet for DRAIN_QUIET_MS, re-arming on each new chunk.
      //
      // Subtlety: some agents (opencode in particular) resolve `session/prompt`
      // *before* the agent_message_chunk stream starts. So the buffer can be
      // empty for several seconds after prompt resolves, and only then do the
      // chunks arrive. We can't break the drain just because the buffer is
      // empty — we have to wait for chunks to *start*, up to drainNoStreamMs
      // (a silent turn ends there). Once any content arrives, the "quiet for
      // drainQuietMs" rule kicks in, capped by drainMaxMs.
      const drainStart = Date.now()
      let drained = buffers.get(sessionId) ?? ''
      while (drainQuietMs > 0 && Date.now() - drainStart < drainMaxMs) {
        await delay(drainQuietMs)
        const next = buffers.get(sessionId) ?? ''
        // Stop when the buffer is quiet (unchanged) and either it holds the
        // final message to flush, or we already flushed a message this turn
        // (so an empty, quiet buffer means the turn is genuinely done — the
        // last message was flushed mid-stream). An unchanged *empty* buffer
        // with nothing flushed yet means the stream hasn't started; keep
        // waiting, but only up to drainNoStreamMs.
        const streamStarted = next.length > 0 || (flushedCounts.get(sessionId) ?? 0) > 0
        if (next === drained && streamStarted) break
        if (!streamStarted && Date.now() - drainStart >= drainNoStreamMs) break
        drained = next
      }
      // Flush the final assistant message — the one with no following messageId
      // change or out-of-band event to have triggered an earlier flush.
      flushBuffer(sessionId)
    } catch (err) {
      turnError = err
      throw err
    } finally {
      await typing.exit(roomId, agent, sessionId)
      // Wait for every queued send (mid-turn flushes, tool/plan events, final
      // flush) to settle before announcing the turn's end — and run this even
      // when the turn above threw, so the room never hangs on a spinner.
      await (sendQueue.get(sessionId) ?? Promise.resolve())
      // Finalize the per-turn mirror line (if the turn touched any tools) to
      // `✅ N tools · M files`, or `⚠️` when the turn failed. Done before the
      // turn.end below so the boundary lands after the finalized line.
      await finalizeTurnMirror(
        sessionId,
        sessions.get(sessionId) ?? { agent, roomId, threadRoot, sessionKey },
        turnError !== undefined,
      )
      const producedOutput = (flushedCounts.get(sessionId) ?? 0) > 0
      if (!producedOutput) {
        console.warn(
          `[matrix:${agent.name}] turn finished with empty buffer (session=${sessionId}); nothing sent to ${roomId}`,
        )
      }
      // Turn boundary for [[ZOD076]] and push notifications. Sent after the
      // send queue drains so it lands *after* the prose it announces — a
      // turn.end arriving first would notify the user to look at a room that
      // has nothing in it yet.
      await client
        .sendCustomEvent({
          roomId,
          asUserId: agent.userId,
          eventType: 'dev.zooid.turn.end',
          content: toTurnEndBody(
            {
              agentId: agent.name,
              sessionId,
              producedOutput,
              lastMessage: lastFlushed.get(sessionId),
              turnId,
              stopReason,
            },
            threadRoot,
          ),
        })
        .catch((e) => console.warn(`[matrix:${agent.name}] turn.end send failed:`, e))
      const task = taskRegistry.taskForRoot(threadRoot)
      const invocation = invocations.forCalleeSession(sessionKey)
      const isAssignee = task?.phase === 'open' && task.assignee === agent.name && task.threadRoot === sessionKey
      if (task?.phase === 'open' && (isAssignee || invocation?.state === 'outstanding')) {
        const decision = evaluateCompletion({
          agent: agent.name,
          threadId: isAssignee ? threadRoot : (invocation?.calleeSessionKey ?? sessionKey),
          stopReason,
          error: turnError,
          summary: isAssignee ? task.summary : undefined,
          prose: lastFlushed.get(sessionId),
          outstanding: invocations.outstandingFor(sessionKey).length,
          awaitingHuman: pendingInput.countFor(sessionKey),
        })
        if (decision.decision === 'finish') {
          if (isAssignee) await finishTask(task, { agent, completion: decision.completion })
          else if (invocation) returnInvocation(invocation, decision.completion, task)
        }
      }
      // Opt-in: a thread-master turn posts one top-level notice mentioning the
      // thread root's author and linking to the thread's latest message. Runs
      // after the task/evaluateCompletion block so a turn that just *became* a
      // task thread is excluded; before the map cleanup so it can still read
      // them.
      await announceThreadCompletion({
        sessionId,
        agent,
        roomId,
        threadRoot,
        sessionKey,
        producedOutput,
        failed: turnError !== undefined,
      })
      buffers.delete(sessionId)
      bufferMessageIds.delete(sessionId)
      flushedCounts.delete(sessionId)
      lastFlushed.delete(sessionId)
      lastThreadEventId.delete(sessionId)
      sendQueue.delete(sessionId)
      turnMirrors.delete(sessionId)
    }
  }

  // [[ZOD088]] A turn running here is closed by its own turn end; the return
  // fallback never races it. A turn blocked on an approval or a human answer
  // is still inside agents.prompt, so it counts as running too.
  async function runTurn(agent: AgentBinding, input: TurnInput): Promise<void> {
    returns.turnStarted(agent.userId, input.threadRoot)
    try {
      await runTurnBody(agent, input)
    } finally {
      returns.turnFinished(agent.userId, input.threadRoot)
    }
  }

  async function finishTask(
    task: TaskRecord,
    ctx: { agent: AgentBinding; completion: ThreadCompletion },
  ): Promise<void> {
    const threadId = task.threadRoot!
    const completion = ctx.completion
    if (!taskRegistry.close(task.taskId)) return
    // [[ZOD092]] Any pre-task caller's open handoff into this task thread.
    for (const k of [...openHandoffs.keys()]) if (k.endsWith(`::${threadId}`)) openHandoffs.delete(k)
    const cancelled = invocations.cancelForTask(task.taskId)
    pendingInput.cancelFor([threadId, ...cancelled.map((i) => i.calleeSessionKey).filter((x): x is string => Boolean(x))])
    await client.sendCustomEvent({
      roomId: task.roomId,
      asUserId: ctx.agent.userId,
      eventType: THREAD_RESULT_FIELD,
      content: {
        ...completion,
        'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
      },
    })
    if (task.summary && task.summary !== completion.output?.text)
      await client.sendMessage({
        roomId: task.roomId,
        asUserId: ctx.agent.userId,
        threadRoot: threadId,
        content: buildTextContent(task.summary),
      })
    if (task.notify === 'none') return
    const parent = bindingFor(task.parent.agent)
    // [[ZOD072]] A delegated task's result belongs in the task's own thread, not
    // the caller's. Post the notice there and wake the caller *in that thread*,
    // deriving the caller's session key from the task thread's state ([[ZOD071]])
    // rather than reusing task.parent.sessionKey, which is bound to the caller's
    // unrelated thread — the leak this path used to have. Mirrors returnInvocation.
    await client.sendMessage({
      roomId: task.roomId,
      asUserId: ctx.agent.userId,
      threadRoot: threadId,
      content: {
        msgtype: 'm.notice',
        body: renderCompletionPrompt(completion),
        [THREAD_RESULT_FIELD]: completion,
      },
    })
    // The guard tracks the task thread, not the spawning one: a `/clear` there
    // must not re-open the thread with a wake, while a reset of the spawning
    // thread must not swallow a result that belongs to the task thread.
    if (
      !parent ||
      taskRegistry.generationOf(task.parent.agent, threadId) !==
        (task.parent.taskThreadGeneration ?? 0)
    )
      return
    void enqueueTurn(parent, {
      roomId: task.roomId,
      threadRoot: threadId,
      sessionKey: sessionKeyFor(parent.userId, threadId, threadStates.get(threadId)),
      promptText: renderCompletionPrompt(completion),
    })
  }

  function returnInvocation(invocation: import('@zooid/core').InvocationRecord, completion: ThreadCompletion, task: TaskRecord): void {
    const resolved = invocations.resolve(invocation.invocationId)
    if (!resolved || task.phase !== 'open') return
    const caller = bindingFor(resolved.callerAgent)
    if (!caller || !task.threadRoot) return
    void enqueueTurn(caller, {
      roomId: task.roomId,
      threadRoot: task.threadRoot,
      sessionKey: resolved.callerSessionKey,
      promptText: renderInvocationReturn(completion),
    })
  }

  const taskActions: TaskActions = {
    async startTasks(caller, input) {
      const notify = input.notify ?? 'caller'
      const results: StartTaskResult[] = new Array(input.tasks.length)
      const callerBinding = bindingFor(caller.agentName)
      const enclosing = taskRegistry.enclosingTaskForRoot(caller.threadRoot)
      const admitted: Array<{
        index: number
        spec: StartTaskSpec
        rec: TaskRecord
      }> = []
      for (const [index, spec] of input.tasks.entries()) {
        if (!callerBinding) {
          results[index] = {
            agent: spec.agent,
            status: 'refused',
            reason: 'unknown_caller',
          }
          continue
        }
        if (enclosing) {
          results[index] = {
            agent: spec.agent,
            status: 'refused',
            reason:
              'depth_limit: this thread is itself a delegated task. Do the work here, or call zooid_handoff to hand off in this thread.',
          }
          continue
        }
        const admission = checkDelegable(spec.agent, caller.channelId, bindings)
        if (!admission.ok) {
          results[index] = {
            agent: spec.agent,
            status: 'refused',
            reason: admission.reason,
          }
          continue
        }
        const rec = taskRegistry.reserve({
          roomId: caller.channelId,
          assignee: spec.agent,
          notify,
          parent: {
            agent: caller.agentName,
            threadRoot: caller.threadRoot,
            sessionKey: caller.sessionKey,
            generation: taskRegistry.generationOf(caller.agentName, caller.sessionKey),
          },
        })
        if (!rec) {
          results[index] = {
            agent: spec.agent,
            status: 'refused',
            reason: `at_capacity: ${MAX_OPEN_TASKS_PER_ROOM} tasks are already open in this room. Wait for one to finish.`,
          }
          continue
        }
        admitted.push({ index, spec, rec })
      }
      await Promise.all(
        admitted.map(async ({ index, spec, rec }) => {
          const assignee = bindingFor(spec.agent)!
          const content = buildAssignmentContent({
            assigneeUserId: assignee.userId,
            prompt: spec.prompt,
            start: {
              version: 1,
              assignee: spec.agent,
              attempt_id: rec.attemptId,
              parent: {
                agent: rec.parent.agent,
                thread_root: rec.parent.threadRoot,
                session_key: rec.parent.sessionKey,
              },
              notify,
            },
          })
          const post = () =>
            client.sendMessage({
              roomId: caller.channelId,
              asUserId: callerBinding!.userId,
              content,
              txnId: rec.attemptId,
            })
          try {
            const { event_id } = await post()
            taskRegistry.activate(rec.taskId, event_id)
            results[index] = {
              agent: spec.agent,
              status: 'started',
              thread_id: event_id,
            }
          } catch {
            try {
              const { event_id } = await post()
              taskRegistry.activate(rec.taskId, event_id)
              results[index] = {
                agent: spec.agent,
                status: 'started',
                thread_id: event_id,
              }
            } catch (second) {
              const status = (second as { status?: number }).status
              if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
                taskRegistry.abandon(rec.taskId)
                results[index] = {
                  agent: spec.agent,
                  status: 'failed',
                  reason: `post_failed: ${String((second as Error).message)}`,
                }
              } else {
                taskRegistry.markUncertain(rec.taskId)
                results[index] = {
                  agent: spec.agent,
                  status: 'failed',
                  reason: `post_uncertain: ${String((second as Error).message)}`,
                  attempt_id: rec.attemptId,
                }
              }
            }
          }
        }),
      )
      return { results, notify, delivery: renderDelivery(notify) }
    },
    async completeTask(caller, input) {
      const summary = input.summary.trim()
      if (!summary) return { status: 'refused', reason: 'summary must be non-empty' }
      const rec = taskRegistry.openTaskFor(caller.agentName, caller.threadRoot)
      if (!rec || rec.threadRoot !== caller.sessionKey)
        return {
          status: 'refused',
          reason: 'no_open_task: this session is not the assignee of an open task',
        }
      if (invocations.outstandingFor(caller.sessionKey).length)
        return { status: 'refused', reason: 'outstanding_handoff: wait for delegated work to return' }
      return { status: taskRegistry.recordSummary(rec.taskId, summary) }
    },
    async describeRole(caller) {
      const enclosing = taskRegistry.enclosingTaskForRoot(caller.threadRoot)
      const openTask = taskRegistry.openTaskFor(caller.agentName, caller.threadRoot)
      return {
        is_task_assignee: openTask !== undefined && openTask.threadRoot === caller.sessionKey,
        can_start_task_threads: enclosing === undefined,
        can_handoff: bindingFor(caller.agentName) !== undefined,
      }
    },
    async handoff(caller, input: HandoffInput): Promise<HandoffOutput> {
      const callerBinding = bindingFor(caller.agentName)
      if (!callerBinding) return { status: 'refused', reason: 'unknown_caller' }
      const prompt = input.prompt.trim()
      if (!prompt) return { status: 'refused', reason: 'prompt must be non-empty' }
      const resolved = resolveHandoffTarget(input.agent, caller.channelId, handoffCandidates())
      if (!resolved.ok) return { status: 'refused', reason: resolved.reason }
      const target = resolved.target
      if (target.userId === callerBinding.userId)
        return { status: 'refused', reason: 'self: you cannot hand off to yourself' }
      const st = threadStates.get(caller.threadRoot)
      if (st && wouldCycleCallers(st.callers, target.userId, callerBinding.userId))
        return {
          status: 'refused',
          reason: `already_waiting_on_you: ${target.name} is waiting on your result. End your turn — your result returns to ${target.name} automatically.`,
        }
      const task = taskRegistry.taskForRoot(caller.threadRoot)
      const inTask = task?.phase === 'open'
      if (inTask && !isLocal(target.userId))
        return {
          status: 'refused',
          reason: 'remote_in_task: a task thread hands off only to agents on this workstation',
        }
      const key = openKey(callerBinding.userId, caller.threadRoot)
      const busy = inTask
        ? invocations.outstandingFor(caller.sessionKey).length > 0
        : openHandoffs.has(key)
      if (busy)
        return {
          status: 'refused',
          reason:
            'already_open: you already have a handoff open in this thread. End your turn and wait for it, or use zooid_start_task_threads for parallel work.',
        }
      const callId = randomUUID()
      const invocation = inTask
        ? invocations.open({
            taskId: task!.taskId,
            callerAgent: callerBinding.name,
            callerSessionKey: caller.sessionKey,
            calleeAgent: target.name,
            callId,
          })
        : undefined
      if (invocation) taskRegistry.clearSummary(task!.taskId)
      else openHandoffs.set(key, target.userId)

      const content = buildHandoffContent({
        callId,
        caller: callerBinding.userId,
        callee: target.userId,
        prompt,
      })
      // Post through the caller's own send queue, after any prose it flushed
      // before the tool call, so the thread reads in order.
      const liveSession = [...sessions].find(
        ([, c]) => c.agent.name === callerBinding.name && c.sessionKey === caller.sessionKey,
      )?.[0]
      if (liveSession) flushBuffer(liveSession)
      let eventId: string | undefined
      const send = async () => {
        const { event_id } = await client.sendMessage({
          roomId: caller.channelId,
          asUserId: callerBinding.userId,
          content,
          threadRoot: caller.threadRoot,
        })
        eventId = event_id
      }
      const tail = (liveSession ? (sendQueue.get(liveSession) ?? Promise.resolve()) : Promise.resolve()).then(send)
      if (liveSession) sendQueue.set(liveSession, tail.catch(() => {}))
      try {
        await tail
      } catch (err) {
        openHandoffs.delete(key)
        if (invocation) invocations.resolve(invocation.invocationId)
        return { status: 'refused', reason: `post_failed: ${String((err as Error).message)}` }
      }
      if (invocation && eventId)
        invocations.attachCallEvent(invocation.invocationId, eventId, composeHandoffKey(caller.threadRoot, eventId))
      return {
        status: 'started',
        call_id: callId,
        callee: target.userId,
        delivery: renderHandoffDelivery(target.name),
      }
    },
  }

  // Journal reconciliation happens after functions are initialized, but before
  // the daemon starts accepting work. A prior run has no ACP turn to supply a
  // terminal boundary, so publish its durable cancellation directly.
  queueMicrotask(() => {
    for (const task of interruptedTasks) {
      if (!task.threadRoot) continue
      const assignee = bindingFor(task.assignee)
      if (!assignee) continue
      const completion: ThreadCompletion = {
        agent: task.assignee, thread_id: task.threadRoot, status: 'cancelled', reason: 'interrupted_by_restart',
      }
      void client.sendCustomEvent({
        roomId: task.roomId, asUserId: assignee.userId, eventType: THREAD_RESULT_FIELD,
        content: { ...completion, 'm.relates_to': { rel_type: 'm.thread', event_id: task.threadRoot } },
      })
      if (task.notify !== 'none') {
        const parent = bindingFor(task.parent.agent)
        if (
          parent &&
          taskRegistry.generationOf(task.parent.agent, task.threadRoot!) ===
            (task.parent.taskThreadGeneration ?? 0)
        ) {
          // [[ZOD072]] Same rule as finishTask: an interrupted task's result
          // stays in its own thread, and the caller is woken there with the
          // session key derived from that thread ([[ZOD071]]).
          void client.sendMessage({
            roomId: task.roomId,
            asUserId: assignee.userId,
            threadRoot: task.threadRoot,
            content: {
              msgtype: 'm.notice',
              body: renderCompletionPrompt(completion),
              [THREAD_RESULT_FIELD]: completion,
            },
          })
          void enqueueTurn(parent, {
            roomId: task.roomId,
            threadRoot: task.threadRoot,
            sessionKey: sessionKeyFor(parent.userId, task.threadRoot!, threadStates.get(task.threadRoot!)),
            promptText: renderCompletionPrompt(completion),
          })
        }
      }
    }
  })

  const syncLoops: SyncLoop[] | undefined =
    mode === 'client'
      ? bindings.map(
          (b) =>
            new SyncLoop({
              client: client as never,
              asUserId: b.userId,
              loadSince: () => opts.loadSince?.(b.userId) ?? null,
              saveSince: (since) => opts.saveSince?.(b.userId, since),
              onEvent: (evt) => handleInboundEvent(evt as MatrixEvent),
            }),
        )
      : undefined

  return {
    app,
    taskActions,
    syncLoops,
    bootstrap: async (
      bootstrapOpts: {
        spaceRoomId?: string
        asUserId?: string
        adminUserIds?: string[]
      } = {},
    ) => {
      await pool.bootstrap({ adminUserId, ...bootstrapOpts })
      const { spaceRoomId, asUserId } = bootstrapOpts
      if (spaceRoomId && asUserId) {
        workforceSpaceId = spaceRoomId
        try {
          workforce.load(await client.fetchRoomState(spaceRoomId, asUserId))
        } catch (err) {
          console.warn('[matrix] workforce roster load failed:', err)
        }
      }
      await Promise.allSettled(
        bindings.map((b) =>
          client.setPresence({ asUserId: b.userId, presence: 'online' }).catch((err) => {
            console.warn(`[matrix:${b.name}] initial setPresence(online) failed:`, err)
          }),
        ),
      )
    },
    pool,
  }
}

/**
 * Reconstruct the in-memory ThreadState for a thread root by fetching the
 * root event + its thread relations from the server. Used to recover the
 * implicit-routing rule from ZOD039 § Implicit triggers in threads after a
 * daemon restart wipes the in-memory cache.
 */
export async function rebuildThreadState(
  client: MatrixClient,
  roomId: string,
  rootEventId: string,
  bindings: AgentBinding[],
  knownAgentIds?: ReadonlySet<string>,
): Promise<ThreadState> {
  const state: ThreadState = {
    participants: [],
    rootMentions: [],
    callers: {},
    handoffs: {},
  }
  // Impersonate an agent that's actually a member of this room (AS reads
  // require room membership). Falling through to the first binding would
  // 403 if that agent never joined the target room.
  const asUser = (bindings.find((b) => b.rooms.some((r) => r.alias === roomId)) ?? bindings[0])
    ?.userId
  if (!asUser) return state

  const { chunk: thread } = await client.fetchThreadRelations({
    roomId,
    rootEventId,
    asUserId: asUser,
  })
  const root = await client.fetchEvent(roomId, rootEventId, asUser)
  // Recover the root author so the thread completion mention target survives a
  // daemon restart (the live path sets these at thread promotion).
  if (root) {
    const rootSender = (root as { sender?: string }).sender
    if (rootSender) state.rootSender = rootSender
    const rootContent = (root as { content?: Record<string, unknown> }).content
    if (rootContent?.['dev.zooid.trigger'] !== undefined) state.rootIsTrigger = true
  }
  const events = [...(root ? [root] : []), ...thread]
  for (const ev of events) {
    // The transport's own display mirror is not content: it echoes tool output
    // that can quote an `@agent`, so it must not seed a mention / call edge.
    // Without this, a daemon restart or `/clear` rebuild resurrects the exact
    // false trigger `route()` now drops on the live path.
    if (isMirrorNotice((ev as { content?: Record<string, unknown> }).content)) continue
    const evSender = (ev as { sender?: string }).sender
    const evId = (ev as { event_id?: string }).event_id
    const content = (ev as { content?: unknown }).content
    const senderIsAgentId =
      !!evSender && (bindings.some((b) => b.userId === evSender) || knownAgentIds?.has(evSender) === true)
    // Human mentions seed rootMentions (names, local agents only).
    if (!senderIsAgentId) {
      const mentions = new Set(extractMentions(ev as never))
      for (const a of bindings)
        if (mentions.has(a.userId) && !state.rootMentions.includes(a.name)) state.rootMentions.push(a.name)
    }
    // [[ZOD092]] Call edges only from structured handoffs whose caller is the sender.
    const h = readHandoff(content)
    if (h && h.caller === evSender && h.callee !== h.caller && !wouldCycleCallers(state.callers, h.callee, h.caller)) {
      state.callers[h.callee] = h.caller
      if (evId) {
        const arcs = (state.handoffs[h.callee] ??= [])
        if (!arcs.includes(evId)) arcs.push(evId)
      }
    }
    // participants: unchanged logic (local name or remote MXID), for m.room.message only,
    // and never for the root event (keep the existing behaviour: only thread events add participants).
  }
  for (const ev of thread) {
    // The transport's own display mirror is not content: it echoes tool output
    // that can quote an `@agent`, so it must not register the agent as a thread
    // participant either.
    if (isMirrorNotice((ev as { content?: Record<string, unknown> }).content)) continue
    const type = (ev as { type?: string }).type
    const evSender = (ev as { sender?: string }).sender
    if (type === 'm.room.message' && evSender) {
      const a = bindings.find((b) => b.userId === evSender)
      const msgtype = (ev as { content?: { msgtype?: string } }).content?.msgtype
      const participant = a
        ? a.name
        : isRemoteAgent(evSender, msgtype, bindings, knownAgentIds)
          ? evSender
          : undefined
      if (participant && state.participants.at(-1) !== participant)
        state.participants.push(participant)
    }
  }
  return state
}

/**
 * Another workstation's agent: not ours, but in the space's merged roster —
 * or posting an m.notice, which Matrix bots do and clients never do.
 */
function isRemoteAgent(
  sender: string,
  msgtype: string | undefined,
  bindings: AgentBinding[],
  knownAgentIds: ReadonlySet<string> | undefined,
): boolean {
  if (bindings.some((b) => b.userId === sender)) return false
  return knownAgentIds?.has(sender) === true || msgtype === 'm.notice'
}

function logInbound(evt: MatrixEvent): void {
  const sender = evt.sender ?? '?'
  const room = evt.room_id ?? '?'
  const type = evt.type ?? '?'
  if (type === 'm.room.message') {
    const body = evt.content?.body ?? ''
    const mentions = (evt.content?.['m.mentions'] as { user_ids?: string[] } | undefined)?.user_ids
    const mentionsStr = mentions?.length ? ` mentions=${JSON.stringify(mentions)}` : ''
    console.log(
      `[matrix] inbound msg in ${room} from ${sender}${mentionsStr}: ${truncate(body, 200)}`,
    )
  } else {
    console.log(`[matrix] inbound ${type} in ${room} from ${sender}`)
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s
}
