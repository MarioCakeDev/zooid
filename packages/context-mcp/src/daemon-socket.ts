import { createServer, createConnection, type Server, type Socket } from 'node:net'
import { unlink } from 'node:fs/promises'
import type { SpawnRegistry } from './spawn-registry.js'
import type { CompleteTaskInput, StartTasksInput, HandoffInput, SendAttachmentInput } from '@zooid/core'
import { agentSocketPath } from './socket-paths.js'

export interface DaemonRequest {
  spawnId?: string
  acpSessionId?: string
  method:
    | 'getRoomHistory'
    | 'getRecentThreads'
    | 'getThreadHistory'
    | 'getChannelMembers'
    | 'getRoomInfo'
    | 'getRooms'
    | 'sendMessage'
    | 'sendAttachment'
    | 'startTasks'
    | 'completeTask'
    | 'describeRole'
    | 'handoff'
  params: Record<string, unknown>
}

interface DaemonResponse {
  ok: true
  result: unknown
}

interface DaemonError {
  ok: false
  error: string
}

export interface DaemonSocketHandle {
  close(): Promise<void>
}

export interface AgentSocketsHandle {
  /** Agent → host socket path. A missing path means its listener failed. */
  paths: Record<string, string | undefined>
  close(): Promise<void>
}

/** Same wire error for absent and foreign bindings, so sockets are not an ID oracle. */
const NOT_OWNED = 'binding not owned by caller'

/** Longest request line, in characters, the listener buffers while waiting for a newline. */
export const MAX_LINE_LENGTH = 1024 * 1024

export async function startDaemonSocketServer(opts: {
  sockPath: string
  registry: SpawnRegistry
  /** The only agent whose bindings this listener may serve. */
  agentName: string
}): Promise<DaemonSocketHandle> {
  await unlink(opts.sockPath).catch(() => {})
  // net.Server.close() waits for every open connection and — unlike
  // http.Server since Node 19 — never destroys idle ones, and there is no
  // closeAllConnections() for it. The clients here are context-mcp servers
  // spawned beside each agent, which outlive AcpClient.stop() (it SIGTERMs
  // the agent without waiting, and these are its grandchildren). So without
  // tracking them, close() hangs until they happen to die — which is what
  // made `zooid dev` take ages to stop.
  const open = new Set<Socket>()
  const server: Server = createServer((socket: Socket) => {
    open.add(socket)
    socket.on('close', () => open.delete(socket))
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', async (chunk) => {
      buf += chunk
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (!line) continue
        await handleLine(line, socket, opts.registry, opts.agentName)
      }
      // The client is an agent's process, so its input is untrusted: an
      // unterminated line must not grow this buffer without bound.
      if (buf.length > MAX_LINE_LENGTH) {
        buf = ''
        socket.end(
          JSON.stringify({ ok: false, error: 'request line too long' } satisfies DaemonError) + '\n',
        )
        socket.destroySoon()
      }
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.sockPath, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        // Shutdown is already tearing the agents down, so there is no
        // in-flight request worth waiting for. Drop the connections that
        // would otherwise keep close() pending forever.
        for (const socket of open) socket.destroy()
        open.clear()
      }),
  }
}

