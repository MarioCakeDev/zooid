import type {
  ContentBlock,
  PlanEntry,
  StopReason,
  ToolCallContent,
  ToolCallStatus,
  ToolKind,
} from '@agentclientprotocol/sdk'

export type { ContentBlock }
import type { PresetName } from './presets.js'

/**
 * Structural copy of `@zooid/core`'s `AcpMount` shape. Kept here to avoid a
 * back-edge to core; both files describe the same `{ path, target, mode }`
 * tuple the docker runtime consumes.
 */
export interface AcpMountSpec {
  path: string
  target: string
  mode: 'ro' | 'rw'
}

export interface AgentConfig {
  id: string
  /** Short-hand for a known ACP harness. Resolves to command/args via the preset registry. */
  preset?: PresetName
  /** Optional model id, forwarded to the preset as `--model <id>` where supported. */
  model?: string
  /**
   * Optional ACP session mode id (adapter-defined, e.g. claude's
   * `bypassPermissions`). Applied with `session/set_mode` to every new or
   * loaded session; the session fails if the adapter doesn't offer it.
   */
  mode?: string
  /** Explicit command. Overrides whatever the preset would set. */
  command?: string
  /** Explicit args. Overrides whatever the preset would set. */
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /** Container image. Forwarded to the spawn runtime; ignored by host-spawn paths. */
  image?: string
  /** Bind mounts. Forwarded to the spawn runtime; ignored by host-spawn paths. */
  mounts?: AcpMountSpec[]
}

export interface PromptInput {
  threadId: string
  /**
   * Channel/room id this thread lives in. Optional — when omitted, callers
   * (transports that don't model a separate channel, e.g. HTTP) treat
   * `threadId` as both. Matrix passes `evt.room_id` here so the
   * transport-context provider sees the real room.
   */
  channelId?: string
  /**
   * The real thread root when `threadId` is a composed handoff-arc session
   * key ([[ZOD071]]). Feeds the transport-context spawn so history reads
   * target the real thread. Defaults to `threadId`.
   */
  contextThreadId?: string
  content: ContentBlock[]
}

export interface PromptResult {
  stopReason: StopReason
  /**
   * The ACP session id the turn actually ran on. Normally the id the caller
   * already has; it changes when the daemon had to recover from a wedged
   * session and replay the prompt on a fresh one. Callers key per-session state
   * by id, so they should re-read it from here.
   */
  sessionId?: string
  /** The tracker's id for this turn; null when no TurnTracker is attached (no onTap). */
  turnId?: string | null
}

export type AgentEvent =
  | AgentMessageChunkEvent
  | ToolCallEvent
  | ToolCallUpdateEvent
  | PlanEvent
  | AvailableCommandsEvent
  | SessionWedgeEvent

/**
 * A prompt produced no agent output at all within the first-response deadline,
 * so the daemon threw the session away and moved on. Emitted *only* when the
 * daemon has something to tell the owner about it — transports should
 * surface it in-thread instead of letting the turn look like it silently
 * ended, because the owner's only other signal is absence.
 */
export interface SessionWedgeEvent {
  type: 'session_wedge'
  /** Session the wedge was detected on. May already be gone when it arrives. */
  sessionId: string | null
  /**
   * True when the daemon recovered and the prompt is being replayed on a fresh
   * session; false when the retry budget is exhausted and the turn failed.
   */
  recovered: boolean
  /** Replay attempt this notice belongs to (1 = the wedge itself). */
  attempt: number
  /** Total attempts allowed for this prompt. */
  maxAttempts: number
  /** Session id the prompt was replayed on, when `recovered`. */
  recoveredSessionId?: string
}

export interface AvailableCommandsEvent {
  type: 'available_commands'
  sessionId: string
  commands: Array<{ name: string; description: string }>
}

export interface AgentMessageChunkEvent {
  type: 'agent_message_chunk'
  sessionId: string
  content: ContentBlock
  /**
   * Identifier of the assistant message this chunk belongs to, when the agent
   * supplies one (opencode does; Claude Code does not). Lets transports detect
   * message boundaries — a new id means a new message, which agents emit
   * without any delimiter chunk between them. Undefined when not provided.
   */
  messageId?: string
}

