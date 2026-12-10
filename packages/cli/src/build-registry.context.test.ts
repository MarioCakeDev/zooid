import { describe, it, expect, vi } from 'vitest'
import { buildAcpRegistry } from './build-registry.js'
import type { ZooidConfig } from '@zooid/core'
import {
  CONTEXT_CONTAINER_BIN,
  CONTEXT_CONTAINER_BIN_DIR,
  CONTEXT_CONTAINER_SOCK,
  SpawnRegistry,
} from '@zooid/context-mcp'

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
    architect: {
      name: 'architect',
      workdir: '/tmp',
      hooks: {},
      acp: { command: 'fake', args: [] },
      approval_timeout_ms: 0,
        session_idle_timeout_ms: 600_000,
      matrix: {
        transport: 'mx',
        user_id: '@architect:hs',
        rooms: [{ alias: '!r:hs' }],
        trigger: 'mention',
      },
    },
  },
  hooks: {},
} as unknown as ZooidConfig

describe('buildAcpRegistry — context provider wiring', () => {
  it('attaches a Matrix-backed context provider to agents bound to a matrix transport', () => {
    const registry = buildAcpRegistry(matrixCfg, {
      approvals: { register: vi.fn(), on: vi.fn() } as never,
      contextSpawnRegistry: {} as never,
      daemonSockPaths: { architect: '/tmp/zooid-test.sock' },
    })
    expect(registry.hasContextSpawn('architect')).toBe(true)
  })

  it('does not attach a context provider to http-bound agents', () => {
    const httpCfg = structuredClone(matrixCfg)
    httpCfg.transports = {
      h: { type: 'http', port: 0 } as never,
    }
    httpCfg.agents.architect.matrix = undefined as never
    ;(httpCfg.agents.architect as { http?: unknown }).http = { transport: 'h' }
    const registry = buildAcpRegistry(httpCfg, {
      approvals: { register: vi.fn(), on: vi.fn() } as never,
      contextSpawnRegistry: {} as never,
      daemonSockPaths: { architect: '/tmp/zooid-test.sock' },
    })
    expect(registry.hasContextSpawn('architect')).toBe(false)
  })
})

describe('buildAcpRegistry — context provider in a container runtime', () => {
  function podmanCfg(): ZooidConfig {
    const cfg = structuredClone(matrixCfg)
    cfg.runtime = 'podman'
    // podman requires a resolvable image per agent (no preset here).
    ;(cfg.agents.architect as { container?: unknown }).container = { image: 'img:latest' }
    return cfg
  }

  const opts = {
    approvals: { register: vi.fn(), on: vi.fn() } as never,
    contextSpawnRegistry: { register: vi.fn(() => 'spawn-1') } as never,
    daemonSockPaths: { architect: '/home/ubuntu/hq/data/run/context.sock' },
    daemonHome: '/home/ubuntu',
  }

  it('adds the socket (rw) and bin (ro) bind-mounts to a context-enabled agent', () => {
    const registry = buildAcpRegistry(podmanCfg(), opts)
    const mounts = registry.resolveSpawnMounts('architect')
    const sock = mounts.find((m) => m.target === CONTEXT_CONTAINER_SOCK)
    const bin = mounts.find((m) => m.target === CONTEXT_CONTAINER_BIN_DIR)
    expect(sock).toMatchObject({ path: '/home/ubuntu/hq/data/run/context.sock', mode: 'rw' })
    expect(bin?.mode).toBe('ro')
    expect(bin?.path).toMatch(/context-mcp[/\\]dist$/)
  })

  it('threads a containerized mcpServers spec into the agent factory', async () => {
    const registry = buildAcpRegistry(podmanCfg(), opts)
    // opts is public readonly on the registry; the per-agent factory lives here.
    const factory = registry.opts.contextSpawns!.architect!
    const spec = await factory('!r:hs')
    expect(spec.command).toBe('node')
    expect(spec.args[0]).toBe(CONTEXT_CONTAINER_BIN)
    expect(spec.env).toContainEqual({ name: 'ZOOID_DAEMON_SOCK', value: CONTEXT_CONTAINER_SOCK })
  })

  // Regression ([[ZOD092]]): each session's context spec carries its own
  // mcpServers name, so two concurrent same-agent sessions cannot collide in
  // opencode's name-keyed MCP registry (a later session's registration would
  // otherwise take over the earlier session's server).
  it("gives each session's context spec a distinct mcpServers name", async () => {
    const spawnIds = ['spawn-a', 'spawn-b']
    const spawnOpts = {
      ...opts,
      contextSpawnRegistry: {
        register: vi.fn(() => spawnIds.shift()!),
      } as never,
    }
    const registry = buildAcpRegistry(podmanCfg(), spawnOpts)
    const factory = registry.opts.contextSpawns!.architect!

    const a = await factory('$threadA', '!r:hs', '$threadA')
    const b = await factory('$threadB', '!r:hs', '$threadB')

    expect(a.args).toContain('spawn-a')
    expect(b.args).toContain('spawn-b')
    expect(a.name).toBe('zooid-context-spawn-a')
    expect(b.name).toBe('zooid-context-spawn-b')
    expect(a.name).not.toBe(b.name)
  })

  // Regression: ending an ACP session must release its daemon-side binding, so
  // a zooid-context MCP server opencode still advertises for the directory
  // cannot act for the dead session ([[ZOD092]] follow-up).
  it('releases a session spawn when that ACP session ends', async () => {
    const spawnRegistry = new SpawnRegistry()
    const registry = buildAcpRegistry(matrixCfg, {
      ...opts,
      contextSpawnRegistry: spawnRegistry,
    })
    const factory = registry.opts.contextSpawns!.architect!
    const spec = await factory('$threadA', '!r:hs', '$threadA')
    const spawnId = spawnRegistry
      .get(spec.name.replace(/^zooid-context-/, ''))
      ?.spawnId
    expect(spawnId).toBeDefined()

    expect(registry.opts.onSessionEnded).toBeTypeOf('function')
    registry.opts.onSessionEnded!('architect', '$threadA')
    expect(spawnRegistry.get(spawnId!)).toBeUndefined()
  })

  it('leaves the local runtime host-shaped (no context mounts, host command)', async () => {
    // matrixCfg is runtime: local. No container mounts; factory stays host-shaped.
    const registry = buildAcpRegistry(matrixCfg, opts)
    const mounts = registry.resolveSpawnMounts('architect')
    expect(mounts.some((m) => m.target === CONTEXT_CONTAINER_SOCK)).toBe(false)
    const spec = await registry.opts.contextSpawns!.architect!('!r:hs')
    expect(spec.command).toBe(process.execPath)
  })
})

