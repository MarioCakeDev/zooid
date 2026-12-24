import { describe, expect, it, vi } from 'vitest'
import { AcpClient } from './acp-client.js'

function injectConnection(client: AcpClient, calls: Array<{ method: string; params: unknown }>) {
  const connection = {
    newSession: vi.fn(async (params: unknown) => {
      calls.push({ method: 'newSession', params })
      return { sessionId: 'sess-1' }
    }),
    loadSession: vi.fn(async (params: unknown) => {
      calls.push({ method: 'loadSession', params })
      return {}
    }),
  }
  // @ts-expect-error — test reaches into private state to skip subprocess spawn
  client.connection = connection
  // @ts-expect-error
  client.initialized = true
  // @ts-expect-error
  client.agentCapabilities = { loadSession: true }
  return connection
}

describe('AcpClient — extra per-session remote MCP servers', () => {
  it('includes both the context stdio server and the extra HTTP server in newSession', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const contextSpawn = vi.fn(async (threadId: string) => ({
      name: `zooid-context-${threadId}`,
      command: 'node',
      args: ['/bin/zooid-context-mcp.js', '--spawn-id', 'spawn-1'],
      env: [{ name: 'ZOOID_DAEMON_SOCK', value: '/run/zooid/test.sock' }],
    }))
    const extraMcpSpawn = vi.fn(async (threadRoot: string, channelId?: string, sessionKey?: string) => ({
      type: 'http' as const,
      name: 'ssh',
      url: 'http://ssh-broker.coolify.lan/mcp',
      headers: [{ name: 'Authorization', value: `Bearer token-${threadRoot}-${channelId}-${sessionKey}` }],
    }))
    const client = new AcpClient({
      agent: { id: 'infra', command: 'x', args: [] },
      onEvent: () => {},
      onApprovalRequest: async () => ({ decision: 'allow', optionId: 'allow-once' }),
      contextSpawn,
      extraMcpSpawn,
    })
    injectConnection(client, calls)
    await client.ensureSession('$root|$call', '!room:hs', '$root')
    expect(contextSpawn).toHaveBeenCalledWith('$root', '!room:hs', '$root|$call')
    expect(extraMcpSpawn).toHaveBeenCalledWith('$root', '!room:hs', '$root|$call')
    const params = calls.find((c) => c.method === 'newSession')!.params as {
      mcpServers: Array<Record<string, unknown>>
    }
    expect(params.mcpServers).toHaveLength(2)
    expect(params.mcpServers[0]).toMatchObject({ name: 'zooid-context-$root' })
    expect(params.mcpServers[1]).toEqual({
      type: 'http',
      name: 'ssh',
      url: 'http://ssh-broker.coolify.lan/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer token-$root-!room:hs-$root|$call' }],
    })
  })

  it('supports only an extra HTTP server without a context server', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const extraMcpSpawn = vi.fn(async () => ({
      type: 'http' as const,
      name: 'ssh',
      url: 'http://ssh-broker.coolify.lan/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer abc' }],
    }))
    const client = new AcpClient({
      agent: { id: 'infra', command: 'x', args: [] },
      onEvent: () => {},
      onApprovalRequest: async () => ({ decision: 'allow', optionId: 'allow-once' }),
      extraMcpSpawn,
    })
    injectConnection(client, calls)
    await client.ensureSession('$root', '!room:hs')
    const params = calls.find((c) => c.method === 'newSession')!.params as {
      mcpServers: Array<Record<string, unknown>>
    }
    expect(params.mcpServers).toHaveLength(1)
    expect(params.mcpServers[0]).toMatchObject({ type: 'http', name: 'ssh' })
  })

  it('omits the extra server when its factory returns undefined and includes it on loadSession', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const extraMcpSpawn = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        type: 'http' as const,
        name: 'ssh',
        url: 'http://ssh-broker.coolify.lan/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer abc' }],
      })
    const client = new AcpClient({
      agent: { id: 'infra', command: 'x', args: [] },
      onEvent: () => {},
      onApprovalRequest: async () => ({ decision: 'allow', optionId: 'allow-once' }),
      extraMcpSpawn,
    })
    injectConnection(client, calls)
    await client.ensureSession('$one', '!room:hs')
    const first = calls.find((c) => c.method === 'newSession')!.params as {
      mcpServers: unknown[]
    }
    expect(first.mcpServers).toEqual([])

    // @ts-expect-error — test store seam
    client.store = {
      load: async () => {},
      get: () => 'sess-old',
      set: async () => {},
      delete: async () => {},
    }
    // @ts-expect-error
    client.storeLoaded = Promise.resolve()
    await client.ensureSession('$two', '!room:hs')
    const loaded = calls.find((c) => c.method === 'loadSession')!.params as {
      mcpServers: Array<{ type?: string; name: string }>
    }
    expect(loaded.mcpServers).toEqual([
      expect.objectContaining({ type: 'http', name: 'ssh' }),
    ])
  })

  it('injects multiple extra HTTP servers returned as an array in newSession mcpServers', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const authValue = 'Bearer ' + 'multi-cred'
    const extraMcpSpawn = vi.fn(async () => [
      {
        type: 'http' as const,
        name: 'coolify',
        url: 'http://mcp-broker.coolify.lan/mcp/coolify',
        headers: [{ name: 'Authorization', value: authValue }],
      },
      {
        type: 'http' as const,
        name: 'ha',
        url: 'http://mcp-broker.coolify.lan/mcp/ha',
        headers: [{ name: 'Authorization', value: authValue }],
      },
    ])
    const client = new AcpClient({
      agent: { id: 'infra', command: 'x', args: [] },
      onEvent: () => {},
      onApprovalRequest: async () => ({ decision: 'allow', optionId: 'allow-once' }),
      extraMcpSpawn,
    })
    injectConnection(client, calls)
    await client.ensureSession('$root', '!room:hs')
    const params = calls.find((c) => c.method === 'newSession')!.params as {
      mcpServers: Array<Record<string, unknown>>
    }
    expect(params.mcpServers).toEqual([
      {
        type: 'http',
        name: 'coolify',
        url: 'http://mcp-broker.coolify.lan/mcp/coolify',
        headers: [{ name: 'Authorization', value: authValue }],
      },
      {
        type: 'http',
        name: 'ha',
        url: 'http://mcp-broker.coolify.lan/mcp/ha',
        headers: [{ name: 'Authorization', value: authValue }],
      },
    ])
  })
})
