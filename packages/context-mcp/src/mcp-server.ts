import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { TaskActions, TaskCallerRef, TaskRole, TransportContextProvider } from '@zooid/core'
import {
  AGENT_NOTIFY_INSTRUCTIONS,
  HANDOFF_DESCRIPTION,
  SEND_ATTACHMENT_DESCRIPTION,
  SEND_MESSAGE_DESCRIPTION,
} from './tool-text.js'

const MAX_LIMIT = 200
const DEFAULT_LIMIT = 50

export interface BuildContextMcpServerOpts {
  /**
   * Resolves the provider for the current spawn. In production this calls
   * back to the daemon over the Unix socket; in unit tests it returns a
   * fake provider directly.
   */
  resolve: () => Promise<TransportContextProvider>
  resolveTasks?: () => Promise<TaskActions>
  /**
   * What this session is, queried once before the server is built. Absent =
   * neither task tool is registered — the safe direction for MCP, since the
   * tools are additive and a spawn that can't reach the daemon can't
   * usefully call them anyway ([[ZOD084]]).
   */
  role?: TaskRole
  /**
   * Set when the role query failed (daemon socket unreachable). The task tools
   * stay unregistered, but the agent is told why: the instructions carry a
   * notice and `zooid_context_status` reports the error, so "context daemon
   * unreachable" is distinguishable from "tool missing".
   */
  roleError?: string
  /**
   * Register `zooid_send_attachment`. Set by the spawn (`--send-attachment`)
   * when the bound provider can send attachments ([[ZOD068]]).
   */
  canSendAttachment?: boolean
}
// The socket substitutes its authenticated spawn binding; models never supply an address.
const CALLER_FROM_BINDING: TaskCallerRef = {
  agentName: '',
  channelId: '',
  threadRoot: '',
  sessionKey: '',
}

/**
 * Register the task-writing tools a role is allowed to use. Separate from
 * `buildContextMcpServer` so the stdio transport can connect before the daemon
 * role query returns (the cold-connect race): the read tools are live at once,
 * and an allowed role adds these afterwards, which the SDK announces with
 * `notifications/tools/list_changed`.
 */
export function registerTaskTools(
  server: McpServer,
  opts: { resolveTasks: () => Promise<TaskActions>; role: TaskRole },
): void {
  const { resolveTasks, role } = opts
  if (role.can_start_task_threads) {
    server.tool(
      'zooid_start_task_threads',
      'Assign concurrent work to other agents in this room. Each task opens a separate thread. The return payload states how the result comes back — read `delivery` before deciding what to do next.',
      {
        tasks: z.array(z.object({ agent: z.string(), prompt: z.string() })).min(1),
        notify: z.enum(['caller', 'none']).optional(),
      },
      async ({ tasks, notify }) => {
        const out = await resolveTasks().then((actions) =>
          actions.startTasks(CALLER_FROM_BINDING, {
            tasks,
            notify: notify ?? 'caller',
          }),
        )
        return { content: [{ type: 'text', text: JSON.stringify(out) }] }
      },
    )
  }
  if (role.is_task_assignee) {
    server.tool(
      'zooid_complete_task',
      'Record an explicit result for the delegated task you were assigned.',
      { summary: z.string().trim().min(1) },
      async ({ summary }) => {
        const out = await resolveTasks().then((actions) =>
          actions.completeTask(CALLER_FROM_BINDING, { summary }),
        )
        return { content: [{ type: 'text', text: JSON.stringify(out) }] }
      },
    )
  }
  if (role.can_handoff) {
    server.tool(
      'zooid_handoff',
      HANDOFF_DESCRIPTION,
      { agent: z.string(), prompt: z.string() },
      async ({ agent, prompt }) => {
        const out = await resolveTasks().then((actions) =>
          actions.handoff(CALLER_FROM_BINDING, { agent, prompt }),
        )
        return { content: [{ type: 'text', text: JSON.stringify(out) }] }
      },
    )
  }
}

function unreachableNotice(error: string): string {
  return `The zooid context daemon is unreachable (${error}), so zooid_handoff, zooid_start_task_threads and zooid_complete_task are unavailable in this session. Tell the user the context daemon needs a restart rather than reporting the tools as missing.`
}

