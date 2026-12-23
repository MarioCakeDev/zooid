import { describe, it, expect } from 'vitest'
import { loadZooidConfig } from './config.js'

function config(extra = ''): string {
  return `runtime: local
transports:
  http-local:
    type: http
    port: 8080
agents:
  qa:
    acp: { preset: opencode }
    http:
      transport: http-local
${extra}`
}

describe('agents.<name>.code_mode_gated_tools', () => {
  it('is unset by default (AcpClient default ssh privileged/destructive set applies)', () => {
    expect(loadZooidConfig(config()).agents.qa!.code_mode_gated_tools).toBeUndefined()
  })

  it('parses and trims a per-agent list', () => {
    const c = loadZooidConfig(
      config(`    code_mode_gated_tools: [" ssh.privileged-command ", "ssh.destructive-command"]`),
    )
    expect(c.agents.qa!.code_mode_gated_tools).toEqual([
      'ssh.privileged-command',
      'ssh.destructive-command',
    ])
  })

  it('rejects a non-array or an empty entry', () => {
    expect(() => loadZooidConfig(config(`    code_mode_gated_tools: ssh.privileged-command`))).toThrow(
      /agents\.qa\.code_mode_gated_tools must be an array/,
    )
    expect(() => loadZooidConfig(config(`    code_mode_gated_tools: [""]`))).toThrow(
      /agents\.qa\.code_mode_gated_tools\[0\] must be a non-empty string/,
    )
  })
})