export interface ToolCallLocation {
  path: string
  line?: number
}

export interface ToolCallEvent {
  type: 'tool_call'
  sessionId: string
  toolCallId: string
  title: string
  kind?: ToolKind
  status?: ToolCallStatus
  rawInput?: unknown
  locations?: ToolCallLocation[]
}

export interface ToolCallUpdateEvent {
  type: 'tool_call_update'
  sessionId: string
  toolCallId: string
  /**
   * Updated human-readable title. opencode re-sends the tool name (and its
   * argument summary) on every update; the transport relies on it to tell a
   * whole-file `write` apart from an in-place `edit`, both of which ACP reports
   * as `kind: "edit"` (ACP has no `write` kind).
   */
  title?: string
  status?: ToolCallStatus
  kind?: ToolKind
  content?: ToolCallContent[]
  rawInput?: unknown
  rawOutput?: unknown
  locations?: ToolCallLocation[]
}

export interface PlanEvent {
  type: 'plan'
  sessionId: string
  entries: PlanEntry[]
}

/**
 * Optional cosmetic description of a nested call for display in an approval
 * prompt. The daemon does not extract these or use them for permission
 * decisions; transports render the full Code Mode script as ground truth.
 */
export interface ApprovalToolCall {
  /** MCP server/namespace the nested call targets (`ssh`, `github`, …). */
  server: string
  /** Tool name within that server (`privileged-command`, `search_code`, …). */
  tool: string
  /** Qualified display name (`ssh.privileged-command`). */
  name: string
  /** Literal arguments, when available. */
  input?: unknown
  /** Raw argument source when it could not be split into `input`. */
  rawArgs?: string
}

export type AcpMcpServerSpec =
  | {
      name: string
      command: string
      args: string[]
      env: Array<{ name: string; value: string }>
    }
  | {
      type: 'http'
      name: string
      url: string
      headers: Array<{ name: string; value: string }>
    }

export interface ApprovalRequest {
  sessionId: string
  toolCallId: string
  /** ACP tool kind (e.g. "edit", "fetch", "execute"). */
  toolKind?: string
  /** Short human-readable title from the agent (e.g. "webfetch"). */
  toolTitle?: string
  /** Raw structured tool input, shape varies by kind. */
  toolInput?: unknown
  /**
   * Optional human-readable permission detail from the agent (ACP
   * `toolCall.content` text entries). OpenCode's `permission.hook("evaluate")`
   * plugin can put the concrete nested call (tool + profile + command) here
   * even when the ACP source is the outer Code Mode `execute` call. Never used
   * to allow or skip the prompt; the full script is still shown.
   */
  permissionMessage?: string
  /**
   * Optional display hint that this request is a Code Mode (`execute`/`code`)
   * wrapper call. Never used to allow or skip the prompt.
   */
  codeMode?: boolean
  /**
   * Optional cosmetic nested calls to name in the approval prompt. Never used
   * for permission decisions; the daemon always prompts with the full script.
   */
  gatedCalls?: ApprovalToolCall[]
  options: Array<{ optionId: string; name: string; kind: string }>
}

export type ApprovalDecision =
  | { decision: 'allow'; optionId: string }
  | { decision: 'cancel' }

import type { ElicitationContentValue, ElicitationSchema } from '@agentclientprotocol/sdk'
export type { ElicitationContentValue, ElicitationPropertySchema, ElicitationSchema } from '@agentclientprotocol/sdk'

/** A session-scoped form elicitation, as Zooid accepts it. */
export interface ElicitationRequest {
  sessionId: string
  toolCallId?: string
  message: string
  requestedSchema: ElicitationSchema
  /** ACP `_meta`, preserved for inspection; never interpreted. */
  meta?: Record<string, unknown>
}

export type ElicitationResponse =
  | { action: 'accept'; content: Record<string, ElicitationContentValue> }
  | { action: 'decline' }
  | { action: 'cancel' }
