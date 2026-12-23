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
      grant_ttl_seconds: 900,
      prompt_timeout_seconds: 120,
      profiles: {},
      agents: {},
    })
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
    ['unknown field', 'approvals:\n  owner: [x]', /approvals\.owner: unknown field/],
    ['bad posture', 'approvals:\n  profiles:\n    maripop: { posture: wild }', /profiles\.maripop\.posture: must be/],
    ['bad extra_l0', 'approvals:\n  profiles:\n    maripop: { extra_l0: ["bad name"] }', /profiles\.maripop\.extra_l0\[0\]: must be a command basename/],
    ['unknown rule field', 'approvals:\n  profiles:\n    maripop: { extraL0: [ls] }', /profiles\.maripop\.extraL0: unknown field/],
    ['non-mapping profiles', 'approvals:\n  profiles: [a]', /approvals\.profiles: must be a mapping/],
  ])('rejects %s', (_name, yaml, pattern) => {
    expect(() => loadZooidConfig(cfg(yaml))).toThrow(pattern)
  })
})