describe('buildAcpRegistry — zooid_send_attachment wiring [ZOD068]', () => {
  function optsWith(register = vi.fn((_input: unknown) => 'spawn-1')) {
    return {
      register,
      opts: {
        approvals: { register: vi.fn(), on: vi.fn() } as never,
        contextSpawnRegistry: { register } as never,
        daemonSockPaths: { architect: '/home/ubuntu/hq/data/run/context.sock' },
        daemonHome: '/home/ubuntu',
      },
    }
  }
  function podmanCfg(disableMounts?: string[]): ZooidConfig {
    const cfg = structuredClone(matrixCfg)
    cfg.runtime = 'podman'
    ;(cfg.agents.architect as { container?: unknown }).container = {
      image: 'img:latest',
      ...(disableMounts ? { disable_mounts: disableMounts } : {}),
    }
    return cfg
  }

  it('a local agent gets the flag and a provider that can attach', async () => {
    const { register, opts } = optsWith()
    const registry = buildAcpRegistry(matrixCfg, opts)
    const spec = await registry.opts.contextSpawns!.architect!('!r:hs')
    expect(spec.args).toContain('--send-attachment')
    const input = register.mock.calls[0]![0] as {
      provider: { sendAttachment?: unknown }
    }
    expect(typeof input.provider.sendAttachment).toBe('function')
  })

  it('a container agent with the workspace mount gets the flag', async () => {
    const { opts } = optsWith()
    const registry = buildAcpRegistry(podmanCfg(), opts)
    const spec = await registry.opts.contextSpawns!.architect!('!r:hs')
    expect(spec.args).toContain('--send-attachment')
  })

  it.each([
    ['local', matrixCfg, false],
    ['podman', podmanCfg(), true],
  ] as const)('confines the %s agent by runtime: %s', async (_kind, cfg, confined) => {
    const { register, opts } = optsWith()
    await buildAcpRegistry(cfg, opts).opts.contextSpawns!.architect!('!r:hs')
    const input = register.mock.calls[0]![0] as {
      provider: { opts: { workspace: { confined: boolean } } }
    }
    expect(input.provider.opts.workspace.confined).toBe(confined)
  })

  it('a container agent without the workspace mount does not', async () => {
    const { opts } = optsWith()
    const registry = buildAcpRegistry(podmanCfg(['workspace']), opts)
    const spec = await registry.opts.contextSpawns!.architect!('!r:hs')
    expect(spec.args).not.toContain('--send-attachment')
  })
})
