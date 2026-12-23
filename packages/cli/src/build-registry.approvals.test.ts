import { describe, expect, it, vi } from 'vitest'
import { buildAcpRegistry } from './build-registry.js'
import type { ZooidConfig } from '@zooid/core'

const matrixCfg: ZooidConfig = {
  runtime: 'local',
  transports: {
    mx: {
      type: 'matrix',
      homeserver: 'https://hs',
      as_token: 'as',
      hs_token: 'hs',
      user_namespace: '@.*:hs',
      sender_localpart: '_zooid',
      space: 'dev',
      port: 0,
    },
  },
  agents: {
    infra: {
      name: 'infra',
      workdir: '/tmp',
      hooks: {},
      acp: { command: 'fake', args: [] },
      approval_timeout_ms: 0,
      session_idle_timeout_ms: 600_000,
      matrix: {
        transport: 'mx',
        user_id: '@infra:hs',
        rooms: [{ alias: '!r:hs' }],
        trigger: 'mention',
      },
    },
    dev: {
      name: 'dev',
      workdir: '/tmp',
      hooks: {},
      acp: { command: 'fake', args: [] },
      approval_timeout_ms: 0,
      session_idle_timeout_ms: 600_000,
      matrix: {
        transport: 'mx',
        user_id: '@dev:hs',
        rooms: [{ alias: '!r:hs' }],
        trigger: 'mention',
      },
    },
  },
  hooks: {},
  triggers: {},
  approvals: { broker_agents: ['infra'] },
} as unknown as ZooidConfig

function opts() {
  return {
    approvals: { register: vi.fn(), on: vi.fn() } as never,
    contextSpawnRegistry: { releaseSession: vi.fn(), linkSession: vi.fn() } as never,
    daemonSockPaths: { infra: '/tmp/zooid-test.sock' },
  }
}

describe('buildAcpRegistry — per-session SSH broker wiring', () => {
  it('mints a session token and returns an HTTP MCP server spec only for allowlisted matrix agents', async () => {
    const gate = {
      issueSessionToken: vi.fn(() => 'session-token-abc'),
      revokeSessionTokens: vi.fn(() => 1),
    }
    const registry = buildAcpRegistry(matrixCfg, {
      ...opts(),
      approvalGate: gate as never,
      sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp', name: 'ssh' },
    })
    const factory = registry.opts.extraMcpSpawns?.infra
    expect(factory).toBeTypeOf('function')
    expect(registry.opts.extraMcpSpawns?.dev).toBeUndefined()
    expect(Object.keys(registry.opts.extraMcpSpawns ?? {})).toEqual(['infra'])
    const spec = await factory!('$thread', '!room:hs', '$thread|$call')
    expect(gate.issueSessionToken).toHaveBeenCalledTimes(1)
    expect(gate.issueSessionToken).toHaveBeenCalledWith({
      agentName: 'infra',
      roomId: '!room:hs',
      threadRoot: '$thread',
      sessionKey: '$thread|$call',
    })
    expect(spec).toEqual({
      type: 'http',
      name: 'ssh',
      url: 'http://ssh-broker.coolify.lan/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer session-token-abc' }],
    })
  })

  it('does not inject the broker for any agent when broker_agents is absent or empty', () => {
    const gate = {
      issueSessionToken: vi.fn(() => 'session-token-abc'),
      revokeSessionTokens: vi.fn(() => 1),
    }
    const absent = structuredClone(matrixCfg)
    delete absent.approvals
    expect(
      buildAcpRegistry(absent, {
        ...opts(),
        approvalGate: gate as never,
        sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp' },
      }).opts.extraMcpSpawns,
    ).toBeUndefined()

    const empty = structuredClone(matrixCfg)
    empty.approvals = { broker_agents: [] } as never
    expect(
      buildAcpRegistry(empty, {
        ...opts(),
        approvalGate: gate as never,
        sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp' },
      }).opts.extraMcpSpawns,
    ).toBeUndefined()
    expect(gate.issueSessionToken).not.toHaveBeenCalled()
  })

  it('skips an allowlisted agent without a matrix binding', () => {
    const nonMatrix = structuredClone(matrixCfg)
    nonMatrix.approvals = { broker_agents: ['infra'] } as never
    delete nonMatrix.agents.infra!.matrix
    ;(nonMatrix.agents.infra as { http?: unknown }).http = { transport: 'http' }
    const registry = buildAcpRegistry(nonMatrix, {
      ...opts(),
      approvalGate: {
        issueSessionToken: vi.fn(),
        revokeSessionTokens: vi.fn(),
      } as never,
      sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp' },
    })
    expect(registry.opts.extraMcpSpawns).toBeUndefined()
  })

  it('revokes session tokens when the ACP session ends', () => {
    const gate = {
      issueSessionToken: vi.fn(() => 'session-token-abc'),
      revokeSessionTokens: vi.fn(() => 1),
    }
    const registry = buildAcpRegistry(matrixCfg, {
      ...opts(),
      approvalGate: gate as never,
      sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp' },
    })
    registry.opts.onSessionEnded!('infra', '$thread|$call')
    expect(gate.revokeSessionTokens).toHaveBeenCalledWith('infra', '$thread|$call')
  })

  it('does not inject the broker when no gate, no broker URL or the agent has no matrix binding', () => {
    const noGate = buildAcpRegistry(matrixCfg, {
      ...opts(),
      sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp' },
    })
    expect(noGate.opts.extraMcpSpawns).toBeUndefined()

    const noBroker = buildAcpRegistry(matrixCfg, {
      ...opts(),
      approvalGate: {
        issueSessionToken: vi.fn(),
        revokeSessionTokens: vi.fn(),
      } as never,
    })
    expect(noBroker.opts.extraMcpSpawns).toBeUndefined()

    const httpOnly = structuredClone(matrixCfg)
    httpOnly.transports = { h: { type: 'http', port: 0 } as never }
    delete httpOnly.agents.infra!.matrix
    ;(httpOnly.agents.infra as { http?: unknown }).http = { transport: 'h' }
    const registry = buildAcpRegistry(httpOnly, {
      ...opts(),
      approvalGate: {
        issueSessionToken: vi.fn(),
        revokeSessionTokens: vi.fn(),
      } as never,
      sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp' },
    })
    expect(registry.opts.extraMcpSpawns?.infra).toBeUndefined()
  })
})