async function handleLine(
  line: string,
  socket: Socket,
  registry: SpawnRegistry,
  callerAgent: string,
) {
  let req: DaemonRequest
  try {
    req = JSON.parse(line) as DaemonRequest
  } catch {
    socket.write(
      JSON.stringify({
        ok: false,
        error: 'invalid json',
      } satisfies DaemonError) + '\n',
    )
    return
  }
  const binding = req.spawnId
    ? registry.get(req.spawnId)
    : req.acpSessionId
      ? registry.getByAcpSession(req.acpSessionId)
      : undefined
  if (!binding) {
    const address = req.acpSessionId ? `session: ${req.acpSessionId}` : `spawn-id: ${req.spawnId ?? ''}`
    process.stderr.write(
      `[context-mcp] daemon: unknown ${address} for method=${req.method}\n`,
    )
    socket.write(
      JSON.stringify({
        ok: false,
        error: NOT_OWNED,
      } satisfies DaemonError) + '\n',
    )
    return
  }
  if (binding.agentName !== callerAgent) {
    process.stderr.write(
      `[context-mcp] daemon: refused ${req.method} — binding owned by ${binding.agentName}, ` +
        `caller is ${callerAgent}\n`,
    )
    socket.write(JSON.stringify({ ok: false, error: NOT_OWNED } satisfies DaemonError) + '\n')
    return
  }
  process.stderr.write(
    `[context-mcp] daemon: ${req.method} spawn=${binding.spawnId.slice(0, 8)} agent=${binding.agentName}\n`,
  )
  try {
    let result: unknown
    const channelId = binding.threadRef.channelId
    if (req.method === 'getRoomHistory') {
      result = await binding.provider.getRoomHistory(channelId, req.params)
    } else if (req.method === 'getRecentThreads') {
      result = await binding.provider.getRecentThreads(channelId, req.params)
    } else if (req.method === 'getThreadHistory') {
      const threadId = String(req.params.threadId ?? '')
      // An explicit room replaces the ambient one, but only after the
      // caller's own bindings vouch for it, and before any transport read
      // ([[ZOD084]]). Membership is the only application-level gate.
      const room = typeof req.params.room === 'string' && req.params.room ? req.params.room : undefined
      const target = room === undefined ? channelId : binding.provider.resolveRoom?.(room)
      if (target === undefined) {
        socket.write(
          JSON.stringify({
            ok: false,
            error: `not_in_room: this agent is not a member of ${room}`,
          } satisfies DaemonError) + '\n',
        )
        return
      }
      result = await binding.provider.getThreadHistory(target, threadId, req.params)
    } else if (req.method === 'getChannelMembers') {
      result = await binding.provider.getChannelMembers(channelId)
    } else if (req.method === 'getRoomInfo') {
      result = await binding.provider.getRoomInfo(channelId)
    } else if (req.method === 'getRooms') {
      result = await binding.provider.getRooms()
    } else if (req.method === 'sendMessage') {
      result = await binding.provider.sendMessage(
        req.params as unknown as Parameters<typeof binding.provider.sendMessage>[0],
      )
    } else if (req.method === 'sendAttachment') {
      if (!binding.provider.sendAttachment) {
        socket.write(
          JSON.stringify({
            ok: false,
            error: 'attachment_unsupported: this transport cannot send attachments',
          } satisfies DaemonError) + '\n',
        )
        return
      }
      // Scope comes from the binding; a room / thread_id in params is ignored.
      const { path, name, caption } = req.params as unknown as SendAttachmentInput
      result = await binding.provider.sendAttachment(channelId, binding.threadRef.threadId, {
        path,
        name,
        caption,
      })
    } else if (
      req.method === 'startTasks' ||
      req.method === 'completeTask' ||
      req.method === 'describeRole' ||
      req.method === 'handoff'
    ) {
      const actions = registry.taskActions
      if (!actions) {
        socket.write(
          JSON.stringify({
            ok: false,
            error: 'task actions unavailable',
          } satisfies DaemonError) + '\n',
        )
        return
      }
      // Thread affinity comes from the spawn binding. Each ACP session gets a
      // distinct spawn (and, critically, a distinct MCP server name — see
      // `contextServerName`), so opencode routes this process's calls to its
      // own session's binding rather than a concurrently registered one.
      const caller = {
        agentName: binding.agentName,
        channelId,
        threadRoot: binding.threadRef.threadId,
        sessionKey: binding.sessionKey ?? binding.threadRef.threadId,
      }
      result =
        req.method === 'startTasks'
          ? await actions.startTasks(caller, req.params as unknown as StartTasksInput)
          : req.method === 'completeTask'
            ? await actions.completeTask(caller, req.params as unknown as CompleteTaskInput)
            : req.method === 'describeRole'
              ? await actions.describeRole(caller)
              : await actions.handoff(caller, req.params as unknown as HandoffInput)
    } else {
      socket.write(
        JSON.stringify({
          ok: false,
          error: `unknown method: ${(req as { method: string }).method}`,
        } satisfies DaemonError) + '\n',
      )
      return
    }
    socket.write(JSON.stringify({ ok: true, result } satisfies DaemonResponse) + '\n')
  } catch (err) {
    socket.write(
      JSON.stringify({
        ok: false,
        error: String(err instanceof Error ? err.message : err),
      } satisfies DaemonError) + '\n',
    )
  }
}

