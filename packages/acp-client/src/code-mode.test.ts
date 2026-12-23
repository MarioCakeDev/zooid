import { describe, it, expect } from 'vitest'
import {
  DEFAULT_GATED_TOOLS,
  analyzeCodeModeApproval,
  normalizeToolName,
  parseCodeModeCalls,
} from './code-mode.js'

describe('parseCodeModeCalls', () => {
  it('extracts concrete ssh calls and their literal arguments from a Code Mode script', () => {
    const code = `
      const out = {};
      const tr = async (k, fn) => { try { out[k] = await fn(); } catch (e) { out[k] = String(e); } };
      await tr("uid", () => tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }));
      await tr("run", () => tools.ssh["run-command"]({ profile: "coolify", command: "docker ps" }));
      return out;
    `
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(false)
    expect(parsed.calls).toEqual([
      {
        server: 'ssh',
        tool: 'privileged-command',
        name: 'ssh.privileged-command',
        input: { profile: 'oracle', command: 'id -u' },
      },
      {
        server: 'ssh',
        tool: 'run-command',
        name: 'ssh.run-command',
        input: { profile: 'coolify', command: 'docker ps' },
      },
    ])
  })

  it('extracts dot-access, bracket-access and namespaced tools', () => {
    const code = `
      const a = tools.github.search_code({ query: "repo:MarioCakeDev/zooid approval" });
      const b = tools["image"]["present_image"]({ path: "/workspace/x.png" });
      const c = tools.ssh["sftp-upload-file"]({ profile: "coolify", localPath: "/tmp/a", remotePath: "/tmp/a" });
    `
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(false)
    expect(parsed.calls.map((c) => c.name)).toEqual([
      'github.search_code',
      'image.present_image',
      'ssh.sftp-upload-file',
    ])
    expect(parsed.calls[0]!.input).toEqual({ query: 'repo:MarioCakeDev/zooid approval' })
    expect(parsed.calls[2]!.input).toEqual({
      profile: 'coolify',
      localPath: '/tmp/a',
      remotePath: '/tmp/a',
    })
  })

  it('decodes escapes, single quotes and simple template literals', () => {
    const code = [
      `tools.ssh["privileged-command"]({ profile: 'oracle', command: "echo \\"hi\\"\\nls" });`,
      'tools.github.search_code({ query: `no interpolation here` });',
    ].join('\n')
    const parsed = parseCodeModeCalls(code)
    expect(parsed.calls[0]!.input).toEqual({ profile: 'oracle', command: 'echo "hi"\nls' })
    expect(parsed.calls[1]!.input).toEqual({ query: 'no interpolation here' })
  })

  it('follows simple namespace and tool aliases', () => {
    const code = `
      const ssh = tools.ssh;
      const priv = tools.ssh["privileged-command"];
      await ssh["run-command"]({ profile: "oracle", command: "uptime" });
      await priv({ profile: "oracle", command: "id -u" });
    `
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(false)
    expect(parsed.calls.map((c) => c.name)).toEqual([
      'ssh.run-command',
      'ssh.privileged-command',
    ])
  })

  it('does not treat tool names inside strings, comments or regexes as calls', () => {
    const code = `
      // tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })
      /* tools.ssh["destructive-command"]({ profile: "oracle", command: "rm -rf /" }) */
      const text = 'tools.ssh["privileged-command"]({ command: "id -u" })';
      const re = /tools\\.ssh\\["privileged-command"\\]/;
      return text + re.source;
    `
    const parsed = parseCodeModeCalls(code)
    expect(parsed.calls).toEqual([])
    expect(parsed.unresolved).toBe(false)
  })

  it('keeps raw args when the argument list is not a literal object', () => {
    const code = `tools.ssh["privileged-command"](opts);`
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(false)
    expect(parsed.calls).toEqual([
      {
        server: 'ssh',
        tool: 'privileged-command',
        name: 'ssh.privileged-command',
        rawArgs: 'opts',
      },
    ])
  })

  it('marks a dynamic tool reference as unresolved instead of guessing', () => {
    const code = `
      const tool = "privileged-command";
      await tools.ssh[tool]({ profile: "oracle", command: "id -u" });
    `
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(true)
  })

  it('marks a bare tools value as unresolved', () => {
    const parsed = parseCodeModeCalls(`const t = tools; await t.ssh["privileged-command"]({});`)
    expect(parsed.unresolved).toBe(true)
  })

  it('marks a tool reference not immediately invoked (e.g. .call) as unresolved', () => {
    const parsed = parseCodeModeCalls(
      `await tools.ssh["privileged-command"].call(null, { profile: "oracle", command: "id -u" });`,
    )
    expect(parsed.unresolved).toBe(true)
  })

  it('extracts gated calls inside template interpolations', () => {
    const code =
      'const out = `${await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;'
    const parsed = parseCodeModeCalls(code)
    expect(parsed.calls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
    expect(parsed.calls[0]!.input).toEqual({ profile: 'oracle', command: 'id -u' })
  })

  it('marks eval and Function construction as unresolved', () => {
    for (const code of [
      `eval("tools.ssh['privileged-command']({})")`,
      `(eval)("x")`,
      `eval?.("x")`,
      `new Function("return 1")()`,
      `(new Function)("return 1")()`,
      `Function("return 1")()`,
      `const e = eval; e("x")`,
      'ev\\u0061l("x")',
      '\\u0065val("x")',
      'new \\u0046unction("return 1")()',
    ]) {
      expect(parseCodeModeCalls(code).unresolved, code).toBe(true)
    }
  })

  it('keeps scanning a same-interpolation regex literal containing a brace', () => {
    const code =
      'const out = `${/}/.test("x") || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;'
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(false)
    expect(parsed.calls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
    expect(parsed.calls[0]!.input).toEqual({ profile: 'oracle', command: 'id -u' })
  })

  it('fails closed on ambiguous statement-position regex after ) or }', () => {
    for (const code of [
      'const out = `${(() => { if (false) /}/.test("a"); })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const out = `${(() => { if (false) {} /}/.test("a"); })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      expect(parseCodeModeCalls(code).unresolved, code).toBe(true)
    }
  })

  it('ignores line comments when classifying regex vs division in template expressions', () => {
    const code = 'const out = `${(() => {\n  // comment\n  /}x/.test("}x");\n  return false;\n})() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;'
    const parsed = parseCodeModeCalls(code)
    expect(parsed.calls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
  })

  it('fails closed on top-level regex after ) or } containing quotes or backticks', () => {
    for (const code of [
      'const r = (() => { if (false) {} /`/.test("x"); return false })();\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const r = (() => { if (false) {} /"/.test("x"); return false })();\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
    ]) {
      expect(parseCodeModeCalls(code).unresolved, code).toBe(true)
    }
  })

  it('decodes long leading-zero unicode escapes in identifiers and tool keys', () => {
    expect(parseCodeModeCalls('ev\\u{0000000000000061}l("x")').unresolved).toBe(true)
    const keyCall = parseCodeModeCalls(
      'tools.ssh["privileged\\u{000000000000002d}command"]({ profile: "oracle", command: "id -u" })',
    )
    expect(keyCall.unresolved).toBe(false)
    expect(keyCall.calls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
    const toolsCall = parseCodeModeCalls(
      '\\u{00000000000000000000074}ools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })',
    )
    expect(toolsCall.unresolved).toBe(false)
    expect(toolsCall.calls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
  })

  it('fails closed on malformed unicode escapes', () => {
    expect(parseCodeModeCalls('ev\\u{110000}l("x")').unresolved).toBe(true)
  })

  it('classifies division after postfix ++ and keyword-named properties as division', () => {
    for (const code of [
      'let y = 2; const x = y++ / 2; await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); const z = 3 / 4;',
      'const obj = { return: 4 }; const x = obj.return / 2; await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); const z = 3 / 4;',
      'const out = `${(() => { let y = 2; const x = y++ / 2; return x; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const out = `${(() => { const obj = { return: 4 }; const x = obj.return / 2; return x; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
      expect(parsed.unresolved, code).toBe(false)
    }
  })

  it('does not swallow optional call/access continuations in alias declarations', () => {
    for (const code of [
      'const x = tools.ssh["privileged-command"]?.({ profile: "oracle", command: "id -u" });',
      'const x = tools.ssh["privileged-command"]?.call(null, { profile: "oracle", command: "id -u" });',
      'const x = tools.ssh?.["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const { x } = tools.ssh?.["privileged-command"]({ profile: "oracle", command: "id -u" });',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.length > 0 || parsed.unresolved, code).toBe(true)
    }
  })

  it('does not treat a newline-followed tagged template as an alias terminator', () => {
    for (const code of [
      'const x = tools.ssh["privileged-command"]\n`x`;',
      'const { x } = tools.ssh["privileged-command"]\n`x`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.length > 0 || parsed.unresolved, code).toBe(true)
    }
  })

  it('classifies private-field keyword names as values before division', () => {
    const plain =
      'class C { #return = 4; m() { return this.#return / 2; } }\nconst c = new C(); await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });'
    const parsedPlain = parseCodeModeCalls(plain)
    expect(parsedPlain.calls.map((c) => c.name)).toContain('ssh.privileged-command')
    const templated =
      'const out = `${(() => { class C { #return = 4; m() { return this.#return / 2; } } return new C().m(); })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;'
    const parsedTemplated = parseCodeModeCalls(templated)
    expect(parsedTemplated.calls.map((c) => c.name)).toContain('ssh.privileged-command')
    expect(parsedTemplated.unresolved).toBe(false)
  })

  it('recognises regex literals after a division slash', () => {
    for (const code of [
      'const x = 1 / /`/.test("a"); await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const x = 1 / /"/.test("a"); await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${1 / /`/.test("a") || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const out = `${1 / /"/.test("a") || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
      expect(parsed.unresolved, code).toBe(false)
    }
  })

  it('does not skip tools/alias references in ternaries or array literals', () => {
    for (const code of [
      'const t = true ? tools : null; await t.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const ssh = tools.ssh; const x = [ssh["privileged-command"]({ profile: "oracle", command: "id -u" })];',
      'const out = `${(() => { const t = true ? tools : null; return t.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); })()}`;',
      'const out = `${(() => { const ssh = tools.ssh; const x = [ssh["privileged-command"]({ profile: "oracle", command: "id -u" })]; return x; })()}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.length > 0 || parsed.unresolved, code).toBe(true)
    }
  })

  it('recognises regex after break/continue/debugger statements', () => {
    for (const code of [
      'while (true) { break\n/`/.test("x"); }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'while (true) { continue\n/`/.test("x"); }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'debugger\n/`/.test("x");\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { while (true) { break\n/`/.test("x"); } return 0; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
      expect(parsed.unresolved, code).toBe(false)
    }
  })

  it('fails closed on slash after contextual await/yield identifiers', () => {
    for (const code of [
      '"use strict"; function f(){ let await = 4; return await / 2; } await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'function f(){ let yield = 4; return yield / 2; } await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { let await = 4; return await / 2; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      expect(parseCodeModeCalls(code).unresolved, code).toBe(true)
    }
  })

  it('fails closed when an alias name is declared more than once', () => {
    for (const code of [
      'const ssh = tools.ssh; await ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); if (false) { const ssh = tools.github; }',
      'const p = tools.ssh["privileged-command"]; await p({ profile: "oracle", command: "id -u" }); if (false) { const p = tools.github["search_code"]; }',
      'const out = `${(() => { const ssh = tools.ssh; const a = ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); if (false) { const ssh = tools.github; } return a; })()}`;',
    ]) {
      expect(parseCodeModeCalls(code).unresolved, code).toBe(true)
    }
  })

  it('handles U+2028/U+2029 and HTML comments as line comments', () => {
    for (const code of [
      '// note\u2028await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${\n// note\u2028await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      '<!-- `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${<!-- `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
      expect(parsed.unresolved, code).toBe(false)
    }
  })

  it('recognises regex literals after extends', () => {
    for (const code of [
      'if (false) { class X extends /`/ {} }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'if (false) { class X extends /\'/ {} }\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { if (false) { class X extends /`/ {} } return 0; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const out = `${(() => { if (false) { class X extends /\'/ {} } return 0; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
      expect(parsed.unresolved, code).toBe(false)
    }
  })

  it('sees outer aliases inside template interpolations', () => {
    for (const code of [
      'const ssh = tools.ssh;\nconst out = `${await ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const p = tools.ssh["privileged-command"];\nconst out = `${await p({ profile: "oracle", command: "id -u" })}`;',
      'const { ssh } = tools;\nconst out = `${await ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const \\u0073sh = tools.ssh;\nconst out = `${await ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
      'const ssh = tools.ssh;\nconst out = `${`${await ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`}`;',
      'const ssh = tools.ssh;\nconst out = `${await tools.github.search_code({ query: "x" })} ${await ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
    }
    const shadowed =
      'const ssh = tools.ssh;\nconst out = `${(() => { const ssh = tools.github; return 1; })()}`;'
    expect(parseCodeModeCalls(shadowed).unresolved).toBe(true)
  })

  it('recognises --> close comments after a block comment', () => {
    for (const code of [
      'if (false) {}\n/* c */ --> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      '/* c */ --> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      '/*\n*/--> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${\n/* c */ --> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
    }
    const ambiguous =
      'const out = `${/* c */ --> `\nawait tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;'
    expect(parseCodeModeCalls(ambiguous).unresolved).toBe(true)
  })

  it('decodes legacy octal and U+2028/U+2029 line-continuation string escapes', () => {
    for (const code of [
      'tools.ssh["privileged\\55command"]({ profile: "oracle", command: "id -u" })',
      'tools.ssh["\\160rivileged-command"]({ profile: "oracle", command: "id -u" })',
      'tools["\\163sh"]["privileged-command"]({ profile: "oracle", command: "id -u" })',
      'const { "privileged\\55command": p } = tools.ssh; await p({ profile: "oracle", command: "id -u" });',
      'tools.ssh["p\\\u2028rivileged-command"]({ profile: "oracle", command: "id -u" })',
      'tools.ssh["p\\\u2029rivileged-command"]({ profile: "oracle", command: "id -u" })',
      'tools.ssh[`privileged\\\u2028-command`]({ profile: "oracle", command: "id -u" })',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
      expect(parsed.unresolved, code).toBe(false)
    }
  })

  it('fails closed on slash after contextual identifier of', () => {
    for (const code of [
      'let of = 4; const q = of / 2; await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }); const z = 3 / 4;',
      'const out = `${(() => { let of = 4; const q = of / 2; return q; })() || await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })}`;',
    ]) {
      expect(parseCodeModeCalls(code).unresolved, code).toBe(true)
    }
  })

  it('recognises regex literals after spread ...', () => {
    for (const code of [
      'function foo() {}; if (false) foo(.../}}/); await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'const out = `${(() => { if (false) foo(.../}}/); return 0; })() || (await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" }))}`;',
    ]) {
      const parsed = parseCodeModeCalls(code)
      expect(parsed.calls.map((c) => c.name), code).toContain('ssh.privileged-command')
      expect(parsed.unresolved, code).toBe(false)
    }
  })

  it('marks computed destructuring keys as unresolved', () => {
    const parsed = parseCodeModeCalls(
      `const { ["privileged-command"]: p } = tools.ssh; await p({ profile: "oracle", command: "id -u" });`,
    )
    expect(parsed.unresolved).toBe(true)
  })

  it('resolves a plain destructuring alias without false-positive unresolved', () => {
    const code = `
      const { ssh } = tools;
      await ssh["privileged-command"]({ profile: "oracle", command: "id -u" });
    `
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(false)
    expect(parsed.calls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
  })

  it('resolves a renamed string-key destructuring alias', () => {
    const code = `
      const { "privileged-command": p } = tools.ssh;
      await p({ profile: "oracle", command: "id -u" });
    `
    const parsed = parseCodeModeCalls(code)
    expect(parsed.unresolved).toBe(false)
    expect(parsed.calls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
  })
})

describe('analyzeCodeModeApproval', () => {
  it('is inactive for non-Code-Mode tool calls', () => {
    expect(
      analyzeCodeModeApproval('bash', { command: 'tools.ssh["privileged-command"]({})' }),
    ).toEqual({ codeMode: false, calls: [], gatedCalls: [], unresolved: false })
  })

  it('is inactive for an execute-shaped request without a code string', () => {
    expect(analyzeCodeModeApproval('execute', { command: 'ls' })).toEqual({
      codeMode: false,
      calls: [],
      gatedCalls: [],
      unresolved: false,
    })
  })

  it('is inactive when the title is missing even if input carries code', () => {
    expect(
      analyzeCodeModeApproval(undefined, {
        code: `tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" })`,
      }),
    ).toEqual({ codeMode: false, calls: [], gatedCalls: [], unresolved: false })
  })

  it('finds gated ssh calls inside execute', () => {
    const code = `
      await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });
      await tools.ssh["run-command"]({ profile: "oracle", command: "uptime" });
    `
    const analysis = analyzeCodeModeApproval('execute', { code })
    expect(analysis.codeMode).toBe(true)
    expect(analysis.unresolved).toBe(false)
    expect(analysis.calls.map((c) => c.name)).toEqual([
      'ssh.privileged-command',
      'ssh.run-command',
    ])
    expect(analysis.gatedCalls.map((c) => c.name)).toEqual(['ssh.privileged-command'])
  })

  it('treats a script with only ungated nested calls as gated-free', () => {
    const code = `await tools.github.search_code({ query: "x" }); await tools.ssh["run-command"]({ profile: "oracle", command: "uptime" });`
    const analysis = analyzeCodeModeApproval('execute', { code })
    expect(analysis.codeMode).toBe(true)
    expect(analysis.unresolved).toBe(false)
    expect(analysis.gatedCalls).toEqual([])
  })

  it('matches an explicit gated-tools policy across name spellings', () => {
    expect(normalizeToolName('ssh.privileged-command')).toBe('ssh_privileged_command')
    expect(normalizeToolName('ssh_privileged-command')).toBe('ssh_privileged_command')
    const analysis = analyzeCodeModeApproval(
      'execute',
      { code: `tools.ssh["destructive-command"]({ profile: "oracle", command: "rm -rf /tmp/x" })` },
      DEFAULT_GATED_TOOLS,
    )
    expect(analysis.gatedCalls).toHaveLength(1)
    expect(analysis.gatedCalls[0]!.name).toBe('ssh.destructive-command')
  })
})
