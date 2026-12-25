import { describe, expect, it } from 'vitest'
import { loadZooidConfig, validateApprovalBrokerUrl } from './config.js'

function cfg(approvalsYaml: string): string {
  return `
runtime: local
transports:
  matrix:
    type: matrix
    homeserver: http://localhost:8448
    as_token: t
    hs_token: h
    user_namespace: '@.*:example.org'
    admins: ['@owner:example.org']
agents:
  dev:
    workdir: .
    acp: { preset: opencode }
    matrix:
      rooms: ['#team']
${approvalsYaml}
`
}

describe('approvals config', () => {
  it('is absent when not declared', () => {
    expect(loadZooidConfig(cfg('')).approvals).toBeUndefined()
  })

  it('parses owners, broker settings, TTLs and per-profile/agent posture', () => {
    const config = loadZooidConfig(
      cfg(`approvals:
  owners: ['@owner:example.org', '@owner:example.org', '@second:example.org']
  broker_url: http://ssh-broker.coolify.lan/mcp
  broker_name: ssh
  broker_agents: [dev]
  grant_ttl_seconds: 900
  profiles:
    oracle: { posture: strict }
    coolify: { posture: strict }
    pve: { posture: strict }
    maripop: { posture: permissive, extra_l0: [git, custom-read] }
  agents:
    infra: { posture: strict, extra_l0: [infra-read] }
`),
    )
    expect(config.approvals).toEqual({
      owners: ['@owner:example.org', '@second:example.org'],
      broker_url: 'http://ssh-broker.coolify.lan/mcp',
      broker_name: 'ssh',
      broker_agents: ['dev'],
      grant_ttl_seconds: 900,
      profiles: {
        oracle: { posture: 'strict' },
        coolify: { posture: 'strict' },
        pve: { posture: 'strict' },
        maripop: { posture: 'permissive', extra_l0: ['git', 'custom-read'] },
      },
      agents: {
        infra: { posture: 'strict', extra_l0: ['infra-read'] },
      },
    })
  })

  it('accepts config without prompt_timeout_seconds and ignores the legacy key', () => {
    expect(
      (loadZooidConfig(cfg('approvals: {}')).approvals as Record<string, unknown> | undefined)
        ?.prompt_timeout_seconds,
    ).toBeUndefined()
    const legacy = loadZooidConfig(
      cfg('approvals:\n  prompt_timeout_seconds: 120'),
    ).approvals
    expect(legacy).toBeDefined()
    expect(legacy && 'prompt_timeout_seconds' in legacy).toBe(false)
    // No default is injected: approval prompts wait indefinitely.
    expect(Object.keys(legacy ?? {})).not.toContain('prompt_timeout_seconds')
  })

  it('fills defaults for an empty approvals block', () => {
    expect(loadZooidConfig(cfg('approvals: {}')).approvals).toEqual({
      owners: [],
      broker_name: 'ssh',
      broker_agents: [],
      grant_ttl_seconds: 900,
      profiles: {},
      agents: {},
    })
  })

  it('rejects broker_agents entries that are unknown or not matrix-bound', () => {
    expect(() => loadZooidConfig(cfg('approvals:\n  broker_agents: [ghost]'))).toThrow(
      /approvals\.broker_agents\[0\]: unknown agent "ghost"/,
    )
    const httpOnly = `
runtime: local
transports:
  matrix:
    type: matrix
    homeserver: http://localhost:8448
    as_token: t
    hs_token: h
    user_namespace: '@.*:example.org'
    admins: ['@owner:example.org']
  http-local:
    type: http
agents:
  dev:
    workdir: .
    acp: { preset: opencode }
    matrix:
      rooms: ['#team']
  api:
    workdir: .
    acp: { preset: opencode }
    http:
      transport: http-local
approvals:
  broker_agents: [api]
`
    expect(() => loadZooidConfig(httpOnly)).toThrow(
      /approvals\.broker_agents\[0\]: agent "api" is not matrix-bound/,
    )
  })

  it.each([
    ['owners scalar', 'approvals:\n  owners: "@owner:example.org"', /owners: must be an array/],
    ['bad owner', 'approvals:\n  owners: [alice]', /owners\[0\]: must look like @localpart:server/],
    ['bad broker url', 'approvals:\n  broker_url: "not a url"', /broker_url: invalid URL/],
    ['non-http broker url', 'approvals:\n  broker_url: "ftp://x"', /broker_url: must use http/],
    ['zero ttl', 'approvals:\n  grant_ttl_seconds: 0', /grant_ttl_seconds: must be a positive integer/],
    ['float ttl', 'approvals:\n  grant_ttl_seconds: 1.5', /grant_ttl_seconds: must be a positive integer/],
    ['bad broker name', 'approvals:\n  broker_name: "ssh broker"', /broker_name/],
    ['scalar broker_agents', 'approvals:\n  broker_agents: dev', /broker_agents: must be an array/],
    ['bad broker_agents entry', 'approvals:\n  broker_agents: [""]', /broker_agents\[0\]: must be a non-empty agent name/],
    ['non-string broker_agents entry', 'approvals:\n  broker_agents: [123]', /broker_agents\[0\]: must be a non-empty agent name/],
    ['null broker_agents entry', 'approvals:\n  broker_agents: [null]', /broker_agents\[0\]: must be a non-empty agent name/],
    ['duplicate broker_agents', 'approvals:\n  broker_agents: [dev, dev]', /broker_agents\[1\]: duplicate agent "dev"/],
    ['unknown broker_agents', 'approvals:\n  broker_agents: [ghost]', /broker_agents\[0\]: unknown agent "ghost"/],
    ['unknown field', 'approvals:\n  owner: [x]', /approvals\.owner: unknown field/],
    ['bad posture', 'approvals:\n  profiles:\n    maripop: { posture: wild }', /profiles\.maripop\.posture: must be/],
    ['bad extra_l0', 'approvals:\n  profiles:\n    maripop: { extra_l0: ["bad name"] }', /profiles\.maripop\.extra_l0\[0\]: must be a command basename/],
    ['unknown rule field', 'approvals:\n  profiles:\n    maripop: { extraL0: [ls] }', /profiles\.maripop\.extraL0: unknown field/],
    ['non-mapping profiles', 'approvals:\n  profiles: [a]', /approvals\.profiles: must be a mapping/],
  ])('rejects %s', (_name, yaml, pattern) => {
    expect(() => loadZooidConfig(cfg(yaml))).toThrow(pattern)
  })

  it('parses approvals.mcp broker URL and per-agent server allowlists', () => {
    const config = loadZooidConfig(
      cfg(`approvals:
  mcp:
    broker_url: http://mcp-broker.coolify.lan
    agents:
      dev: [coolify, github]
`),
    )
    expect(config.approvals?.mcp).toEqual({
      broker_url: 'http://mcp-broker.coolify.lan',
      agents: {
        dev: ['coolify', 'github'],
      },
    })
  })

  it('accepts an empty approvals.mcp block as disabled injection', () => {
    const config = loadZooidConfig(cfg('approvals:\n  mcp: {}'))
    expect(config.approvals?.mcp).toEqual({ agents: {} })
  })

  it('validates broker URLs without echoing credentials/query strings', () => {
    expect(validateApprovalBrokerUrl('http://mcp-broker.coolify.lan', 'x')).toBe(
      'http://mcp-broker.coolify.lan',
    )
    for (const [bad, pattern] of [
      ['not a url', /invalid URL/],
      ['ftp://x', /must use http/],
      ['http' + '://' + 'user' + ':' + 'pass' + '@x', /must not contain userinfo/],
      ['https://x/?a=1', /must not contain a query string or fragment/],
      ['https://x/#frag', /must not contain a query string or fragment/],
    ] as const) {
      expect(() => validateApprovalBrokerUrl(bad, 'field'), bad).toThrow(pattern)
      try {
        validateApprovalBrokerUrl(bad, 'field')
      } catch (err) {
        expect(String(err)).not.toContain('user:pass')
        expect(String(err)).not.toContain('a=1')
      }
    }
  })

  it('rejects invalid approvals.mcp shapes and non-matrix/unknown agents', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['scalar mcp', 'approvals:\n  mcp: dev', /approvals\.mcp: must be a mapping/],
      ['unknown mcp field', 'approvals:\n  mcp:\n    url: http://x', /approvals\.mcp\.url: unknown field/],
      ['bad mcp url', 'approvals:\n  mcp:\n    broker_url: "not a url"', /approvals\.mcp\.broker_url: invalid URL/],
      ['non-http mcp url', 'approvals:\n  mcp:\n    broker_url: ftp://x', /approvals\.mcp\.broker_url: must use http/],
      ['userinfo mcp url', 'approvals:\n  mcp:\n    broker_url: http://u:p@x', /must not contain userinfo/],
      ['query mcp url', 'approvals:\n  mcp:\n    broker_url: http://x/?a=1', /must not contain a query/],
      ['scalar agents', 'approvals:\n  mcp:\n    agents: dev', /approvals\.mcp\.agents: must be a mapping/],
      ['non-array servers', 'approvals:\n  mcp:\n    agents:\n      dev: coolify', /approvals\.mcp\.agents\.dev: must be an array/],
      ['empty servers', 'approvals:\n  mcp:\n    agents:\n      dev: []', /must list at least one MCP server/],
      ['bad server name', 'approvals:\n  mcp:\n    agents:\n      dev: ["bad name"]', /must be an MCP server name/],
      ['non-string server', 'approvals:\n  mcp:\n    agents:\n      dev: [1]', /must be an MCP server name/],
      ['duplicate server', 'approvals:\n  mcp:\n    agents:\n      dev: [coolify, coolify]', /duplicate server "coolify"/],
      ['unknown agent', 'approvals:\n  mcp:\n    agents:\n      ghost: [coolify]', /approvals\.mcp\.agents\.ghost: unknown agent "ghost"/],
    ]
    for (const [_name, yaml, pattern] of cases) {
      expect(() => loadZooidConfig(cfg(yaml)), _name).toThrow(pattern)
    }
    const httpOnly = `
runtime: local
transports:
  matrix:
    type: matrix
    homeserver: http://localhost:8448
    as_token: t
    hs_token: h
    user_namespace: '@.*:example.org'
    admins: ['@owner:example.org']
  http-local:
    type: http
agents:
  api:
    workdir: .
    acp: { preset: opencode }
    http:
      transport: http-local
approvals:
  mcp:
    broker_url: http://mcp-broker.coolify.lan
    agents:
      api: [coolify]
`
    expect(() => loadZooidConfig(httpOnly)).toThrow(
      /approvals\.mcp\.agents\.api: agent "api" is not matrix-bound/,
    )
  })
})