export function buildContextMcpServer(opts: BuildContextMcpServerOpts): McpServer {
  const server = new McpServer(
    { name: 'zooid-context', version: '0.0.1' },
    {
      instructions: opts.roleError
        ? `${AGENT_NOTIFY_INSTRUCTIONS}\n\n${unreachableNotice(opts.roleError)}`
        : AGENT_NOTIFY_INSTRUCTIONS,
    },
  )

  if (opts.roleError) {
    const notice = unreachableNotice(opts.roleError)
    server.tool(
      'zooid_context_status',
      'Report whether the zooid context daemon is reachable. Call this when zooid_handoff, zooid_start_task_threads or zooid_complete_task is missing.',
      {},
      async () => ({ content: [{ type: 'text', text: notice }], isError: true }),
    )
  }

  server.tool(
    'zooid_get_history',
    'Read every message in the current room chronologically — top-level messages and all thread replies. Each message has an optional `thread_id` so the agent can group by thread. For a scan-the-room overview without reply noise, use `zooid_get_recent_threads` instead. Supports `limit` + `before` pagination.',
    {
      limit: z.number().int().positive().optional(),
      before: z.string().optional(),
    },
    async ({ limit, before }) => {
      const provider = await opts.resolve()
      const clamped = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
      const page = await provider.getRoomHistory('', {
        limit: clamped,
        before,
      })
      return { content: [{ type: 'text', text: JSON.stringify(page) }] }
    },
  )

  if (opts.resolveTasks && opts.role) {
    registerTaskTools(server, { resolveTasks: opts.resolveTasks, role: opts.role })
  }

  server.tool(
    'zooid_get_recent_threads',
    "Scan-the-room overview: top-level messages and thread roots in the current room, newest first. Each entry has `reply_count` and `last_activity_at` so the agent can spot active conversations. Drill into a thread with `zooid_get_thread_history(thread_id)` where `thread_id` is the entry's `id`.",
    {
      limit: z.number().int().positive().optional(),
      before: z.string().optional(),
    },
    async ({ limit, before }) => {
      const provider = await opts.resolve()
      const clamped = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
      const page = await provider.getRecentThreads('', {
        limit: clamped,
        before,
      })
      return { content: [{ type: 'text', text: JSON.stringify(page) }] }
    },
  )

  server.tool(
    'zooid_get_thread_history',
    'Drill into a specific thread: the root message followed by all replies in chronological order. Pass the `thread_id` from a `zooid_get_recent_threads` entry or a `Message.thread_id` from `zooid_get_history`. Reads the current room unless `room` (room ID or alias, as listed by `zooid_get_rooms`) names another room this agent is a member of; a room it is not in returns `not_in_room`.',
    {
      room: z.string().optional(),
      thread_id: z.string(),
      limit: z.number().int().positive().optional(),
      before: z.string().optional(),
    },
    async ({ room, thread_id, limit, before }) => {
      const provider = await opts.resolve()
      const clamped = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
      const page = await provider.getThreadHistory(room ?? '', thread_id, {
        limit: clamped,
        before,
      })
      return { content: [{ type: 'text', text: JSON.stringify(page) }] }
    },
  )

  server.tool(
    'zooid_get_members',
    'List the humans and agents in the current room.',
    {},
    async () => {
      const provider = await opts.resolve()
      const members = await provider.getChannelMembers('')
      return { content: [{ type: 'text', text: JSON.stringify({ members }) }] }
    },
  )

  server.tool(
    'zooid_get_room_info',
    'Describe the current room: id, display name, transport kind.',
    {},
    async () => {
      const provider = await opts.resolve()
      const info = await provider.getRoomInfo('')
      return { content: [{ type: 'text', text: JSON.stringify(info) }] }
    },
  )

  server.tool(
    'zooid_get_rooms',
    'List the rooms this agent is a member of. Valid targets for zooid_send_message.',
    {},
    async () => {
      const provider = await opts.resolve()
      const rooms = await provider.getRooms()
      return { content: [{ type: 'text', text: JSON.stringify({ rooms }) }] }
    },
  )

  server.tool(
    'zooid_send_message',
    SEND_MESSAGE_DESCRIPTION,
    {
      room: z.string(),
      thread_id: z.string().optional(),
      text: z.string(),
    },
    async ({ room, thread_id, text }) => {
      const provider = await opts.resolve()
      const result = await provider.sendMessage({ room, thread_id, text })
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )

  if (opts.canSendAttachment) {
    server.tool(
      'zooid_send_attachment',
      SEND_ATTACHMENT_DESCRIPTION,
      {
        path: z.string().min(1),
        name: z.string().optional(),
        caption: z.string().optional(),
      },
      async ({ path, name, caption }) => {
        const provider = await opts.resolve()
        if (!provider.sendAttachment) {
          throw new Error('attachment_unsupported: this transport cannot send attachments')
        }
        // The socket fills room and thread from the spawn binding.
        const result = await provider.sendAttachment('', '', { path, name, caption })
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      },
    )
  }

  return server
}
