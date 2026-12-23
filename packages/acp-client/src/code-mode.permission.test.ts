import { describe, it, expect, vi } from 'vitest'
import { AcpClient } from './acp-client.js'
import type { ApprovalRequest } from './types.js'

function makeClient(onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))) {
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

describe('Code Mode permission interception', () => {
  it('auto-allows an execute call whose script contains no gated nested tool', async () => {
    const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
    const { callbacks } = makeClient(onApprovalRequest)
    const res = await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: {
          code: `
            const r = await tools.ssh["run-command"]({ profile: "oracle", command: "uptime" });
            await tools.github.search_code({ query: "x" });
            return r;
          `,
        },
      },
      options,
    })
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(onApprovalRequest).not.toHaveBeenCalled()
  })

  it('asks for approval when the script invokes a gated nested ssh call, naming it', async () => {
    let seen: ApprovalRequest | undefined
    const onApprovalRequest = vi.fn(async (req: ApprovalRequest) => {
      seen = req
      return { decision: 'allow' as const, optionId: 'allow-once' }
    })
    const { callbacks } = makeClient(onApprovalRequest)
    const rawCode = `await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });`
    const res = await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: { code: rawCode },
      },
      options,
    })
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen?.codeMode).toBe(true)
    expect(seen?.gatedCalls).toEqual([
      {
        server: 'ssh',
        tool: 'privileged-command',
        name: 'ssh.privileged-command',
        input: { profile: 'oracle', command: 'id -u' },
      },
    ])
  })

  it('does not auto-allow a gated call hidden in a template interpolation', async () => {
    const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
    const { callbacks } = makeClient(onApprovalRequest)
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: {
          code: 'const out = `${await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
        },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(onApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        codeMode: true,
        gatedCalls: [expect.objectContaining({ name: 'ssh.privileged-command' })],
      }),
    )
  })

  it('does not auto-allow a computed destructuring bypass', async () => {
    const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
    const { callbacks } = makeClient(onApprovalRequest)
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: {
          code: `const { ["privileged-command"]: p } = tools.ssh; await p({ profile: "oracle", command: "id -u" });`,
        },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(onApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ codeMode: true }),
    )
  })

  it('does not auto-allow an eval call', async () => {
    const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
    const { callbacks } = makeClient(onApprovalRequest)
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: { code: `eval("tools.ssh['privileged-command']({ profile: 'oracle', command: 'id -u' })")` },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
  })

  it('does not auto-allow a gated call after a same-interpolation regex literal', async () => {
    const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
    const { callbacks } = makeClient(onApprovalRequest)
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: {
          code: 'const out = `${/}/.test("x") || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
        },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(onApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        codeMode: true,
        gatedCalls: [expect.objectContaining({ name: 'ssh.privileged-command' })],
      }),
    )
  })

  it('does not auto-allow ambiguous statement-position regex cases', async () => {
    for (const code of [
      'const out = `${(() => { if (false) /}/.test("a"); })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const out = `${(() => { if (false) {} /}/.test("a"); })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const out = `${(() => {\n  // comment\n  /}x/.test("}x");\n  return false;\n})() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow division after postfix ++ or keyword-named properties', async () => {
    for (const code of [
      'let y = 2; const x = y++ / 2; await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); const z = 3 / 4;',
      'const obj = { return: 4 }; const x = obj.return / 2; await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); const z = 3 / 4;',
      'const out = `${(() => { let y = 2; const x = y++ / 2; return x; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const out = `${(() => { const obj = { return: 4 }; const x = obj.return / 2; return x; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow optional call/access continuations in alias declarations', async () => {
    for (const code of [
      'const x = tools.ssh["privileged-command"]?.({ profile: "oracle", command: "id -u" });',
      'const x = tools.ssh["privileged-command"]?.call(null, { profile: "oracle", command: "id -u" });',
      'const x = tools.ssh?.["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const { x } = tools.ssh?.["privileged-command"]({ profile: "oracle", command: "id -u" });',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow tagged-template, private-field or division-regex bypasses', async () => {
    for (const code of [
      'const x = tools.ssh["privileged-command"]\n`x`;',
      'const { x } = tools.ssh["privileged-command"]\n`x`;',
      'class C { #return = 4; m() { return this.#return / 2; } }\nconst c = new C(); await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { class C { #return = 4; m() { return this.#return / 2; } } return new C().m(); })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const x = 1 / /`/.test("a"); await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${1 / /"/.test("a") || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow slash-after-of or slash-after-spread bypasses', async () => {
    for (const code of [
      'let of = 4; const q = of / 2; await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); const z = 3 / 4;',
      'const out = `${(() => { let of = 4; const q = of / 2; return q; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'function foo() {}; if (false) foo(.../}}/); await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { if (false) foo(.../}}/); return 0; })() || (await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }))}`;',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow ternary/array alias, ASI keyword and contextual await/yield bypasses', async () => {
    for (const code of [
      'const t = true ? tools : null; await t.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const ssh = tools.ssh; const x = [ssh["privileged-command"]({ profile: "oracle", command: "id -u" })];',
      'const out = `${(() => { const t = true ? tools : null; return t.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); })()}`;',
      'while (true) { break\n/`/.test("x"); }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'while (true) { continue\n/`/.test("x"); }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'debugger\n/`/.test("x");\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      '"use strict"; function f(){ let await = 4; return await / 2; } await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'function f(){ let yield = 4; return yield / 2; } await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { let await = 4; return await / 2; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow alias redeclaration, HTML/U+2028 comment or extends-regex bypasses', async () => {
    for (const code of [
      'const ssh = tools.ssh; await ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); if (false) { const ssh = tools.github; }',
      'const p = tools.ssh["privileged-command"]; await p({ profile: "oracle", command: "id -u" }); if (false) { const p = tools.github["search_code"]; }',
      '// note\u2028await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      '<!-- `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'if (false) { class X extends /`/ {} }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'if (false) { class X extends /\'/ {} }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { if (false) { class X extends /`/ {} } return 0; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow outer alias in template or block-comment close-comment bypasses', async () => {
    for (const code of [
      'const ssh = tools.ssh;\nconst out = `${await ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const { ssh } = tools;\nconst out = `${await ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'if (false) {}\n/* c */ --> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      '/*\n*/--> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${/* c */ --> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow octal or line-continuation string escape bypasses', async () => {
    for (const code of [
      'tools.ssh["privileged\\55command"]({ profile: "oracle", command: "id -u" })',
      'tools.ssh["\\160rivileged-command"]({ profile: "oracle", command: "id -u" })',
      'tools["\\163sh"]["privileged-command"]({ profile: "oracle", command: "id -u" })',
      'const { "privileged\\55command": p } = tools.ssh; await p({ profile: "oracle", command: "id -u" });',
      'tools.ssh["p\\\u2028rivileged-command"]({ profile: "oracle", command: "id -u" })',
      'tools.ssh["p\\\u2029rivileged-command"]({ profile: "oracle", command: "id -u" })',
      'tools.ssh[`privileged\\\u2028-command`]({ profile: "oracle", command: "id -u" })',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow escaped or long-leading-zero tool/eval names', async () => {
    for (const code of [
      '\\u{00000000000000000000074}ools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })',
      'tools.ssh["privileged\\u{000000000000002d}command"]({ profile: "oracle", command: "id -u" })',
      'ev\\u{0000000000000061}l("x")',
      'const r = (() => { if (false) {} /`/.test("x"); return false })();\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow eval aliases, parenthesised eval or unicode-escaped eval', async () => {
    for (const code of [
      `(eval)("tools.ssh['privileged-command']({})")`,
      `eval?.("tools.ssh['privileged-command']({})")`,
      `const e = eval; e("tools.ssh['privileged-command']({})")`,
      'ev\\u0061l("tools.ssh[\'privileged-command\']({})")',
    ]) {
      const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
      const { callbacks } = makeClient(onApprovalRequest)
      await callbacks.requestPermission({
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'execute', rawInput: { code } },
        options,
      })
      expect(onApprovalRequest, code).toHaveBeenCalledTimes(1)
    }
  })

  it('does not auto-allow a title-less tool just because its input has code', async () => {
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
        rawInput: { code: `tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })` },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen?.codeMode).toBeUndefined()
  })

  it('does not auto-allow a script with a dynamic tool reference', async () => {
    const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
    const { callbacks } = makeClient(onApprovalRequest)
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: {
          code: `const name = "privileged-command"; await tools.ssh[name]({ profile: "oracle", command: "id -u" });`,
        },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(onApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ codeMode: true }),
    )
  })

  it('leaves non-Code-Mode approvals untouched', async () => {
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
        title: 'bash',
        kind: 'execute',
        rawInput: { command: 'ls' },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledTimes(1)
    expect(seen).toMatchObject({
      toolTitle: 'bash',
      toolKind: 'execute',
      toolInput: { command: 'ls' },
    })
    expect(seen?.codeMode).toBeUndefined()
  })

  it('honours a per-agent gatedTools override', async () => {
    const onApprovalRequest = vi.fn(async () => ({ decision: 'cancel' as const }))
    const client = new AcpClient({
      agent: { id: 'dev', command: 'noop' },
      onEvent: () => {},
      onApprovalRequest,
      gatedTools: ['github.search_code'],
    })
    const callbacks = (
      client as unknown as {
        buildClient: () => { requestPermission: (value: unknown) => Promise<unknown> }
      }
    ).buildClient()
    await callbacks.requestPermission({
      sessionId: 's1',
      toolCall: {
        toolCallId: 'tc1',
        title: 'execute',
        rawInput: { code: `tools.github.search_code({ query: "x" })` },
      },
      options,
    })
    expect(onApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        codeMode: true,
        gatedCalls: [
          expect.objectContaining({
            name: 'github.search_code',
            input: { query: 'x' },
          }),
        ],
      }),
    )
  })
})
