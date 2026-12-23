import { describe, it, expect } from 'vitest'
import {
  APPROVAL_EVENT_CONTENT_MAX_BYTES,
  boundApprovalContent,
} from './approval-content.js'

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8')
}

describe('boundApprovalContent', () => {
  it('bounds two large gated calls (30 KB each) under the Matrix event budget', () => {
    const command = 'x'.repeat(30_000)
    const content = {
      approval_id: 'a1',
      session_id: 's1',
      tool_call_id: 'tc1',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      tool_title: 'execute',
      tool_kind: 'execute',
      code_mode: true,
      tool_input: { code: `// ${'q'.repeat(60_000)}` },
      gated_calls: [
        {
          server: 'ssh',
          tool: 'privileged-command',
          name: 'ssh.privileged-command',
          input: { profile: 'oracle', command },
          rawArgs: command,
        },
        {
          server: 'ssh',
          tool: 'privileged-command',
          name: 'ssh.privileged-command',
          input: { profile: 'coolify', command },
          rawArgs: command,
        },
      ],
    }
    expect(jsonBytes(content)).toBeGreaterThan(65_536)
    const bounded = boundApprovalContent(content)
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(APPROVAL_EVENT_CONTENT_MAX_BYTES)
    expect(JSON.stringify(bounded)).toContain('[truncated:')
    const calls = bounded.gated_calls as Array<Record<string, unknown>>
    expect(calls).toHaveLength(2)
    for (const call of calls) expect(call).not.toHaveProperty('rawArgs')
  })

  it('bounds many calls and many small tool_input strings', () => {
    for (const [count, length] of [
      [300, 200],
      [500, 100],
      [1000, 40],
    ] as const) {
      const bounded = boundApprovalContent({
        approval_id: 'a1',
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: 'await Promise.all(calls)' },
        gated_calls: Array.from({ length: count }, (_, index) => ({
          server: 'ssh',
          tool: 'privileged-command',
          name: 'ssh.privileged-command',
          input: { profile: `host-${index}`, command: 'x'.repeat(length) },
        })),
      })
      expect(jsonBytes(bounded), `${count}x${length}`).toBeLessThanOrEqual(
        APPROVAL_EVENT_CONTENT_MAX_BYTES,
      )
    }

    const smallValues: Record<string, string> = {}
    for (let i = 0; i < 3000; i++) smallValues[`field_${String(i).padStart(4, '0')}`] = 'v'.repeat(40)
    const bounded = boundApprovalContent({
      approval_id: 'a1',
      tool_title: 'write',
      tool_input: smallValues,
    })
    expect(jsonBytes(bounded)).toBeLessThanOrEqual(APPROVAL_EVENT_CONTENT_MAX_BYTES)
  })

  it('leaves a normal approval content untouched', () => {
    const content = {
      approval_id: 'a1',
      tool_title: 'ssh_privileged-command',
      tool_input: { profile: 'oracle', command: 'id -u' },
    }
    expect(boundApprovalContent(content)).toEqual(content)
  })
})
