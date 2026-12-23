import { describe, it, expect, vi } from 'vitest'
import { AcpClient } from './acp-client.js'
import type { ApprovalRequest } from './types.js'

function makeClient(
  onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const })),
) {
  const client = new AcpClient({
    agent: { id: 'dev', command: 'noop' },
    onEvent: () => {},
    onApprovalRequest,
  })
  const callbacks = (
    client as unknown as {
      buildClient: () => {
        requestPermission: (value: unknown) => Promise<{
          outcome: { outcome: string; optionId?: string }
        }>
      }
    }
  ).buildClient()
  return { client, callbacks, onApprovalRequest }
}

const options = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
]

function approvalParams(code: string, title = 'execute') {
  return {
    sessionId: 's1',
    toolCall: {
      toolCallId: 'tc1',
      title,
      rawInput: { code },
    },
    options,
  }
}

describe('permission approvals', () => {
  it('always asks approval for a Code Mode script, even with no gated nested call', async () => {
    let seen: ApprovalRequest | undefined
    const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
      seen = req
      return { decision: 'allow' as const, optionId: 'allow-once' }
    })
    const { callbacks } = makeClient(onApprovalRequest)
    const script = [
      'const r = await tools.ssh["run-command"]({ profile: "oracle", command: "uptime" });',
      'await tools.github.search_code({ query: "x" });',
      'return r;',
    ].join('\n')
    const res = await callbacks.requestPermission(approvalParams(script))
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen).toMatchObject({
      sessionId: 's1',
      toolCallId: 'tc1',
      toolTitle: 'execute',
      toolInput: { code: script },
      options,
    })
  })

  it('passes the full Code Mode script unchanged, even when it is very long', async () => {
    let seen: ApprovalRequest | undefined
    const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
      seen = req
      return { decision: 'cancel' as const }
    })
    const { callbacks } = makeClient(onApprovalRequest)
    const script = `// header\n${'const line = "value";\n'.repeat(4000)}await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });`
    const res = await callbacks.requestPermission(approvalParams(script))
    expect(res).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen?.toolInput).toEqual({ code: script })
  })

  it('prompts with the exact script for dynamic, ambiguous and malformed JavaScript', async () => {
    const scripts = [
      'const name = "privileged-command"; await tools.ssh[name]({ profile: "oracle", command: "id -u" });',
      'const out = `${await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'eval("tools.ssh[\'privileged-command\']({ profile: \'oracle\', command: \'id -u\' })")',
      '(eval)("tools.ssh[\'privileged-command\']({})")',
      'const e = eval; e("tools.ssh[\'privileged-command\']({})")',
      `const r = (() => { if (false) {} /\`/.test("x"); return false })();\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });`,
      'tools.ssh["privileged\\55command"]({ profile: "oracle", command: "id -u" })',
      '\\u{00000000000000000000074}ools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })',
      'const x = tools.ssh["privileged-command"]\n`x`;',
      'const x = (',
      'const s = "unterminated',
      '<!-- `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      '',
    ]
    for (const script of scripts) {
      let seen: ApprovalRequest | undefined
      const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
        seen = req
        return { decision: 'cancel' as const }
      })
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission(approvalParams(script))
      expect(onApprovalRequest, script).toHaveBeenCalledTimes(1)
      expect(seen?.toolInput, script).toEqual({ code: script })
    }
  })

  it('prompts for a title-less tool whose input also has code', async () => {
    let seen: ApprovalRequest | undefined
    const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
      seen = req
      return { decision: 'cancel' as const }
    })
    const { callbacks } = makeClient(onApprovalRequest)
    const script = `tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })`
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc1', rawInput: { code: script } },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen?.toolInput).toEqual({ code: script })
  })

  it('reads text items from toolCall.content as permissionMessage and ignores diff/terminal entries', async () => {
    let seen: ApprovalRequest | undefined
    const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
      seen = req
      return { decision: 'cancel' as const }
    })
    const { callbacks } = makeClient(onApprovalRequest)
    const script = 'await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });'
    const res = await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: { code: script },
        content: [
          { type: 'diff', path: '/tmp/x', oldText: 'a', newText: 'b' },
          { type: 'terminal', terminalId: 'term-1' },
          { type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'AAAA' } },
          { type: 'content', content: { type: 'text', text: 'ssh.privileged-command on oracle: id -u' } },
          { type: 'content', content: { type: 'text', text: '   ' } },
          { type: 'content', content: { type: 'text', text: 'second detail' } },
        ],
      },
      options,
    })
    expect(res).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(seen).toMatchObject({
      toolTitle: 'execute',
      toolInput: { code: script },
      permissionMessage: 'ssh.privileged-command on oracle: id -u\n\nsecond detail',
    })
  })

  it('omits permissionMessage when toolCall.content carries no text items', async () => {
    let seen: ApprovalRequest | undefined
    const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
      seen = req
      return { decision: 'cancel' as const }
    })
    const { callbacks } = makeClient(onApprovalRequest)
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'edit',
        rawInput: { filepath: '/tmp/x' },
        content: [
          { type: 'diff', path: '/tmp/x', oldText: 'a', newText: 'b' },
          { type: 'content', content: { type: 'text', text: '   ' } },
        ],
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen).toBeDefined()
    expect('permissionMessage' in seen!).toBe(false)
  })

  it('passes direct-tool approvals through unchanged', async () => {
    let seen: ApprovalRequest | undefined
    const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
      seen = req
      return { decision: 'allow' as const, optionId: 'allow-always' }
    })
    const { callbacks } = makeClient(onApprovalRequest)
    const res = await callbacks.requestPermission({
      sessionId: 's2',
      toolCall: {
        toolCallId: 'tc2',
        title: 'bash',
        kind: 'execute',
        rawInput: { command: 'ls' },
      },
      options,
    })
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-always' } })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen).toMatchObject({
      sessionId: 's2',
      toolCallId: 'tc2',
      toolTitle: 'bash',
      toolKind: 'execute',
      toolInput: { command: 'ls' },
      options,
    })
  })
})
