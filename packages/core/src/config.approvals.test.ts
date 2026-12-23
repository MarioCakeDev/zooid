import { describe, expect, it } from 'vitest'
import { loadZooidConfig } from './config.js'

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
  prompt_timeout_seconds: 120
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
      prompt_timeout_seconds: 120,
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

  it('fills defaults for an empty approvals block', () => {
    expect(loadZooidConfig(cfg('approvals: {}')).approvals).toEqual({
      owners: [],
      broker_name: 'ssh',
      broker_agents: [],
      grant_ttl_seconds: 900,
      prompt_timeout_seconds: 120,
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
    ['string ttl', 'approvals:\n  prompt_timeout_seconds: "120"', /prompt_timeout_seconds: must be a positive integer/],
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
})
