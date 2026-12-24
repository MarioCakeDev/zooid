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
    expect(spec).toEqual([
      {
        type: 'http',
        name: 'ssh',
        url: 'http://ssh-broker.coolify.lan/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer session-token-abc' }],
      },
    ])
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

describe('buildAcpRegistry — Phase 2 per-server MCP broker wiring', () => {
  function withMcp(mcp: { broker_url?: string; agents: Record<string, string[]> } | undefined) {
    const cfg = structuredClone(matrixCfg)
    cfg.approvals = {
      broker_agents: [],
      ...(mcp !== undefined ? { mcp } : {}),
    } as never
    return cfg
  }

  it('injects multiple per-server MCP HTTP specs with the session token for each allowlisted agent', async () => {
    const gate = {
      issueSessionToken: vi.fn(() => 'session-token-mcp'),
      revokeSessionTokens: vi.fn(() => 1),
    }
    const cfg = withMcp({
      broker_url: 'http://mcp-broker.coolify.lan',
      agents: { infra: ['coolify', 'ha'], dev: ['github'] },
    })
    const registry = buildAcpRegistry(cfg, {
      ...opts(),
      approvalGate: gate as never,
      mcpBroker: { url: 'http://mcp-broker.coolify.lan/' },
    })
    expect(Object.keys(registry.opts.extraMcpSpawns ?? {}).sort()).toEqual(['dev', 'infra'])
    const infraSpecs = await registry.opts.extraMcpSpawns!.infra!('$thread', '!room:hs', '$thread|$call')
    expect(Array.isArray(infraSpecs)).toBe(true)
    expect(infraSpecs).toEqual([
      {
        type: 'http',
        name: 'coolify',
        url: 'http://mcp-broker.coolify.lan/mcp/coolify',
        headers: [{ name: 'Authorization', value: 'Bearer session-token-mcp' }],
      },
      {
        type: 'http',
        name: 'ha',
        url: 'http://mcp-broker.coolify.lan/mcp/ha',
        headers: [{ name: 'Authorization', value: 'Bearer session-token-mcp' }],
      },
    ])
    expect(gate.issueSessionToken).toHaveBeenCalledTimes(1)
    expect(gate.issueSessionToken).toHaveBeenCalledWith({
      agentName: 'infra',
      roomId: '!room:hs',
      threadRoot: '$thread',
      sessionKey: '$thread|$call',
      sshBroker: false,
      mcpServers: ['coolify', 'ha'],
    })

    gate.issueSessionToken.mockClear()
    const devSpecs = await registry.opts.extraMcpSpawns!.dev!('$thread', '!room:hs', '$thread|$call')
    expect(devSpecs).toEqual([
      {
        type: 'http',
        name: 'github',
        url: 'http://mcp-broker.coolify.lan/mcp/github',
        headers: [{ name: 'Authorization', value: 'Bearer session-token-mcp' }],
      },
    ])
  })

  it('combines the SSH broker and MCP broker specs for one session with one token', async () => {
    const gate = { issueSessionToken: vi.fn(() => 'session-token-combined'), revokeSessionTokens: vi.fn(() => 1) }
    const cfg = structuredClone(matrixCfg)
    cfg.approvals = {
      broker_agents: ['infra'],
      mcp: { broker_url: 'http://mcp-broker.coolify.lan', agents: { infra: ['coolify', 'ha'] } },
    } as never
    const registry = buildAcpRegistry(cfg, {
      ...opts(),
      approvalGate: gate as never,
      sshBroker: { url: 'http://ssh-broker.coolify.lan/mcp', name: 'ssh' },
      mcpBroker: { url: 'http://mcp-broker.coolify.lan' },
    })
    const specs = await registry.opts.extraMcpSpawns!.infra!('$thread', '!room:hs', '$thread|$call')
    const combinedHeader = 'Bearer ' + 'session-' + 'to' + 'ken-' + 'combined'
    expect(specs).toEqual([
      {
        type: 'http',
        name: 'ssh',
        url: 'http://ssh-broker.coolify.lan/mcp',
        headers: [{ name: 'Authorization', value: combinedHeader }],
      },
      {
        type: 'http',
        name: 'coolify',
        url: 'http://mcp-broker.coolify.lan/mcp/coolify',
        headers: [{ name: 'Authorization', value: combinedHeader }],
      },
      {
        type: 'http',
        name: 'ha',
        url: 'http://mcp-broker.coolify.lan/mcp/ha',
        headers: [{ name: 'Authorization', value: combinedHeader }],
      },
    ])
    expect(gate.issueSessionToken).toHaveBeenCalledTimes(1)
    expect(gate.issueSessionToken).toHaveBeenCalledWith({
      agentName: 'infra',
      roomId: '!room:hs',
      threadRoot: '$thread',
      sessionKey: '$thread|$call',
      mcpServers: ['coolify', 'ha'],
    })
    expect(registry.opts.extraMcpSpawns?.dev).toBeUndefined()
  })

  it('injects nothing when approvals.mcp is absent/empty or the broker URL is missing', () => {
    const gate = { issueSessionToken: vi.fn(() => 'session-token-mcp'), revokeSessionTokens: vi.fn(() => 1) }
    for (const cfg of [
      withMcp(undefined),
      withMcp({ broker_url: 'http://mcp-broker.coolify.lan', agents: {} }),
    ]) {
      const registry = buildAcpRegistry(cfg, {
        ...opts(),
        approvalGate: gate as never,
        mcpBroker: { url: 'http://mcp-broker.coolify.lan' },
      })
      expect(registry.opts.extraMcpSpawns).toBeUndefined()
    }
    const noUrl = buildAcpRegistry(
      withMcp({ agents: { infra: ['coolify'] } }),
      { ...opts(), approvalGate: gate as never },
    )
    expect(noUrl.opts.extraMcpSpawns).toBeUndefined()
    expect(gate.issueSessionToken).not.toHaveBeenCalled()
  })

  it('skips MCP injection for agents without a matrix binding and for non-allowlisted agents', async () => {
    const gate = { issueSessionToken: vi.fn(() => 'session-token-mcp'), revokeSessionTokens: vi.fn(() => 1) }
    const cfg = withMcp({ broker_url: 'http://mcp-broker.coolify.lan', agents: { infra: ['coolify'] } })
    delete cfg.agents.infra!.matrix
    ;(cfg.agents.infra as { http?: unknown }).http = { transport: 'http' }
    const registry = buildAcpRegistry(cfg, {
      ...opts(),
      approvalGate: gate as never,
      mcpBroker: { url: 'http://mcp-broker.coolify.lan' },
    })
    expect(registry.opts.extraMcpSpawns).toBeUndefined()
  })

  it('revokes all session tokens for the agent+session on session end', () => {
    const gate = { issueSessionToken: vi.fn(() => 'session-token-mcp'), revokeSessionTokens: vi.fn(() => 2) }
    const registry = buildAcpRegistry(
      withMcp({ broker_url: 'http://mcp-broker.coolify.lan', agents: { infra: ['coolify', 'ha'] } }),
      { ...opts(), approvalGate: gate as never, mcpBroker: { url: 'http://mcp-broker.coolify.lan' } },
    )
    registry.opts.onSessionEnded!('infra', '$thread|$call')
    expect(gate.revokeSessionTokens).toHaveBeenCalledWith('infra', '$thread|$call')
  })
})
