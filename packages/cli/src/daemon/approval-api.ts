import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ApprovalGate, AuthorizeRequest } from '@zooid/core'

const MAX_BODY_BYTES = 256 * 1024

export interface ApprovalApiOptions {
  gate: ApprovalGate
  /** Shared bearer credential the broker presents (never exposed to agents). */
  serviceCredential: string
  host?: string
  port?: number
  /** Body size cap; defaults to 256 KiB. */
  maxBodyBytes?: number
}

export interface ApprovalApiHandle {
  port: number
  close(): Promise<void>
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

export function checkServiceBearer(header: string | undefined, expected: string): boolean {
  if (!header || !expected) return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match?.[1]) return false
  return timingSafeEqual(digest(match[1]), digest(expected))
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    ...extra,
  })
  res.end(body)
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const declared = Number(req.headers['content-length'] ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: 'request body too large' }
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      return { ok: false, status: 413, error: 'request body too large' }
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return { ok: false, status: 400, error: 'empty body' }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, status: 400, error: 'invalid json' }
  }
}

/**
 * Approval requests can wait indefinitely for an owner reaction, so disable
 * every Node HTTP server timeout (0 = no timeout): requestTimeout (default
 * 300s), headersTimeout (default 60s), keepAliveTimeout (default 5s) and the
 * socket inactivity timeout.
 */
export function disableServerTimeouts(server: Server): void {
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 0
  server.timeout = 0
}

/**
 * Internal authenticated HTTP API for the SSH and MCP brokers. The service
 * credential authenticates the broker; the request carries the per-session
 * bearer token the daemon injected into that ACP session. The API only accepts
 * authorization / session-validation requests — approvals are resolved
 * exclusively by the owner's Matrix reactions/replies in the transport.
 */
export async function startApprovalApi(opts: ApprovalApiOptions): Promise<ApprovalApiHandle> {
  if (!opts.serviceCredential || opts.serviceCredential.length < 16) {
    throw new Error('approval API service credential must be at least 16 characters')
  }
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES
  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      console.error('[approval-api] request failed:', err)
      sendJson(res, 500, {
        decision: 'deny',
        code: 'GATE_ERROR',
        reason: 'internal approval gate error',
      })
    })
  })
  disableServerTimeouts(server)

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' }, { allow: 'GET' })
        return
      }
      sendJson(res, 200, { status: 'ok', service: 'approval-gate' })
      return
    }
    const isAuthorize = url.pathname === '/v1/approvals/authorize'
    const isSessionValidate = url.pathname === '/v1/approvals/session/validate'
    if (!isAuthorize && !isSessionValidate) {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
      return
    }
    if (!checkServiceBearer(req.headers.authorization, opts.serviceCredential)) {
      sendJson(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer realm="approval-gate"' })
      return
    }
    const body = await readJsonBody(req, maxBodyBytes)
    if (!body.ok) {
      sendJson(res, body.status, {
        ok: false,
        decision: 'deny',
        code: 'INVALID_REQUEST',
        reason: body.error,
      })
      return
    }
    if (!body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
      sendJson(res, 400, {
        ok: false,
        decision: 'deny',
        code: 'INVALID_REQUEST',
        reason: 'body must be a JSON object',
      })
      return
    }
    if (isSessionValidate) {
      try {
        const result = opts.gate.validateSession(body.value)
        sendJson(res, 200, result)
      } catch (err) {
        console.error('[approval-api] gate session validation threw:', err)
        sendJson(res, 200, {
          ok: false,
          code: 'GATE_ERROR',
          reason: 'internal approval gate error',
        })
      }
      return
    }
    let decision
    try {
      decision = await opts.gate.authorize(body.value as AuthorizeRequest)
    } catch (err) {
      console.error('[approval-api] gate authorize threw:', err)
      // Gate normally fails closed itself; this is the last-resort fail-closed
      // answer if an unexpected exception escaped it.
      sendJson(res, 200, {
        decision: 'deny',
        code: 'GATE_ERROR',
        reason: 'internal approval gate error',
      })
      return
    }
    sendJson(res, 200, decision)
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, opts.host ?? '0.0.0.0', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo | string | null
  const port = address && typeof address === 'object' ? address.port : (opts.port ?? 0)

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      }),
  }
}