/** Start independent context listeners; a bind failure disables only that agent. */
export async function startAgentSocketServers(opts: {
  runDir: string
  registry: SpawnRegistry
  agentNames: string[]
  listen?: (sockPath: string, agentName: string) => Promise<DaemonSocketHandle>
}): Promise<AgentSocketsHandle> {
  const listen =
    opts.listen ??
    ((sockPath: string, agentName: string) =>
      startDaemonSocketServer({ sockPath, registry: opts.registry, agentName }))
  const derived = opts.agentNames.map((agentName) => ({
    agentName,
    sockPath: agentSocketPath({ runDir: opts.runDir, agentName }),
  }))
  const paths: Record<string, string | undefined> = {}
  const handles: Array<{ handle: DaemonSocketHandle; path: string }> = []
  for (const { agentName, sockPath } of derived) {
    try {
      const handle = await listen(sockPath, agentName)
      paths[agentName] = sockPath
      handles.push({ handle, path: sockPath })
    } catch (err) {
      console.warn(`[context] socket bind failed for agent=${agentName}; context disabled for it:`, err)
    }
  }
  return {
    paths,
    close: async () => {
      for (const { handle, path } of handles) {
        await handle.close()
        await unlink(path).catch(() => {})
      }
    },
  }
}

/** A socket error tagged with whether the connection was ever established. */
interface SocketConnectError extends Error {
  neverConnected?: boolean
}

/**
 * One request per connection. A connect-phase failure (daemon recreating, its
 * listener not yet bound) is tagged `neverConnected` so `callDaemon` can retry
 * it without risking a duplicate write.
 */
function callDaemonOnce(sockPath: string, req: DaemonRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(sockPath)
    let connected = false
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      connected = true
    })
    socket.on('error', (err) => {
      const e: SocketConnectError = err instanceof Error ? err : new Error(String(err))
      if (!connected) e.neverConnected = true
      reject(e)
    })
    socket.on('data', (chunk) => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx < 0) return
      const line = buf.slice(0, idx)
      let parsed: DaemonResponse | DaemonError
      try {
        parsed = JSON.parse(line) as DaemonResponse | DaemonError
      } catch (e) {
        socket.end()
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      socket.end()
      if (parsed.ok) resolve(parsed.result)
      else reject(new Error(parsed.error))
    })
    socket.write(JSON.stringify(req) + '\n')
  })
}

/**
 * Send one request to the daemon socket, retrying once if the connection could
 * not be established. The daemon socket is normally listening before any agent
 * spawns, but a daemon recreate briefly removes it; the first request then
 * refuses and the immediate retry succeeds (the documented cold-connect race).
 * A request that reached the server is never retried, so a `sendMessage` cannot
 * be delivered twice.
 */
const CONNECT_RETRY_DELAY_MS = 50

export async function callDaemon(sockPath: string, req: DaemonRequest): Promise<unknown> {
  try {
    return await callDaemonOnce(sockPath, req)
  } catch (err) {
    if (!(err as SocketConnectError).neverConnected) throw err
    await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_DELAY_MS))
    return await callDaemonOnce(sockPath, req)
  }
}

/**
 * True when `err` came from the socket (ENOENT, ECONNREFUSED, ECONNRESET,
 * ETIMEDOUT, ...) rather than from a reply the daemon sent. Node's socket
 * errors carry a string `code`; daemon replies reject with a plain Error.
 */
export function isTransportError(err: unknown): boolean {
  return err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string'
}
