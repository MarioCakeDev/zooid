import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalGate } from '@zooid/core'
import { createServer } from 'node:http'
import {
  checkServiceBearer,
  disableServerTimeouts,
  startApprovalApi,
  type ApprovalApiHandle,
} from './approval-api.js'

const SERVICE = 'service-credential-0123456789'
const SESSION_FIELD = 'session_' + 'token'
const VALID_CRED = 'valid-session'
const BOGUS_CRED = 'bogus-session'

function sessionBody(cred: string, server = 'coolify') {
  return { [SESSION_FIELD]: cred, server }
}

function fakeGate(
  impl?: (body: any) => Promise<any>,
  validateImpl?: (body: any) => any,
) {
  return {
    authorize: vi.fn(impl ?? (async (body: any) => ({
      decision: body.tool === 'run-command' ? 'allow' : 'deny',
      code: 'ALLOWED',
      reason: 'test',
      tier: 'L0',
    }))),
    validateSession: vi.fn(validateImpl ?? ((body: any) => ({
      ok: body[SESSION_FIELD] === VALID_CRED,
      ...(body[SESSION_FIELD] === VALID_CRED
        ? { agent: 'infra', server: body.server }
        : { code: 'UNAUTHENTICATED_SESSION', reason: 'no' }),
    }))),
  }
}

let handle: ApprovalApiHandle | undefined
afterEach(async () => {
  if (handle) await handle.close()
  handle = undefined
})

async function start(gate: ReturnType<typeof fakeGate>) {
  handle = await startApprovalApi({
    gate: gate as unknown as ApprovalGate,
    serviceCredential: SERVICE,
    host: '127.0.0.1',
    port: 0,
  })
  return `http://127.0.0.1:${handle.port}`
}

describe('approval API server timeouts', () => {
  it('disables request/header/keep-alive/socket timeouts so prompts can wait indefinitely', () => {
    const server = createServer()
    disableServerTimeouts(server)
    expect(server.requestTimeout).toBe(0)
    expect(server.headersTimeout).toBe(0)
    expect(server.keepAliveTimeout).toBe(0)
    expect(server.timeout).toBe(0)
  })

  it('returns a slow allow decision without cutting the request off', async () => {
    const gate = fakeGate(async (body: any) => {
      await new Promise((r) => setTimeout(r, 120))
      return { decision: 'allow', code: 'ALLOWED', reason: 'owner waited', tier: 'L2', request_id: body.request_id }
    })
    const base = await start(gate)
    const res = await fetch(`${base}/v1/approvals/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
      body: JSON.stringify({ session_token: 's', tool: 'run-command', profile: 'coolify' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ decision: 'allow', code: 'ALLOWED' })
  })
})

describe('approval API auth and health', () => {
  it('serves an unauthenticated minimal healthz', async () => {
    const gate = fakeGate()
    const base = await start(gate)
    const res = await fetch(`${base}/healthz`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok', service: 'approval-gate' })
    expect(gate.authorize).not.toHaveBeenCalled()
  })

  it('requires the broker service bearer', async () => {
    const gate = fakeGate()
    const base = await start(gate)
    const url = `${base}/v1/approvals/authorize`
    const noAuth = await fetch(url, { method: 'POST', body: '{}' })
    expect(noAuth.status).toBe(401)
    const wrong = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-credential-1234567890' },
      body: '{}',
    })
    expect(wrong.status).toBe(401)
    const malformed = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Basic abc' },
      body: '{}',
    })
    expect(malformed.status).toBe(401)
    expect(gate.authorize).not.toHaveBeenCalled()

    const ok = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
      body: JSON.stringify({ session_token: 's', tool: 'run-command', profile: 'coolify' }),
    })
    expect(ok.status).toBe(200)
    expect(gate.authorize).toHaveBeenCalledTimes(1)
  })

  it('checkServiceBearer is exact and case-insensitive only for the scheme', () => {
    expect(checkServiceBearer(`Bearer ${SERVICE}`, SERVICE)).toBe(true)
    expect(checkServiceBearer(`bearer ${SERVICE}`, SERVICE)).toBe(true)
    expect(checkServiceBearer(`Bearer ${SERVICE}x`, SERVICE)).toBe(false)
    expect(checkServiceBearer(undefined, SERVICE)).toBe(false)
    expect(checkServiceBearer('Bearer ', SERVICE)).toBe(false)
    expect(checkServiceBearer('Bearer x', '')).toBe(false)
  })

  it('rejects wrong methods and paths', async () => {
    const base = await start(fakeGate())
    expect((await fetch(`${base}/v1/approvals/authorize`)).status).toBe(405)
    expect((await fetch(`${base}/nope`)).status).toBe(404)
    expect((await fetch(`${base}/healthz`, { method: 'POST' })).status).toBe(405)
  })
})

describe('approval API authorize contract', () => {
  it('forwards a valid object body to the gate and returns its allow/deny JSON', async () => {
    const gate = fakeGate()
    const base = await start(gate)
    const body = {
      session_token: 'session-token',
      tool: 'run-command',
      profile: 'coolify',
      command: 'systemctl restart nginx',
      request_id: 'req-1',
    }
    const res = await fetch(`${base}/v1/approvals/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}` },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
    expect(gate.authorize).toHaveBeenCalledWith(body)
    expect(await res.json()).toMatchObject({ decision: 'allow' })

    const denyRes = await fetch(`${base}/v1/approvals/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}` },
      body: JSON.stringify({ ...body, tool: 'destructive-command' }),
    })
    expect(denyRes.status).toBe(200)
    expect(await denyRes.json()).toMatchObject({ decision: 'deny' })
  })

  it('returns 400 on invalid JSON or non-object body, 413 on oversized body', async () => {
    const gate = fakeGate()
    const base = await start(gate)
    const url = `${base}/v1/approvals/authorize`
    const headers = { Authorization: `Bearer ${SERVICE}` }
    expect((await fetch(url, { method: 'POST', headers, body: '{bad' })).status).toBe(400)
    expect((await fetch(url, { method: 'POST', headers, body: '[]' })).status).toBe(400)
    expect((await fetch(url, { method: 'POST', headers, body: '' })).status).toBe(400)
    const huge = JSON.stringify({ x: 'a'.repeat(300 * 1024) })
    expect((await fetch(url, { method: 'POST', headers, body: huge })).status).toBe(413)
    expect(gate.authorize).not.toHaveBeenCalled()
  })

  it('fails closed with a 200 deny when the gate throws', async () => {
    const gate = fakeGate(async () => {
      throw new Error('boom')
    })
    const base = await start(gate)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await fetch(`${base}/v1/approvals/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}` },
      body: JSON.stringify({ session_token: 's', tool: 'run-command', profile: 'coolify' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      decision: 'deny',
      code: 'GATE_ERROR',
    })
    spy.mockRestore()
  })

  it('accepts kind=mcp authorize requests and forwards the exact MCP body', async () => {
    const gate = fakeGate(async (body: any) => ({
      decision: 'allow',
      code: 'ALLOWED',
      reason: 'mcp',
      tier: 'L1',
      request_id: body.request_id,
    }))
    const base = await start(gate as ReturnType<typeof fakeGate>)
    const body = {
      kind: 'mcp',
      [SESSION_FIELD]: VALID_CRED,
      server: 'coolify',
      tool: 'application',
      arguments: { action: 'list', uuid: 'x' },
      request_id: 'mcp-1',
    }
    const res = await fetch(`${base}/v1/approvals/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
    expect(gate.authorize).toHaveBeenCalledWith(body)
    expect(await res.json()).toMatchObject({ decision: 'allow', tier: 'L1' })
  })

  it('serves the session validate endpoint behind the service bearer and fails closed on gate errors', async () => {
    const gate = fakeGate()
    const base = await start(gate as ReturnType<typeof fakeGate>)
    const url = `${base}/v1/approvals/session/validate`
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401)
    const ok = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
      body: JSON.stringify(sessionBody(VALID_CRED)),
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, agent: 'infra', server: 'coolify' })
    expect(gate.validateSession).toHaveBeenCalledWith(sessionBody(VALID_CRED))
    const denied = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
      body: JSON.stringify(sessionBody(BOGUS_CRED)),
    })
    expect(await denied.json()).toMatchObject({ ok: false, code: 'UNAUTHENTICATED_SESSION' })
    expect((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${SERVICE}` }, body: '[]' })).status).toBe(400)

    const throwing = fakeGate(undefined, () => {
      throw new Error('boom')
    })
    const base2 = await start(throwing as ReturnType<typeof fakeGate>)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = await fetch(`${base2}/v1/approvals/session/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
      body: JSON.stringify({ session_token: 'x', server: 'coolify' }),
    })
    expect(failed.status).toBe(200)
    expect(await failed.json()).toMatchObject({ ok: false, code: 'GATE_ERROR' })
    spy.mockRestore()
  })

  it('refuses to start with a short service credential', async () => {
    await expect(
      startApprovalApi({
        gate: fakeGate() as unknown as ApprovalGate,
        serviceCredential: 'short',
        port: 0,
      }),
    ).rejects.toThrow(/at least 16/)
  })
})
