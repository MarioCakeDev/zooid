import { describe, it, expect } from 'vitest'
import type {
  ToolCallEvent,
  ToolCallUpdateEvent,
  PlanEvent,
} from '@zooid/acp-client'
import {
  toToolCallBody,
  toUpdateBody,
  toPlanBody,
  toErrorBody,
  toAvailableCommandsBody,
  toTurnEndBody,
  toActivityNoticeBody,
  activityDetail,
  toolIcon,
  toolEntryLine,
  toolEntryPath,
  toolEntryMachine,
  toolParamsText,
  toolOutputText,
  toolSubjectParamKeys,
  toolCodeText,
  turnGroupBody,
  turnGroupHtml,
  turnGroupSummary,
  turnFinalBody,
  turnMirrorNoticeContent,
  turnMirrorEditContent,
  DIFF_PARAM_KEYS,
  type TurnToolEntry,
} from './event-encoders.js'
import { boundApprovalContent } from './approval-content.js'

describe('toToolCallBody', () => {
  it('maps required + optional fields with snake_case keys', () => {
    const evt: ToolCallEvent = {
      type: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      title: 'Run tests',
      kind: 'execute',
      status: 'pending',
    }
    expect(toToolCallBody(evt)).toEqual({
      session_id: 'sess-1',
      tool_call_id: 'tc-1',
      title: 'Run tests',
      kind: 'execute',
      status: 'pending',
    })
  })

  it('omits optional fields when undefined', () => {
    const evt: ToolCallEvent = {
      type: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      title: 'Run tests',
    }
    expect(toToolCallBody(evt)).toEqual({
      session_id: 'sess-1',
      tool_call_id: 'tc-1',
      title: 'Run tests',
    })
  })

  it('forwards rawInput as raw_input (snake_case) and locations', () => {
    const evt: ToolCallEvent = {
      type: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      title: 'Read file',
      kind: 'read',
      rawInput: { filepath: '/abs/path/notes.md' },
      locations: [{ path: '/abs/path/notes.md' }],
    }
    expect(toToolCallBody(evt)).toEqual({
      session_id: 'sess-1',
      tool_call_id: 'tc-1',
      title: 'Read file',
      kind: 'read',
      raw_input: { filepath: '/abs/path/notes.md' },
      locations: [{ path: '/abs/path/notes.md' }],
    })
  })

  it('forwards a webfetch rawInput url unchanged', () => {
    const evt: ToolCallEvent = {
      type: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      title: 'webfetch',
      kind: 'fetch',
      rawInput: { url: 'https://example.com', format: 'text' },
    }
    expect(toToolCallBody(evt).raw_input).toEqual({ url: 'https://example.com', format: 'text' })
  })

  it('truncates long string values inside rawInput', () => {
    const longDiff = 'a'.repeat(500)
    const evt: ToolCallEvent = {
      type: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      title: 'Edit file',
      kind: 'edit',
      rawInput: { filepath: '/abs/short.md', diff: longDiff },
    }
    const body = toToolCallBody(evt) as { raw_input: Record<string, unknown> }
    expect(body.raw_input.filepath).toBe('/abs/short.md')
    expect(body.raw_input.diff).toBe('a'.repeat(250) + '… [truncated]')
  })

  it('keeps the Code Mode `code` argument whole but clamps its siblings', () => {
    const code = 'const a = 1\n'.repeat(80) // ~880 chars, far over the 250 cap
    const evt: ToolCallEvent = {
      type: 'tool_call',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      title: 'execute',
      rawInput: { code, note: 'x'.repeat(500) },
    }
    const body = toToolCallBody(evt) as { raw_input: Record<string, unknown> }
    expect(body.raw_input.code).toBe(code)
    expect(body.raw_input.note).toBe('x'.repeat(250) + '… [truncated]')
  })
})

describe('toUpdateBody', () => {
  it('passes through status/kind/content with snake_case keys', () => {
    const evt: ToolCallUpdateEvent = {
      type: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'done' } }] as never,
    }
    expect(toUpdateBody(evt)).toEqual({
      session_id: 'sess-1',
      tool_call_id: 'tc-1',
      status: 'completed',
      content: evt.content,
    })
  })

  it('keeps the Code Mode `code` whole but clamps its siblings', () => {
    const code = 'x'.repeat(900)
    const evt: ToolCallUpdateEvent = {
      type: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      title: 'execute',
      rawInput: { code, note: 'y'.repeat(400) },
    }
    const body = toUpdateBody(evt) as { raw_input: Record<string, unknown> }
    expect(body.raw_input.code).toBe(code)
    expect(body.raw_input.note).toBe('y'.repeat(250) + '… [truncated]')
  })

  it('omits absent optional fields', () => {
    const evt: ToolCallUpdateEvent = {
      type: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
    }
    expect(toUpdateBody(evt)).toEqual({
      session_id: 'sess-1',
      tool_call_id: 'tc-1',
    })
  })

  it('diffs a write reported as kind:"edit" without overwriting the display title', () => {
    const evt: ToolCallUpdateEvent = {
      type: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      kind: 'edit',
      title: 'Write /tmp/x',
      rawInput: { filePath: '/tmp/x', content: 'x\ny\n' },
    }
    const out = toUpdateBody(evt)
    // The title is consumed by toolCallDiff (the create fallback), but must NOT
    // be written into the body: an update's title is a runtime display string on
    // the completed frame, not the stable tool name that set the entry title.
    expect(out.title).toBeUndefined()
    expect(out.diff).toMatch(/^--- \/dev\/null/)
    expect(out.diff).toContain('+x')
    expect(out.diff).toContain('+y')
  })

  it('never overwrites the display title, even when the update title is a runtime string', () => {
    for (const title of ['cd /tmp/whatever && pnpm test', 'workspace/src/CHANGELOG.md', '0 todos']) {
      const out = toUpdateBody({
        type: 'tool_call_update',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        status: 'in_progress',
        title,
      })
      expect(out.title).toBeUndefined()
    }
  })

  it('does not fabricate a creation for an in-place edit with a content key', () => {
    const evt: ToolCallUpdateEvent = {
      type: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      kind: 'edit',
      title: 'Edit /tmp/x',
      rawInput: { filePath: '/tmp/x', content: 'x\ny\n' },
    }
    const out = toUpdateBody(evt)
    expect(out.title).toBeUndefined()
    expect(out.diff).toBeUndefined()
    // Still a params line, not a diff.
    expect(out.raw_input).toEqual({ filePath: '/tmp/x', content: 'x\ny\n' })
  })

  it('still diffs an update carrying oldString/newString', () => {
    const evt: ToolCallUpdateEvent = {
      type: 'tool_call_update',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      kind: 'edit',
      title: 'Edit /tmp/x',
      rawInput: { filePath: '/tmp/x', oldString: 'a\n', newString: 'b\n' },
    }
    const out = toUpdateBody(evt)
    expect(out.diff).toContain('--- a//tmp/x')
    expect(out.diff).toContain('-a')
    expect(out.diff).toContain('+b')
  })
})

describe('toPlanBody', () => {
  it('forwards entries verbatim under session_id', () => {
    const evt: PlanEvent = {
      type: 'plan',
      sessionId: 'sess-1',
      entries: [{ content: 'step a', priority: 'high', status: 'pending' }] as never,
    }
    expect(toPlanBody(evt)).toEqual({
      session_id: 'sess-1',
      entries: evt.entries,
    })
  })
})

describe('toAvailableCommandsBody', () => {
  it('encodes available_commands into the body ZNC021 decodes', () => {
    expect(
      toAvailableCommandsBody({
        type: 'available_commands',
        sessionId: 's-1',
        commands: [
          { name: 'plan', description: 'Switch to plan mode' },
          { name: 'compact', description: 'Compact the context' },
        ],
      }),
    ).toEqual({
      session_id: 's-1',
      available_commands: [
        { name: 'plan', description: 'Switch to plan mode' },
        { name: 'compact', description: 'Compact the context' },
      ],
    })
  })
})

describe('toErrorBody', () => {
  const threadRoot = '$root-event-id'

  it('encodes a full error TapEvent including acp_error and recovery URL', () => {
    const body = toErrorBody(
      {
        kind: 'error',
        agentId: 'alice',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        code: 'auth_missing',
        message: 'Authentication required',
        detail: 'claude-agent-acp returned RequestError on session/prompt',
        transient: false,
        acp_error: { code: -32000, message: 'Authentication required' },
      },
      threadRoot,
    )
    expect(body).toMatchObject({
      body: '⚠ [auth_missing] Authentication required',
      session_id: 'sess-1',
      turn_id: 'turn-1',
      code: 'auth_missing',
      message: 'Authentication required',
      detail: 'claude-agent-acp returned RequestError on session/prompt',
      transient: false,
      acp_error: { code: -32000, message: 'Authentication required' },
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root-event-id' },
    })
    expect(body.recovery).toMatch(/^https:\/\/zooid\.dev\/docs\//)
  })

  it('carries no msgtype — dev.zooid.error is not m.room.message, so the field is meaningless', () => {
    const body = toErrorBody(
      { kind: 'error', agentId: 'a', sessionId: 's', turnId: 't', code: 'auth_missing', message: 'x', transient: false },
      threadRoot,
    )
    expect(body).not.toHaveProperty('msgtype')
  })

  it('truncates message to 250 chars and detail to 2000 chars', () => {
    const body = toErrorBody(
      {
        kind: 'error',
        agentId: 'a',
        sessionId: 's',
        turnId: 't',
        code: 'internal',
        message: 'x'.repeat(500),
        detail: 'y'.repeat(5000),
        transient: false,
      },
      threadRoot,
    )
    expect((body.message as string).length).toBe(250)
    expect((body.detail as string).length).toBe(2000)
  })

  it('omits turn_id when null and omits acp_error when undefined', () => {
    const body = toErrorBody(
      {
        kind: 'error',
        agentId: 'a',
        sessionId: 's',
        turnId: null,
        code: 'container_exit',
        message: 'Container exited',
        transient: true,
      },
      threadRoot,
    )
    expect(body.turn_id).toBeUndefined()
    expect(body.acp_error).toBeUndefined()
  })

  it('omits session_id when null (failure preceded session/new)', () => {
    const body = toErrorBody(
      {
        kind: 'error',
        agentId: 'a',
        sessionId: null,
        turnId: null,
        code: 'image_pull_failed',
        message: 'pull failed',
        transient: true,
      },
      threadRoot,
    )
    expect(body.session_id).toBeUndefined()
  })
})

describe('toTurnEndBody', () => {
  it('carries the produced_output flag ZOD076 reads', () => {
    expect(toTurnEndBody({ agentId: 'claude', sessionId: 's1', producedOutput: true }, '$root')).toEqual({
      body: 'claude finished',
      agent_id: 'claude',
      session_id: 's1',
      produced_output: true,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    })
  })

  it('carries a preview of the final message — the prose itself never pushes', () => {
    // Agent prose goes out as m.notice and is silenced by
    // .m.rule.suppress_notices, so without this the only notification the user
    // gets says an agent finished and nothing about what it said.
    const out = toTurnEndBody(
      { agentId: 'claude', sessionId: 's1', producedOutput: true, lastMessage: 'the deploy is green' },
      '$root',
    )
    expect(out.last_message).toBe('the deploy is green')
    // body stays the turn-boundary summary a generic Matrix client renders.
    expect(out.body).toBe('claude finished')
  })

  it('collapses whitespace and truncates a long final message', () => {
    const out = toTurnEndBody(
      {
        agentId: 'claude',
        sessionId: 's1',
        producedOutput: true,
        lastMessage: '  line one\n\nline two   ' + 'x'.repeat(400),
      },
      '$root',
    )
    const preview = out.last_message as string
    expect(preview.length).toBe(140)
    expect(preview.startsWith('line one line two ')).toBe(true)
    expect(preview).not.toContain('\n')
  })

  it('omits last_message entirely when the turn produced nothing', () => {
    const out = toTurnEndBody({ agentId: 'claude', sessionId: 's1', producedOutput: false }, '$root')
    expect('last_message' in out).toBe(false)
  })

  it('marks an empty turn', () => {
    const out = toTurnEndBody(
      { agentId: 'claude', sessionId: 's1', producedOutput: false },
      '$root',
    )
    expect(out.produced_output).toBe(false)
    expect(out.body).toBe('claude finished without output')
  })

  it('carries turn_id and a verbatim stop_reason', () => {
    const out = toTurnEndBody(
      { agentId: 'claude', sessionId: 's1', producedOutput: false, turnId: 't1', stopReason: 'end_turn' },
      '$root',
    )
    expect(out).toMatchObject({ turn_id: 't1', stop_reason: 'end_turn', produced_output: false, session_id: 's1' })
  })

  it('does not interpret the stop reason', () => {
    const out = toTurnEndBody(
      { agentId: 'claude', sessionId: 's1', producedOutput: false, stopReason: 'refusal' },
      '$root',
    )
    expect(out.stop_reason).toBe('refusal')
    expect(out.body).toBe('claude finished without output')
  })

  it('omits turn_id and stop_reason when unknown', () => {
    const out = toTurnEndBody(
      { agentId: 'claude', sessionId: 's1', producedOutput: false, turnId: null },
      '$root',
    )
    expect('turn_id' in out).toBe(false)
    expect('stop_reason' in out).toBe(false)
  })

  it('carries no msgtype — a vestigial m.notice here would collide with .m.rule.suppress_notices', () => {
    const out = toTurnEndBody({ agentId: 'a', sessionId: 's', producedOutput: true }, '$r')
    expect(out).not.toHaveProperty('msgtype')
  })
})

describe('toActivityNoticeBody', () => {
  it('names the agent and the command it wants to run, and drops the reply hint', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        approval_id: 'a1b2',
        tool_call_id: 'tc-1',
        tool_kind: 'execute',
        tool_title: 'bash',
        tool_input: { command: 'git push --force origin main' },
        options: [],
      },
      'infra',
    )
    expect(body).toBe('🔐 infra wants to run: git push --force origin main — react 👍/👎')
    expect(body).not.toContain('reply')
    expect(body).not.toContain('approve ')
    expect(body).not.toContain('deny ')
  })

  it('names the file a write/edit tool wants to touch', () => {
    expect(
      toActivityNoticeBody(
        'dev.zooid.approval_request',
        {
          tool_kind: 'edit',
          tool_title: 'edit',
          tool_input: { filepath: '/workspace/src/x.ts' },
        },
        'dev',
      ),
    ).toBe('🔐 dev wants to edit: /workspace/src/x.ts — react 👍/👎')
  })

  it('names the ssh profile and the full shell command', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'docker exec coolify psql -c "select 1"' },
      },
      'infra',
    )
    expect(body).toBe(
      '🔐 infra wants to run: ssh.privileged-command on oracle: docker exec coolify psql -c "select 1" — react 👍/👎',
    )
  })

  it('puts a multiline ssh command in a fenced block instead of collapsing it', () => {
    const command = 'set -e\ncd /app\necho done'
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command },
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to run: ssh.privileged-command on oracle — react 👍/👎')
    expect(body).toContain('```sh\nset -e\ncd /app\necho done\n```')
  })

  it('falls back to the tool title and shows its input when there is no command or path', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      { tool_title: 'git push', tool_input: { ref: 'main' } },
      'architect',
    )
    expect(body).toContain('🔐 architect wants to use: git push — react 👍/👎')
    expect(body).toContain('"ref": "main"')
  })

  it('does not clamp a long approval command to the old 160-char glance cap', () => {
    const command = 'x'.repeat(3000)
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      { tool_kind: 'execute', tool_title: 'ssh_privileged-command', tool_input: { profile: 'oracle', command } },
      'dev',
    )
    expect(body).toBeDefined()
    expect(body).toContain(command)
    expect(body).not.toContain('[truncated')
  })

  it('shows a write/edit path and a unified diff or content preview', () => {
    const withDiff = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'edit',
        tool_title: 'edit',
        tool_input: { filepath: '/workspace/src/x.ts', oldString: 'const a = 1', newString: 'const a = 2' },
      },
      'dev',
    )
    expect(withDiff).toContain('🔐 dev wants to edit: /workspace/src/x.ts — react 👍/👎')
    expect(withDiff).toContain('-const a = 1')
    expect(withDiff).toContain('+const a = 2')

    const withPreview = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'edit',
        tool_title: 'edit',
        tool_input: { filepath: '/workspace/src/x.ts', content: 'line one\nline two' },
      },
      'dev',
    )
    expect(withPreview).toContain('🔐 dev wants to edit: /workspace/src/x.ts — react 👍/👎')
    expect(withPreview).toContain('line one\nline two')
  })

  it('names the path/pattern a read or grep call acts on', () => {
    expect(
      toActivityNoticeBody(
        'dev.zooid.approval_request',
        { tool_kind: 'read', tool_title: 'read', tool_input: { filePath: '/workspace/AGENTS.md' } },
        'dev',
      ),
    ).toBe('🔐 dev wants to read: /workspace/AGENTS.md — react 👍/👎')

    expect(
      toActivityNoticeBody(
        'dev.zooid.approval_request',
        {
          tool_kind: 'search',
          tool_title: 'grep',
          tool_input: { pattern: 'privileged-command', path: 'src/' },
        },
        'infra',
      ),
    ).toBe('🔐 infra wants to grep: privileged-command in src/ — react 👍/👎')
  })

  it('renders a Code Mode approval with the concrete gated call and the full script', () => {
    const script = [
      'const out = {};',
      'out.uid = await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'out.list = await tools.ssh["run-command"]({ profile: "oracle", command: "uptime" });',
      'return out;',
    ].join('\n')
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: script },
        gated_calls: [
          {
            server: 'ssh',
            tool: 'privileged-command',
            name: 'ssh.privileged-command',
            input: { profile: 'oracle', command: 'id -u' },
          },
        ],
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to run: ssh.privileged-command on oracle: id -u — react 👍/👎')
    expect(body).not.toContain('wants to use: execute')
    expect(body).toContain('Code Mode script:')
    expect(body).toContain(script)
  })

  it('renders the plugin permission message prominently above the full Code Mode script', () => {
    const script = [
      'const out = await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'return out;',
    ].join('\n')
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: script },
        permission_message: 'ssh.privileged-command on oracle: id -u',
      },
      'infra',
    )
    expect(body).toBeDefined()
    expect(body).toContain(
      '🔐 infra wants to run: ssh.privileged-command on oracle: id -u — react 👍/👎',
    )
    expect(body).toContain('Code Mode script:')
    expect(body).toContain(script)
    expect(body).not.toContain('Code Mode script (execute)')
  })

  it('renders a multiline fenced permission message and still includes the Code Mode script', () => {
    const command = 'set -e\ncd /app\necho "safe"'
    const message = `ssh.privileged-command on coolify:\n\`\`\`sh\n${command}\n\`\`\``
    const script = 'await tools.ssh["privileged-command"]({ profile: "coolify", command: "set -e" });'
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: script },
        permission_message: message,
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to run a Code Mode script (execute) — react 👍/👎')
    expect(body).toContain(message)
    expect(body).toContain('Code Mode script:')
    expect(body).toContain(script)
  })

  it('renders a multiline permission message unchanged when it carries no fences', () => {
    const message = 'ssh.privileged-command on coolify:\nline one\nline two'
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: 'return 1' },
        permission_message: message,
      },
      'infra',
    )
    expect(body).toContain(message)
    expect(body).toContain('```js\nreturn 1\n```')
  })

  it('caps an oversized permission message with an explicit truncation marker and stays within the body budget', () => {
    const message = `ssh.privileged-command on oracle: ${'x'.repeat(60_000)}`
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: 'return 1' },
        permission_message: message,
      },
      'infra',
    )
    expect(body).toContain('[truncated:')
    expect(Buffer.byteLength(body!, 'utf8')).toBeLessThanOrEqual(50_000)
    expect(body).toContain('Code Mode script:')
  })

  it('uses permission_message for a direct MCP approval while keeping file diffs', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'id -u' },
        permission_message: 'ssh.privileged-command on oracle: id -u',
      },
      'infra',
    )
    expect(body).toBe(
      '🔐 infra wants to run: ssh.privileged-command on oracle: id -u — react 👍/👎',
    )

    const multiline = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'set -e\nid -u' },
        permission_message: 'ssh.privileged-command on oracle:\n```sh\nset -e\nid -u\n```',
      },
      'infra',
    )
    expect(multiline).toContain('🔐 infra wants to run: ssh.privileged-command on oracle — react 👍/👎')
    expect(multiline).toContain('```sh\nset -e\nid -u\n```')
    expect(multiline?.match(/set -e/g)).toHaveLength(1)

    const edit = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'edit',
        tool_title: 'edit',
        tool_input: {
          filepath: '/workspace/src/x.ts',
          oldString: 'const a = 1',
          newString: 'const a = 2',
        },
        permission_message: 'some-permission-hook detail',
      },
      'dev',
    )
    expect(edit).toContain('some-permission-hook detail')
    expect(edit).toContain('-const a = 1')
    expect(edit).toContain('+const a = 2')
  })

  it('renders a plugin permission message prominently and still shows the full Code Mode script', () => {
    const script = 'await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });'
    const permissionMessage = 'ssh.privileged-command on oracle: id -u'
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: script },
        permission_message: permissionMessage,
      },
      'infra',
    )
    expect(body).toBe(
      [
        `🔐 infra wants to run: ${permissionMessage} — react 👍/👎`,
        `Code Mode script:\n\`\`\`js\n${script}\n\`\`\``,
      ].join('\n\n'),
    )
    expect(body).not.toContain('wants to use: execute')
  })

  it('keeps a multiline fenced permission message above the Code Mode script', () => {
    const script = 'await tools.ssh["privileged-command"]({ profile: "coolify", command: "set -e; id -u" });'
    const permissionMessage = [
      'ssh.privileged-command on coolify:',
      '```sh',
      'set -e',
      'id -u',
      'docker ps --format "{{.Names}}"',
      '```',
    ].join('\n')
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        permission_message: permissionMessage,
        tool_title: 'execute',
        tool_input: { code: script },
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to run a Code Mode script (execute) — react 👍/👎')
    expect(body).toContain(permissionMessage)
    expect(body).toContain(`Code Mode script:\n\`\`\`js\n${script}\n\`\`\``)
    // The message comes before the script.
    expect(body!.indexOf(permissionMessage)).toBeLessThan(body!.indexOf('Code Mode script:'))
  })

  it('truncates an oversized permission message with an explicit marker within the body budget', () => {
    const message = `ssh.privileged-command on oracle: ${'x'.repeat(60_000)}`
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_title: 'execute',
        tool_input: { code: 'return 1' },
        permission_message: message,
      },
      'infra',
    )
    expect(body).toContain('[truncated:')
    expect(Buffer.byteLength(body!, 'utf8')).toBeLessThanOrEqual(50_000)
  })

  it('uses a direct-tool permission message as the header without duplicating the command block', () => {
    const message = 'ssh.privileged-command on oracle: id -u'
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'id -u' },
        permission_message: message,
      },
      'infra',
    )
    expect(body).toBe(`🔐 infra wants to run: ${message} — react 👍/👎`)
  })

  it('keeps concrete command detail when a free-form permission message omits it', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'rm -rf /tmp/x' },
        permission_message: 'Run remote command',
      },
      'infra',
    )
    expect(body).toContain(
      '🔐 infra wants to run: ssh.privileged-command on oracle: rm -rf /tmp/x — react 👍/👎',
    )
    expect(body).toContain('Run remote command')
    expect(body).toContain('```sh\nrm -rf /tmp/x\n```')
  })

  it('keeps concrete input detail when a free-form permission message omits it', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_title: 'github_search_code',
        tool_input: { query: 'needle', page: 2 },
        permission_message: 'Approve remote search',
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to use: github_search_code — react 👍/👎')
    expect(body).toContain('Approve remote search')
    expect(body).toContain('"query": "needle"')
    expect(body).toContain('"page": 2')
  })

  it('does not treat a short command as covered by a longer permission message', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'id' },
        permission_message: 'ssh.privileged-command on oracle: id -u',
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to run: ssh.privileged-command on oracle: id — react 👍/👎')
    expect(body).toContain('ssh.privileged-command on oracle: id -u')
    expect(body).toContain('```sh\nid\n```')
  })

  it('does not treat a short command inside prose as covered', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'ls' },
        permission_message: 'Also harmless',
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to run: ssh.privileged-command on oracle: ls — react 👍/👎')
    expect(body).toContain('Also harmless')
    expect(body).toContain('```sh\nls\n```')
  })

  it('keeps tool and profile context when a permission message only repeats the command', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        tool_kind: 'execute',
        tool_title: 'ssh_privileged-command',
        tool_input: { profile: 'oracle', command: 'id -u' },
        permission_message: 'id -u',
      },
      'infra',
    )
    expect(body).toContain(
      '🔐 infra wants to run: ssh.privileged-command on oracle: id -u — react 👍/👎',
    )
    expect(body).toContain('id -u')
    expect(body).toContain('```sh\nid -u\n```')
  })

  it('renders the whole Code Mode script when no gated nested call was identified', () => {
    const script = `const long = "${'y'.repeat(3000)}";\nreturn tools.ghost.run({ x: 1 });`
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      { code_mode: true, tool_title: 'execute', tool_input: { code: script } },
      'infra',
    )
    expect(body).toContain('Code Mode script:')
    expect(body).toContain(script)
    expect(body).not.toContain('[truncated')
  })

  it('renders a Code Mode script from the wrapper title and code alone, with no parser output', () => {
    const script = [
      'const mangled = `${tools.ssh?.["privileged-command"]?.({ profile: "oracle" })}`;',
      '!! not actually valid javascript ((((',
    ].join('\n')
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      { tool_title: 'execute', tool_input: { code: script } },
      'infra',
    )
    expect(body).toContain(
      '🔐 infra wants to run a Code Mode script (execute) — react 👍/👎',
    )
    expect(body).toContain(`Code Mode script:\n\`\`\`js\n${script}\n\`\`\``)
    expect(body).not.toContain('wants to use: execute')
  })

  it('still shows the Code Mode script when it is dynamic or unknown', () => {
    const script = 'const name = "privileged-command"; await tools.ssh[name]({ profile: "oracle", command: "id -u" });'
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      { tool_title: 'code', tool_input: { code: script } },
      'dev',
    )
    expect(body).toContain('🔐 dev wants to run a Code Mode script (code) — react 👍/👎')
    expect(body).toContain(script)
  })

  it('shows the full gated-call count and omitted marker when bounded content trims calls', () => {
    const bounded = boundApprovalContent({
      code_mode: true,
      tool_title: 'execute',
      tool_input: { code: 'await Promise.all(calls)' },
      gated_calls: Array.from({ length: 1000 }, (_, index) => ({
        server: 'ssh',
        tool: 'privileged-command',
        name: 'ssh.privileged-command',
        input: { profile: `host-${index}`, command: 'x'.repeat(40) },
      })),
    })
    const body = toActivityNoticeBody('dev.zooid.approval_request', bounded, 'infra')
    expect(body).toContain('wants to run 1000 gated calls')
    expect(body).toContain('more gated calls omitted by the Matrix approval event size limit')
    expect(body).not.toContain('wants to run 250 gated calls')
  })

  it('does not treat a title-less tool with a code input as Code Mode', () => {
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      { tool_kind: 'other', tool_input: { code: 'print(1)' } },
      'dev',
    )
    expect(body).toContain('🔐 dev wants to use: other — react 👍/👎')
    expect(body).not.toContain('Code Mode script:')
  })

  it('lists each gated call when several are invoked in one script', () => {
    const script = [
      'await tools.ssh["privileged-command"]({ profile: "oracle", command: "id -u" });',
      'await tools.ssh["destructive-command"]({ profile: "oracle", command: "rm -rf /tmp/x" });',
    ].join('\n')
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      {
        code_mode: true,
        tool_title: 'execute',
        tool_input: { code: script },
        gated_calls: [
          { name: 'ssh.privileged-command', input: { profile: 'oracle', command: 'id -u' } },
          { name: 'ssh.destructive-command', input: { profile: 'oracle', command: 'rm -rf /tmp/x' } },
        ],
      },
      'infra',
    )
    expect(body).toContain('🔐 infra wants to run 2 gated calls: ssh.privileged-command on oracle, ssh.destructive-command on oracle — react 👍/👎')
    expect(body).toContain('id -u')
    expect(body).toContain('rm -rf /tmp/x')
    expect(body).toContain(script)
  })

  it('caps an extreme payload with an explicit marker instead of a silent truncation', () => {
    const script = `// ${'z'.repeat(60_000)}`
    const body = toActivityNoticeBody(
      'dev.zooid.approval_request',
      { code_mode: true, tool_title: 'execute', tool_input: { code: script } },
      'infra',
    )
    expect(body).toContain('[truncated:')
    expect(Buffer.byteLength(body!, 'utf8')).toBeLessThanOrEqual(50_000)
  })

  it('mirrors an error, reusing its body (a stock client cannot render the custom event)', () => {
    expect(
      toActivityNoticeBody('dev.zooid.error', { body: '⚠ [x] boom', code: 'x' }),
    ).toBe('⚠ [x] boom')
  })

  it('does not mirror the foldable activity events (folded into the per-turn line)', () => {
    expect(
      toActivityNoticeBody('dev.zooid.tool_call', { title: 'Run tests', status: 'pending' }),
    ).toBeNull()
    expect(
      toActivityNoticeBody('dev.zooid.tool_call_update', { tool_call_id: 'tc-1', status: 'completed' }),
    ).toBeNull()
    expect(toActivityNoticeBody('dev.zooid.plan', { entries: [{ content: 'a' }] })).toBeNull()
    expect(
      toActivityNoticeBody('dev.zooid.available_commands_update', { available_commands: [] }),
    ).toBeNull()
  })

  it('does not mirror the turn.end boundary marker', () => {
    expect(
      toActivityNoticeBody('dev.zooid.turn.end', { body: 'claude finished', agent_id: 'claude' }),
    ).toBeNull()
  })

  it('does not mirror the workforce state event or unknown types', () => {
    expect(toActivityNoticeBody('dev.zooid.workforce', { version: 1 })).toBeNull()
    expect(toActivityNoticeBody('dev.zooid.something_new', { foo: 1 })).toBeNull()
  })

  it('does not mirror a body-carrying event other than error', () => {
    expect(toActivityNoticeBody('dev.zooid.plan', { body: 'custom', entries: [] })).toBeNull()
  })
})

describe('toolParamsText', () => {
  it('renders an object as compact key=value pairs', () => {
    expect(toolParamsText({ command: 'git status' })).toBe('command=git status')
    expect(toolParamsText({ filepath: '/a/b.ts', line: 3 })).toBe('filepath=/a/b.ts, line=3')
  })

  it('renders a bare string as itself', () => {
    expect(toolParamsText('git status')).toBe('git status')
  })

  it('collapses whitespace and clamps a long value', () => {
    expect(toolParamsText({ command: 'a\n  b' })).toBe('command=a b')
    const clamped = toolParamsText({ command: 'x'.repeat(300) })!
    expect(clamped).toHaveLength(200)
    expect(clamped.startsWith('command=xxx')).toBe(true)
    expect(clamped.endsWith('…')).toBe(true)
  })

  it('returns undefined for nullish or empty input', () => {
    expect(toolParamsText(undefined)).toBeUndefined()
    expect(toolParamsText(null)).toBeUndefined()
    expect(toolParamsText({})).toBeUndefined()
    expect(toolParamsText('')).toBeUndefined()
  })

  it('drops the omitted keys and keeps the rest of the input', () => {
    const raw = {
      filePath: 'src/x.ts',
      oldString: 'a',
      newString: 'b',
      replace_all: true,
      expected_replacements: 2,
    }
    expect(toolParamsText(raw, DIFF_PARAM_KEYS)).toBe(
      'filePath=src/x.ts, replace_all=true, expected_replacements=2',
    )
    // Without the omit set nothing is filtered.
    expect(toolParamsText(raw)).toContain('oldString=a')
  })
})

describe('toolCodeText', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'execute',
    ...over,
  })

  it('returns the whole script of a Code-Mode call, newlines preserved', () => {
    expect(toolCodeText(entry({ rawInput: { code: 'const a = 1\nreturn a' } }))).toBe(
      'const a = 1\nreturn a',
    )
    // `code_mode_execute` → head `code`.
    expect(toolCodeText(entry({ title: 'code_mode_execute', rawInput: { code: 'x' } }))).toBe('x')
  })

  it('does not clamp a long script', () => {
    const code = 'x'.repeat(5000)
    expect(toolCodeText(entry({ rawInput: { code } }))).toBe(code)
  })

  it('is undefined for other tools or a missing/non-string code', () => {
    expect(toolCodeText(entry({ title: 'bash', rawInput: { command: 'ls' } }))).toBeUndefined()
    expect(toolCodeText(entry({ rawInput: { other: 1 } }))).toBeUndefined()
    expect(toolCodeText(entry({ rawInput: { code: 42 } }))).toBeUndefined()
    expect(toolCodeText(entry({}))).toBeUndefined()
  })
})

describe('toolOutputText', () => {
  it('extracts text content blocks', () => {
    expect(
      toolOutputText([{ type: 'content', content: { type: 'text', text: 'ok, 12 passed' } }]),
    ).toBe('ok, 12 passed')
  })

  it('joins multiple entries with a newline', () => {
    expect(
      toolOutputText([
        { type: 'content', content: { type: 'text', text: 'first' } },
        { type: 'content', content: { type: 'text', text: 'second' } },
      ]),
    ).toBe('first\nsecond')
  })

  it('renders a diff entry from its path and new text', () => {
    expect(toolOutputText([{ type: 'diff', path: '/a/b.ts', newText: '+line' }])).toBe(
      '/a/b.ts: +line',
    )
  })

  it('clamps each long entry', () => {
    const out = toolOutputText([
      { type: 'content', content: { type: 'text', text: 'x'.repeat(300) } },
    ])!
    expect(out).toHaveLength(200)
    expect(out.endsWith('…')).toBe(true)
  })

  it('clamps the joined output per tool, not just per entry', () => {
    const out = toolOutputText([
      { type: 'content', content: { type: 'text', text: 'a'.repeat(200) } },
      { type: 'content', content: { type: 'text', text: 'b'.repeat(200) } },
      { type: 'content', content: { type: 'text', text: 'c'.repeat(200) } },
    ])!
    expect(out).toHaveLength(200)
    expect(out.endsWith('…')).toBe(true)
  })

  it('renders a terminal entry as its id', () => {
    expect(toolOutputText([{ type: 'terminal', terminalId: 't-1' }])).toBe('terminal t-1')
  })

  it('returns undefined when nothing is renderable', () => {
    expect(toolOutputText(undefined)).toBeUndefined()
    expect(toolOutputText([])).toBeUndefined()
    expect(toolOutputText([{ type: 'content', content: { type: 'image' } }])).toBeUndefined()
  })
})

describe('turnGroupSummary', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'bash',
    ...over,
  })

  it('reads `🔧 <agent>: <N tools> — <last tool>` with no status word', () => {
    expect(turnGroupSummary('dev', [entry({ title: 'bash', status: 'completed' })])).toBe(
      '🔧 dev: 1 tool — >_ bash @local',
    )
    expect(
      turnGroupSummary('dev', [
        entry({ title: 'a' }),
        entry({ toolCallId: 'tc-2', title: 'b', status: 'in_progress' }),
      ]),
    ).toBe('🔧 dev: 2 tools — 🛠 b')
  })

  it('names the last tool’s file instead of a read/write tool word', () => {
    expect(
      turnGroupSummary('dev', [
        entry({ title: 'read /workspace/src/x.ts', path: '/workspace/src/x.ts' }),
      ]),
    ).toBe('🔧 dev: 1 tool — 📖 /workspace/src/x.ts')
  })

  it('appends the machine the last shell call ran on', () => {
    expect(
      turnGroupSummary('dev', [entry({ title: 'ssh_run-command', machine: 'coolify' })]),
    ).toBe('🔧 dev: 1 tool — >_ run-command @coolify')
    expect(turnGroupSummary('dev', [entry({ title: 'bash' })])).toBe(
      '🔧 dev: 1 tool — >_ bash @local',
    )
  })

  it('keeps the machine on the summary line even when the last tool is clamped', () => {
    const summary = turnGroupSummary('dev', [entry({ title: `bash ${'x'.repeat(400)}` })])
    expect(summary.endsWith('… @local')).toBe(true)
    expect(summary.length).toBeLessThanOrEqual(200)
  })

  it('reads a plan-only group as 0 tools — plan', () => {
    expect(turnGroupSummary('dev', [], 'plan (2 steps)')).toBe('🔧 dev: 0 tools — plan')
  })
})

describe('turnGroupBody', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'bash',
    ...over,
  })

  it('renders the summary then each tool line, params and output, in order', () => {
    expect(
      turnGroupBody('dev', [
        entry({
          title: 'bash',
          status: 'in_progress',
          params: 'command=git status',
          output: 'clean',
        }),
        entry({
          toolCallId: 'tc-2',
          title: 'edit src/x.ts',
          status: 'completed',
          params: 'filepath=src/x.ts',
        }),
      ]),
    ).toBe(
      [
        '🔧 dev: 2 tools — ✏️ edit src/x.ts',
        '⏳ >_ bash @local',
        'command=git status',
        '────────────────',
        'clean',
        '',
        '────────────────',
        '✓ ✏️ edit src/x.ts',
        'filepath=src/x.ts',
      ].join('\n'),
    )
  })

  it('draws a rule between a tool’s params and its output (Option 3)', () => {
    const body = turnGroupBody('dev', [
      entry({ title: 'bash', params: 'command=npm test, cwd=/workspace', output: '12 passed' }),
    ])
    expect(body.split('\n')).toEqual([
      '🔧 dev: 1 tool — >_ bash @local',
      '• >_ bash @local',
      'command=npm test, cwd=/workspace',
      '────────────────',
      '12 passed',
    ])
  })

  it('fences a Code Mode script so a markdown client keeps its line breaks', () => {
    const body = turnGroupBody('dev', [
      entry({
        title: 'execute',
        status: 'completed',
        rawInput: { code: 'const a = 1\nreturn a' },
        output: 'done',
      }),
    ])
    expect(body.split('\n')).toEqual([
      '🔧 dev: 1 tool — 📜 execute',
      '✓ 📜 execute',
      '```',
      'const a = 1',
      'return a',
      '```',
      '────────────────',
      'done',
    ])
  })

  it('separates consecutive tool sections with a blank line and a rule', () => {
    const body = turnGroupBody('dev', [
      entry({ toolCallId: 'tc-1', title: 'bash', status: 'completed', output: 'clean' }),
      entry({ toolCallId: 'tc-2', title: 'Read file', status: 'completed' }),
    ])
    expect(body.split('\n')).toEqual([
      '🔧 dev: 2 tools — 📖 Read file',
      '✓ >_ bash @local',
      'clean',
      '',
      '────────────────',
      '✓ 📖 Read file',
    ])
  })

  it('shows the params line and the diff together, params first', () => {
    const body = turnGroupBody('dev', [
      entry({
        title: 'edit src/x.ts',
        status: 'completed',
        params: 'filePath=src/x.ts, replace_all=false',
        diff: '--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b',
        output: 'ok',
      }),
    ])
    expect(body.split('\n')).toEqual([
      '🔧 dev: 1 tool — ✏️ edit src/x.ts',
      '✓ ✏️ edit src/x.ts',
      'filePath=src/x.ts, replace_all=false',
      '--- a/src/x.ts',
      '+++ b/src/x.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '────────────────',
      'ok',
    ])
  })

  it('adds no rule when a tool has params or output alone', () => {
    expect(turnGroupBody('dev', [entry({ title: 'bash', params: 'command=ls' })])).toBe(
      '🔧 dev: 1 tool — >_ bash @local\n• >_ bash @local\ncommand=ls',
    )
    expect(turnGroupBody('dev', [entry({ title: 'bash', output: 'clean' })])).toBe(
      '🔧 dev: 1 tool — >_ bash @local\n• >_ bash @local\nclean',
    )
  })

  it('renders a multi-line output one line per entry', () => {
    expect(
      turnGroupBody('dev', [entry({ title: 'bash', output: 'first\nsecond' })]),
    ).toBe('🔧 dev: 1 tool — >_ bash @local\n• >_ bash @local\nfirst\nsecond')
  })

  it('appends the plan detail as the last line', () => {
    expect(turnGroupBody('dev', [entry({ title: 'Read file' })], 'plan (2 steps)')).toBe(
      '🔧 dev: 1 tool — 📖 Read file\n• 📖 Read file\n🗒 plan (2 steps)',
    )
  })

  it('caps a runaway group to its newest entries and summarises the hidden remainder', () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      entry({ toolCallId: `tc-${i}`, title: `tool-${i}`, status: 'completed' }),
    )
    const body = turnGroupBody('dev', many)
    const lines = body.split('\n')
    expect(lines[0]).toBe('🔧 dev: 25 tools — 🛠 tool-24')
    expect(lines[1]).toBe('… 5 more')
    expect(lines[2]).toBe('✓ 🛠 tool-5')
    expect(lines.at(-1)).toBe('✓ 🛠 tool-24')
    expect(body).not.toContain('✓ 🛠 tool-4')
  })

  it('stays under the total-size cap even with fat params and output', () => {
    const fat = Array.from({ length: 20 }, (_, i) =>
      entry({
        toolCallId: `tc-${i}`,
        title: `tool-${i}`,
        status: 'completed',
        params: 'p'.repeat(200),
        output: 'o'.repeat(200),
      }),
    )
    const body = turnGroupBody('dev', fat)
    expect(body).toMatch(/… \d+ more/)
    expect(body).not.toContain('✓ 🛠 tool-0')
    expect(body.length).toBeLessThan(9000)
  })

  it('always shows the newest entry, even when it alone exceeds the size budget', () => {
    const body = turnGroupBody('dev', [
      entry({ title: 'bash', status: 'completed', output: 'x'.repeat(9000) }),
    ])
    expect(body).toContain('✓ >_ bash @local')
    expect(body).toContain('x'.repeat(20))
    expect(body).not.toContain('more')
  })
})

describe('turnGroupHtml', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'bash',
    ...over,
  })

  it('wraps the group in one collapsed <details> whose <summary> is first', () => {
    const html = turnGroupHtml('dev', [
      entry({ title: 'bash', status: 'in_progress' }),
      entry({ toolCallId: 'tc-2', title: 'edit src/x.ts', status: 'completed' }),
    ])
    expect(html).toBe(
      '<details><summary>🔧 dev: 2 tools — ✏️ edit src/x.ts</summary>' +
        '⏳ &gt;_ bash @local<br>✓ ✏️ edit src/x.ts</details>',
    )
    expect(html.startsWith('<details><summary>')).toBe(true)
    expect(html).not.toContain('<details open')
    expect(html).not.toContain(' open>')
  })

  it('nests a <details> per tool with input and output in separate <pre><code> blocks', () => {
    const html = turnGroupHtml('dev', [
      entry({
        title: 'bash',
        status: 'completed',
        params: 'command=git status',
        output: 'clean tree',
      }),
    ])
    expect(html).toBe(
      '<details><summary>🔧 dev: 1 tool — &gt;_ bash @local</summary>' +
        '<details><summary>✓ &gt;_ bash @local</summary>' +
        '<pre><code>command=git status</code></pre><pre><code>clean tree</code></pre></details>' +
        '</details>',
    )
    // The tool line is the inner <summary>; input and output are separate blocks.
    expect(html).toContain('<details><summary>✓ &gt;_ bash @local</summary><pre><code>command=git status')
    expect(html).toContain('</code></pre><pre><code>clean tree</code></pre>')
    // No icon prefixes on the input/output text.
    expect(html).not.toContain('⚙')
    expect(html).not.toContain('↳')
  })

  it('does not wrap a tool with no input/output in a dead <details>', () => {
    const html = turnGroupHtml('dev', [entry({ title: 'Read file', status: 'completed' })])
    expect(html).toBe(
      '<details><summary>🔧 dev: 1 tool — 📖 Read file</summary>✓ 📖 Read file</details>',
    )
    expect(html.match(/<details>/g)).toHaveLength(1)
  })

  it('separates collapsible tools with a single <br> and no rule', () => {
    const html = turnGroupHtml('dev', [
      entry({
        toolCallId: 'tc-1',
        title: 'bash',
        status: 'completed',
        params: 'command=ls',
        output: 'clean',
      }),
      entry({ toolCallId: 'tc-2', title: 'Read file', status: 'completed' }),
    ])
    expect(html).toBe(
      '<details><summary>🔧 dev: 2 tools — 📖 Read file</summary>' +
        '<details><summary>✓ &gt;_ bash @local</summary>' +
        '<pre><code>command=ls</code></pre><pre><code>clean</code></pre></details>' +
        '<br>✓ 📖 Read file</details>',
    )
    expect(html).not.toContain('<hr>')
  })

  it('keeps a Code Mode script on literal newlines so line-counting clients keep its lines', () => {
    const html = turnGroupHtml('dev', [
      entry({
        title: 'execute',
        status: 'completed',
        rawInput: { code: 'const a = 1\nreturn a' },
      }),
    ])
    // Literal `\n`, never `<br>`: Element Web/Desktop counts `\n` for its line
    // numbers and highlights from `textContent`, and Element X takes the
    // `<pre>`'s `wholeText` — a `<br>` would collapse the script to one line.
    expect(html).toContain('<pre><code>const a = 1\nreturn a</code></pre>')
  })

  it('escapes HTML-significant text in the tool line, params and output', () => {
    const html = turnGroupHtml('dev', [
      entry({ title: '<b>bash</b>', params: 'cmd=<i>&</i>', output: '<u>x</u>' }),
    ])
    expect(html).toContain('&lt;b&gt;bash&lt;/b&gt;')
    expect(html).toContain('cmd=&lt;i&gt;&amp;&lt;/i&gt;')
    expect(html).toContain('&lt;u&gt;x&lt;/u&gt;')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('<i>')
    expect(html).not.toContain('<u>')
  })

  it('escapes HTML-significant characters in the summary, params and output', () => {
    const html = turnGroupHtml('dev', [
      entry({
        title: '<script>&"x"</script>',
        params: 'cmd=<b>&</b>',
        output: '<i>"o"</i>',
      }),
    ])
    expect(html).toContain('&lt;script&gt;&amp;&quot;x&quot;&lt;/script&gt;')
    expect(html).toContain('cmd=&lt;b&gt;&amp;&lt;/b&gt;')
    expect(html).toContain('&lt;i&gt;&quot;o&quot;&lt;/i&gt;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('<i>')
  })

  it('renders the plan detail as a final <br> segment', () => {
    expect(turnGroupHtml('dev', [entry({ title: 'Read file' })], 'plan (2 steps)')).toBe(
      '<details><summary>🔧 dev: 1 tool — 📖 Read file</summary>• 📖 Read file<br>🗒 plan (2 steps)</details>',
    )
  })

  it('caps a runaway group with a `… K more` line', () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      entry({ toolCallId: `tc-${i}`, title: `tool-${i}`, status: 'completed' }),
    )
    const html = turnGroupHtml('dev', many)
    expect(
      html.startsWith(
        '<details><summary>🔧 dev: 25 tools — 🛠 tool-24</summary>… 5 more<br>✓ 🛠 tool-5<br>',
      ),
    ).toBe(true)
    expect(html.endsWith('✓ 🛠 tool-24</details>')).toBe(true)
    expect(html).not.toContain('tool-4')
  })
})

describe('turnFinalBody', () => {
  it('summarizes the turn with the agent name', () => {
    expect(turnFinalBody('dev', { toolCount: 3, fileCount: 2 }, false)).toBe(
      '✅ dev: done · 3 tools · 2 files',
    )
  })

  it('pluralizes a single tool and a single file', () => {
    expect(turnFinalBody('dev', { toolCount: 1, fileCount: 1 }, false)).toBe(
      '✅ dev: done · 1 tool · 1 file',
    )
    expect(turnFinalBody('dev', { toolCount: 2, fileCount: 1 }, false)).toBe(
      '✅ dev: done · 2 tools · 1 file',
    )
  })

  it('marks a failed turn', () => {
    expect(turnFinalBody('dev', { toolCount: 1, fileCount: 0 }, true)).toBe(
      '⚠️ dev: failed · 1 tool · 0 files',
    )
  })
})

describe('toolEntryPath', () => {
  it('reads the path-ish keys of raw_input, preferring filePath', () => {
    expect(toolEntryPath({ raw_input: { filePath: '/a/b.ts' } })).toBe('/a/b.ts')
    expect(toolEntryPath({ raw_input: { filepath: '/a/b.ts' } })).toBe('/a/b.ts')
    expect(toolEntryPath({ raw_input: { file_path: '/a/b.ts' } })).toBe('/a/b.ts')
    expect(toolEntryPath({ raw_input: { path: '/a/b.ts' } })).toBe('/a/b.ts')
    expect(toolEntryPath({ raw_input: { path: '/a', filePath: '/b' } })).toBe('/b')
  })

  it('falls back to the first locations[].path', () => {
    expect(
      toolEntryPath({ locations: [{ path: '/a/one.ts' }, { path: '/a/two.ts' }] }),
    ).toBe('/a/one.ts')
    expect(toolEntryPath({ raw_input: { command: 'ls' }, locations: [{ path: '/a' }] })).toBe(
      '/a',
    )
  })

  it('returns undefined when the tool names no file', () => {
    expect(toolEntryPath({})).toBeUndefined()
    expect(toolEntryPath({ raw_input: { command: 'ls' } })).toBeUndefined()
    expect(toolEntryPath({ raw_input: 'ls' })).toBeUndefined()
    expect(toolEntryPath({ locations: [{ nope: 1 }] })).toBeUndefined()
  })
})

describe('toolEntryMachine', () => {
  it('prefers the ssh-mcp profile, then host/hostname', () => {
    expect(toolEntryMachine({ raw_input: { profile: 'coolify', host: 'x' } })).toBe('coolify')
    expect(toolEntryMachine({ raw_input: { host: 'router.local' } })).toBe('router.local')
    expect(toolEntryMachine({ raw_input: { hostname: 'pve' } })).toBe('pve')
  })

  it('returns undefined when the event names no machine', () => {
    expect(toolEntryMachine({})).toBeUndefined()
    expect(toolEntryMachine({ raw_input: { command: 'ls' } })).toBeUndefined()
    expect(toolEntryMachine({ raw_input: 'ls' })).toBeUndefined()
    expect(toolEntryMachine({ raw_input: null })).toBeUndefined()
  })

  it('clamps a long host so it cannot eat the line', () => {
    const machine = toolEntryMachine({ raw_input: { host: 'h'.repeat(200) } })!
    expect(machine).toHaveLength(40)
  })
})

describe('toolEntryLine', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'bash',
    ...over,
  })

  it('renders a completed tool as ✓ <icon> <title> — no status word', () => {
    expect(toolEntryLine(entry({ status: 'completed' }))).toBe('✓ >_ bash @local')
  })

  it('renders an in-flight tool with a ⏳ glyph and no label', () => {
    expect(toolEntryLine(entry({ title: 'edit src/x.ts', status: 'in_progress' }))).toBe(
      '⏳ ✏️ edit src/x.ts',
    )
  })

  it('renders a failed tool as ✗ <icon> <title> — no status word', () => {
    expect(toolEntryLine(entry({ title: 'edit', status: 'failed' }))).toBe('✗ ✏️ edit')
  })

  it('renders a statusless tool with a neutral glyph', () => {
    expect(toolEntryLine(entry({ title: 'Read file' }))).toBe('• 📖 Read file')
  })

  it('shows the file path instead of the tool word for read/write tools', () => {
    expect(
      toolEntryLine(
        entry({ title: 'read /workspace/AGENTS.md', status: 'completed', path: '/workspace/AGENTS.md' }),
      ),
    ).toBe('✓ 📖 /workspace/AGENTS.md')
    expect(toolEntryLine(entry({ title: 'write', status: 'completed', path: '/workspace/src/x.ts' }))).toBe(
      '✓ ✏️ /workspace/src/x.ts',
    )
  })

  it('shows the request URL instead of the tool word for a web fetch', () => {
    const line = toolEntryLine(
      entry({
        title: 'webfetch',
        status: 'completed',
        rawInput: { url: 'https://example.com', format: 'text' },
      }),
    )
    expect(line).toBe('✓ 🌐 https://example.com')
  })

  it('shows the search keywords instead of the tool word for a web search', () => {
    expect(
      toolEntryLine(
        entry({ title: 'websearch', status: 'completed', rawInput: { query: 'zooid websocket' } }),
      ),
    ).toBe('✓ 🌐 zooid websocket')
    expect(toolEntryLine(entry({ title: 'websearch', rawInput: { q: 'matrix appservice' } }))).toBe(
      '• 🌐 matrix appservice',
    )
  })

  it('ignores a stray url on a web search and falls back to the title with no query', () => {
    expect(
      toolEntryLine(
        entry({ title: 'websearch', rawInput: { url: 'https://example.com', query: 'zooid docs' } }),
      ),
    ).toBe('• 🌐 zooid docs')
    expect(toolEntryLine(entry({ title: 'websearch' }))).toBe('• 🌐 websearch')
  })

  it('keeps the title for a web fetch that names no url', () => {
    expect(toolEntryLine(entry({ title: 'webfetch' }))).toBe('• 🌐 webfetch')
  })

  it('ignores a url on a tool that is not a web call', () => {
    expect(toolEntryLine(entry({ title: 'read', rawInput: { url: 'https://example.com' } }))).toBe(
      '• 📖 read',
    )
    expect(toolEntryLine(entry({ title: 'bash', rawInput: { url: 'https://example.com' } }))).toBe(
      '• >_ bash @local',
    )
  })

  it('clamps a long web url so it cannot eat the line', () => {
    const line = toolEntryLine(
      entry({ title: 'webfetch', rawInput: { url: `https://example.com/${'x'.repeat(400)}` } }),
    )
    expect(line.startsWith('• 🌐 https://example.com/')).toBe(true)
    expect(line.endsWith('…')).toBe(true)
    expect(line.length).toBeLessThanOrEqual(200)
  })

  it('keeps the title for a path-bearing tool that named no file', () => {
    expect(toolEntryLine(entry({ title: 'Read file' }))).toBe('• 📖 Read file')
  })

  it('never shows a path for a tool that is not a reader or writer', () => {
    expect(toolEntryLine(entry({ title: 'grep', path: '/a' }))).toBe('• 🔍 grep')
  })

  it('names the machine of a remote shell call, or local for a container one', () => {
    expect(toolEntryLine(entry({ title: 'ssh_run-command', machine: 'coolify' }))).toBe(
      '• >_ run-command @coolify',
    )
    expect(toolEntryLine(entry({ title: 'bash' }))).toBe('• >_ bash @local')
    expect(toolEntryLine(entry({ title: 'bash', machine: 'hass' }))).toBe('• >_ bash @hass')
    expect(toolEntryLine(entry({ title: 'Verify' }))).toBe('• 🛠 Verify')
    expect(toolEntryLine(entry({ title: 'execute', rawInput: { code: 'x' } }))).toBe(
      '• 📜 execute',
    )
  })

  it('puts the executed command after the host for a local shell call', () => {
    expect(
      toolEntryLine(
        entry({
          title: 'bash',
          status: 'completed',
          rawInput: { command: 'docker exec app ls', cwd: '/workspace' },
        }),
      ),
    ).toBe('✓ >_ @local docker exec app ls')
  })

  it('puts the executed command after the ssh-mcp profile for a remote call', () => {
    const content = {
      raw_input: { command: 'docker exec app ls', profile: 'coolify' },
    }
    expect(
      toolEntryLine({
        toolCallId: 'tc-1',
        title: 'ssh_run-command',
        machine: toolEntryMachine(content),
        rawInput: content.raw_input,
      }),
    ).toBe('• >_ @coolify docker exec app ls')
  })

  it('treats a whitespace-only command as no command', () => {
    expect(
      toolEntryLine(entry({ title: 'bash', rawInput: { command: '   ' } })),
    ).toBe('• >_ bash @local')
  })

  it('collapses a multi-line shell command onto one tagline', () => {
    expect(
      toolEntryLine(entry({ title: 'bash', rawInput: { command: 'cd /app\npnpm test' } })),
    ).toBe('• >_ @local cd /app pnpm test')
  })

  it('keeps the title and trailing machine for a shell call that names no command', () => {
    expect(toolEntryLine(entry({ title: 'bash' }))).toBe('• >_ bash @local')
    expect(toolEntryLine(entry({ title: 'ssh_run-command', machine: 'coolify' }))).toBe(
      '• >_ run-command @coolify',
    )
  })

  it('ignores a command on a tool that is not a shell call', () => {
    expect(toolEntryLine(entry({ title: 'read', rawInput: { command: 'ls' } }))).toBe('• 📖 read')
    expect(
      toolEntryLine(
        entry({ title: 'webfetch', rawInput: { command: 'ls', url: 'https://example.com' } }),
      ),
    ).toBe('• 🌐 https://example.com')
  })

  it('clamps a long shell command so it cannot eat the line', () => {
    const line = toolEntryLine(
      entry({
        title: 'bash',
        status: 'completed',
        rawInput: { command: `echo ${'x'.repeat(400)}` },
      }),
    )
    expect(line.startsWith('✓ >_ @local echo ')).toBe(true)
    expect(line.endsWith('…')).toBe(true)
    expect(line.length).toBeLessThanOrEqual(200)
  })

  it('keeps the machine on the line even when a long title is clamped', () => {
    const line = toolEntryLine(
      entry({ title: `bash ${'x'.repeat(400)}`, status: 'completed' }),
    )
    expect(line.endsWith('… @local')).toBe(true)
    expect(line.length).toBeLessThanOrEqual(200)
  })

  it('shows only the tagline — never raw tool output', () => {
    const line = toolEntryLine(entry({ status: 'completed', output: 'ok', params: 'command=x' }))
    expect(line).toBe('✓ >_ bash @local')
    expect(line).not.toContain('·')
    expect(line).not.toContain('ok')
    expect(line).not.toContain('command=x')
  })
})

describe('family subjects', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'bash',
    ...over,
  })

  it('strips the family prefix from the verb but keeps the specific one', () => {
    expect(toolEntryLine(entry({ title: 'github_get_me' }))).toBe('• 🐙 get_me')
    expect(toolEntryLine(entry({ title: 'coolify_get_infrastructure_overview' }))).toBe(
      '• ☁️ get_infrastructure_overview',
    )
    expect(toolEntryLine(entry({ title: 'ha_GetDateTime' }))).toBe('• 🏠 GetDateTime')
    expect(toolEntryLine(entry({ title: 'zooid-context_zooid_get_rooms' }))).toBe('• 💬 get_rooms')
    expect(
      toolEntryLine(
        entry({
          title: 'zooid-context-11111111-1111-4111-8111-111111111111_zooid_get_rooms',
        }),
      ),
    ).toBe('• 💬 get_rooms')
    expect(toolEntryLine(entry({ title: 'task' }))).toBe('• 🤖 task')
    expect(toolEntryLine(entry({ title: 'grep' }))).toBe('• 🔍 grep')
  })

  it('names the GitHub subject from the repo, path, number, ref, head, query, team or user', () => {
    expect(
      toolEntryLine(
        entry({
          title: 'github_get_file_contents',
          rawInput: { owner: 'MarioCakeDev', repo: 'zooid', path: 'src/x.ts', ref: 'main' },
        }),
      ),
    ).toBe('• 🐙 get_file_contents MarioCakeDev/zooid:src/x.ts')
    expect(
      toolEntryLine(
        entry({ title: 'github_issue_read', rawInput: { owner: 'o', repo: 'r', issue_number: 42 } }),
      ),
    ).toBe('• 🐙 issue_read o/r#42')
    expect(
      toolEntryLine(
        entry({
          title: 'github_get_commit',
          rawInput: { owner: 'o', repo: 'r', sha: 'abcdef1234567890' },
        }),
      ),
    ).toBe('• 🐙 get_commit o/r@abcdef123456')
    expect(
      toolEntryLine(
        entry({
          title: 'github_create_pull_request',
          rawInput: { owner: 'o', repo: 'r', head: 'feat/x', base: 'main' },
        }),
      ),
    ).toBe('• 🐙 create_pull_request o/r feat/x→main')
    expect(
      toolEntryLine(entry({ title: 'github_search_code', rawInput: { query: 'websearch in:file' } })),
    ).toBe('• 🐙 search_code websearch in:file')
    expect(
      toolEntryLine(entry({ title: 'github_list_branches', rawInput: { owner: 'o', repo: 'r' } })),
    ).toBe('• 🐙 list_branches o/r')
    expect(
      toolEntryLine(
        entry({ title: 'github_create_branch', rawInput: { owner: 'o', repo: 'r', branch: 'fix/x' } }),
      ),
    ).toBe('• 🐙 create_branch o/r@fix/x')
    expect(
      toolEntryLine(
        entry({ title: 'github_get_team_members', rawInput: { org: 'acme', team_slug: 'infra' } }),
      ),
    ).toBe('• 🐙 get_team_members acme/infra')
    expect(toolEntryLine(entry({ title: 'github_get_teams', rawInput: { user: 'zoe' } }))).toBe(
      '• 🐙 get_teams zoe',
    )
  })

  it('names the Coolify resource, or the control action when only that is present', () => {
    expect(
      toolEntryLine(entry({ title: 'coolify_deploy', rawInput: { tag_or_uuid: 'zooid' } })),
    ).toBe('• ☁️ deploy zooid')
    expect(
      toolEntryLine(
        entry({
          title: 'coolify_logs',
          rawInput: { resource: 'application', uuid: 'abc', container: 'web' },
        }),
      ),
    ).toBe('• ☁️ logs abc/web')
    expect(
      toolEntryLine(
        entry({
          title: 'coolify_env_vars',
          rawInput: { resource: 'application', action: 'list', uuid: 'abc', key: 'GITHUB_TOKEN' },
        }),
      ),
    ).toBe('• ☁️ env_vars abc:GITHUB_TOKEN')
    expect(
      toolEntryLine(
        entry({
          title: 'coolify_control',
          rawInput: { action: 'restart', resource: 'application', uuid: 'abc' },
        }),
      ),
    ).toBe('• ☁️ control abc')
    expect(
      toolEntryLine(
        entry({ title: 'coolify_control', rawInput: { action: 'restart', resource: 'application' } }),
      ),
    ).toBe('• ☁️ control restart application')
    expect(
      toolEntryLine(
        entry({
          title: 'coolify_tags',
          rawInput: { action: 'attach', uuid: 'abc', tag_names: ['prod', 'web'] },
        }),
      ),
    ).toBe('• ☁️ tags prod,web')
    expect(
      toolEntryLine(
        entry({ title: 'coolify_cloud_tokens', rawInput: { action: 'list', provider: 'hetzner' } }),
      ),
    ).toBe('• ☁️ cloud_tokens list hetzner')
    expect(
      toolEntryLine(
        entry({
          title: 'coolify_database_backups',
          rawInput: { action: 'list_executions', database_uuid: 'db1' },
        }),
      ),
    ).toBe('• ☁️ database_backups db1')
  })

  it('names the TrueNAS dataset, snapshot, pool or user', () => {
    expect(
      toolEntryLine(entry({ title: 'truenas_create_snapshot', rawInput: { dataset: 'tank/data' } })),
    ).toBe('• 💾 create_snapshot tank/data')
    expect(
      toolEntryLine(entry({ title: 'truenas_get_pool_status', rawInput: { pool_name: 'tank' } })),
    ).toBe('• 💾 get_pool_status tank')
    expect(toolEntryLine(entry({ title: 'truenas_list_users' }))).toBe('• 💾 list_users')
  })

  it('names the Pocket ID entity', () => {
    expect(
      toolEntryLine(entry({ title: 'pocketid_oidc_client_update', rawInput: { id: '01JABCD' } })),
    ).toBe('• 🔑 oidc_client_update 01JABCD')
    expect(
      toolEntryLine(entry({ title: 'pocketid_user_create', rawInput: { username: 'zoe' } })),
    ).toBe('• 🔑 user_create zoe')
    expect(
      toolEntryLine(
        entry({ title: 'pocketid_user_group_update_allowed_clients', rawInput: { id: 'g1' } }),
      ),
    ).toBe('• 🔑 user_group_update_allowed_clients g1')
    expect(
      toolEntryLine(
        entry({ title: 'pocketid_oidc_client_preview_claims', rawInput: { id: 'c1', userId: 'u1' } }),
      ),
    ).toBe('• 🔑 oidc_client_preview_claims c1')
    expect(toolEntryLine(entry({ title: 'pocketid_app_image_update_logo' }))).toBe(
      '• 🔑 app_image_update_logo',
    )
  })

  it('names the Home Assistant entity, area, list item or reported observation', () => {
    expect(toolEntryLine(entry({ title: 'ha_HassTurnOn', rawInput: { name: 'Küchenlicht' } }))).toBe(
      '• 🏠 HassTurnOn Küchenlicht',
    )
    expect(
      toolEntryLine(
        entry({ title: 'ha_HassLightSet', rawInput: { area: 'Wohnzimmer', brightness: 40 } }),
      ),
    ).toBe('• 🏠 HassLightSet Wohnzimmer')
    expect(
      toolEntryLine(
        entry({ title: 'ha_HassListAddItem', rawInput: { name: 'Einkaufsliste', item: 'Milch' } }),
      ),
    ).toBe('• 🏠 HassListAddItem Einkaufsliste')
    expect(
      toolEntryLine(
        entry({
          title: 'ha_log_health_entry',
          rawInput: { kategorie: 'medikament', beschreibung: 'Ibuprofen', dosis: '400 mg' },
        }),
      ),
    ).toBe('• 🏠 log_health_entry Ibuprofen')
    expect(
      toolEntryLine(entry({ title: 'ha_todo_get_items', rawInput: { todo_list: 'Einkaufsliste' } })),
    ).toBe('• 🏠 todo_get_items Einkaufsliste')
  })

  it('names the zooid room or thread', () => {
    expect(
      toolEntryLine(
        entry({
          title: 'zooid-context_zooid_send_message',
          rawInput: { room: '!r:mariocake.de', text: 'hi' },
        }),
      ),
    ).toBe('• 💬 send_message !r:mariocake.de')
    expect(
      toolEntryLine(
        entry({ title: 'zooid-context_zooid_get_thread_history', rawInput: { thread_id: '$e' } }),
      ),
    ).toBe('• 💬 get_thread_history $e')
  })

  // The ACP server name is unique per spawn (`zooid-context-<spawnId>`, a
  // UUID), so the title is `zooid-context-<uuid>_zooid_<tool>`, not the fixed
  // `zooid-context_zooid_<tool>` form above.
  it('strips the per-spawn zooid-context server name', () => {
    const title = 'zooid-context-11111111-1111-4111-8111-111111111111_zooid_send_message'
    expect(toolEntryLine(entry({ title, rawInput: { room: '!r:mariocake.de', text: 'hi' } }))).toBe(
      '• 💬 send_message !r:mariocake.de',
    )
    expect(toolIcon(title)).toBe('💬')
  })

  it('names the ssh path, signal+pid or session when no command is present', () => {
    expect(
      toolEntryLine(
        entry({
          title: 'ssh_sftp-list',
          rawInput: { remotePath: '/etc/nginx', profile: 'coolify' },
          machine: 'coolify',
        }),
      ),
    ).toBe('• >_ sftp-list /etc/nginx @coolify')
    expect(
      toolEntryLine(
        entry({
          title: 'ssh_signal-process',
          rawInput: { pid: 4242, signal: 'TERM' },
          machine: 'coolify',
        }),
      ),
    ).toBe('• >_ signal-process TERM 4242 @coolify')
    expect(
      toolEntryLine(entry({ title: 'ssh_list-sessions', machine: 'coolify' })),
    ).toBe('• >_ list-sessions @coolify')
  })

  it('shows a grep/glob pattern, a todo count, a task description and a skill name', () => {
    expect(toolEntryLine(entry({ title: 'grep', rawInput: { pattern: 'not_in_room' } }))).toBe(
      '• 🔍 not_in_room',
    )
    expect(toolEntryLine(entry({ title: 'glob', rawInput: { pattern: '**/*.ts' } }))).toBe(
      '• 🗂 **/*.ts',
    )
    expect(toolEntryLine(entry({ title: 'todowrite', rawInput: { todos: [{}, {}, {}] } }))).toBe(
      '• 📝 3 todos',
    )
    expect(
      toolEntryLine(entry({ title: 'task', rawInput: { description: 'audit the fleet' } })),
    ).toBe('• 🤖 task audit the fleet')
    expect(toolEntryLine(entry({ title: 'skill', rawInput: { name: 'research' } }))).toBe(
      '• 🤖 skill research',
    )
  })

  it('falls back to the family-stripped verb when a rule finds nothing to name', () => {
    expect(toolEntryLine(entry({ title: 'coolify_find_issues' }))).toBe('• ☁️ find_issues')
    expect(toolEntryLine(entry({ title: 'github_get_me' }))).toBe('• 🐙 get_me')
    expect(toolEntryLine(entry({ title: 'grep' }))).toBe('• 🔍 grep')
  })
})

describe('toolSubjectParamKeys', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'bash',
    ...over,
  })

  it('names the keys a plain subject consumed', () => {
    expect([...toolSubjectParamKeys(entry({ title: 'websearch', rawInput: { query: 'x' } }))]).toEqual([
      'query',
    ])
    expect([...toolSubjectParamKeys(entry({ title: 'webfetch', rawInput: { url: 'u' } }))]).toEqual([
      'url',
    ])
    expect([...toolSubjectParamKeys(entry({ title: 'read', rawInput: { filePath: '/a', limit: 5 } }))]).toEqual(
      ['filePath'],
    )
    expect(
      [...toolSubjectParamKeys(entry({ title: 'grep', rawInput: { pattern: 'p', path: '/a' } }))],
    ).toEqual(['pattern'])
    expect([...toolSubjectParamKeys(entry({ title: 'todowrite', rawInput: { todos: [1, 2] } }))]).toEqual([
      'todos',
    ])
    expect(
      [...toolSubjectParamKeys(entry({ title: 'task', rawInput: { description: 'd', prompt: 'p' } }))],
    ).toEqual(['description'])
    expect([...toolSubjectParamKeys(entry({ title: 'skill', rawInput: { name: 'n' } }))]).toEqual([
      'name',
    ])
  })

  it('names every key a composed family subject consumed', () => {
    expect(
      [
        ...toolSubjectParamKeys(
          entry({
            title: 'github_get_file_contents',
            rawInput: { owner: 'o', repo: 'r', path: 'p', ref: 'main' },
          }),
        ),
      ],
    ).toEqual(['owner', 'repo', 'path'])
    expect(
      [
        ...toolSubjectParamKeys(
          entry({ title: 'github_issue_read', rawInput: { owner: 'o', repo: 'r', issue_number: 7 } }),
        ),
      ],
    ).toEqual(['owner', 'repo', 'issue_number'])
    expect(
      [...toolSubjectParamKeys(entry({ title: 'coolify_env_vars', rawInput: { uuid: 'u', key: 'K', value: 'v' } }))],
    ).toEqual(['uuid', 'key'])
    expect(
      [...toolSubjectParamKeys(entry({ title: 'truenas_create_snapshot', rawInput: { dataset: 'tank/d', name: 'snap' } }))],
    ).toEqual(['dataset'])
    expect(
      [...toolSubjectParamKeys(entry({ title: 'pocketid_user_create', rawInput: { id: 'i', username: 'u' } }))],
    ).toEqual(['id'])
    expect(
      [...toolSubjectParamKeys(entry({ title: 'ha_HassTurnOn', rawInput: { name: 'Küche', domain: 'light' } }))],
    ).toEqual(['name'])
  })

  it('includes the machine key when the tagline carries a @machine suffix', () => {
    expect(
      [
        ...toolSubjectParamKeys(
          entry({ title: 'ssh_run-command', rawInput: { command: 'uptime', profile: 'coolify' } }),
        ),
      ],
    ).toEqual(['command', 'profile'])
    // A local shell call names no machine key, so only the command is dropped.
    expect(
      [...toolSubjectParamKeys(entry({ title: 'bash', rawInput: { command: 'ls', cwd: '/w' } }))],
    ).toEqual(['command'])
    // The machine key is dropped for a non-shell rule too (derived from
    // raw_input, independent of entry.machine — params are built before it).
    expect(
      [...toolSubjectParamKeys(entry({ title: 'truenas_list_datasets', rawInput: { host: 'nas' } }))],
    ).toEqual(['host'])
  })

  it('does not drop a base that the tagline never shows', () => {
    // With no owner/repo the tagline is just the head, so `base` must stay in
    // the params block.
    expect(
      [
        ...toolSubjectParamKeys(
          entry({ title: 'github_create_pull_request', rawInput: { head: 'feat-x', base: 'main' } }),
        ),
      ],
    ).toEqual(['head'])
  })

  it('does not drop a numeric field a string-only tagline ignored', () => {
    // A non-string command is not rendered on the tagline (string fields only),
    // so it must remain in the params block.
    expect([...toolSubjectParamKeys(entry({ title: 'bash', rawInput: { command: 42 } }))]).toEqual(
      [],
    )
  })

  it('names no keys when the tagline falls back to the tool name', () => {
    expect([...toolSubjectParamKeys(entry({ title: 'coolify_find_issues' }))]).toEqual([])
    expect([...toolSubjectParamKeys(entry({ title: 'bash', rawInput: { command: '   ' } }))]).toEqual([])
  })
})

describe('toolIcon', () => {
  it('maps common tools to their identifying marker', () => {
    expect(toolIcon('bash')).toBe('>_')
    expect(toolIcon('ssh_run-command')).toBe('>_')
    expect(toolIcon('Read file')).toBe('📖')
    expect(toolIcon('edit src/x.ts')).toBe('✏️')
    expect(toolIcon('Edit file')).toBe('✏️')
    expect(toolIcon('grep')).toBe('🔍')
    expect(toolIcon('glob')).toBe('🗂')
    expect(toolIcon('todowrite')).toBe('📝')
    expect(toolIcon('coolify_get_application')).toBe('☁️')
    expect(toolIcon('github_search_code')).toBe('🐙')
    expect(toolIcon('zooid-context_zooid_send_message')).toBe('💬')
    expect(toolIcon('truenas_create_snapshot')).toBe('💾')
    expect(toolIcon('pocketid_user_list')).toBe('🔑')
    expect(toolIcon('ha_GetDateTime')).toBe('🏠')
    expect(toolIcon('execute')).toBe('📜')
    expect(toolIcon('code_mode_execute')).toBe('📜')
  })

  it('falls back to the prefix rule for descriptive titles', () => {
    expect(toolIcon('Reading auth.ts')).toBe('📖')
    expect(toolIcon('Writing notes')).toBe('✏️')
  })

  it('falls back to the generic marker for anything else', () => {
    expect(toolIcon('Verify')).toBe('🛠')
    expect(toolIcon('')).toBe('🛠')
  })
})

describe('activityDetail', () => {
  it('returns undefined for tool activity — rendered from the entry list instead', () => {
    expect(
      activityDetail('dev.zooid.tool_call', { title: 'Run tests', status: 'pending' }),
    ).toBeUndefined()
    expect(
      activityDetail('dev.zooid.tool_call_update', {
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'ok, 12 passed' } }],
      }),
    ).toBeUndefined()
  })

  it('summarizes a plan by step count', () => {
    expect(activityDetail('dev.zooid.plan', { entries: [{ content: 'a' }, { content: 'b' }] })).toBe(
      'plan (2 steps)',
    )
    expect(activityDetail('dev.zooid.plan', { entries: [] })).toBe('plan')
  })

  it('summarizes the command roster by count', () => {
    expect(
      activityDetail('dev.zooid.available_commands_update', {
        available_commands: [{ name: 'help' }, { name: 'clear' }],
      }),
    ).toBe('commands (2)')
  })

  it('returns undefined for a non-foldable event', () => {
    expect(activityDetail('dev.zooid.error', { body: 'x' })).toBeUndefined()
  })
})

describe('turnMirrorNoticeContent', () => {
  it('is a single threaded m.notice line carrying the marker', () => {
    expect(turnMirrorNoticeContent('⏳ >_ bash', '$root')).toEqual({
      msgtype: 'm.notice',
      body: '⏳ >_ bash',
      'dev.zooid.mirror': true,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    })
  })

  it('adds the HTML format and formatted_body when a formatted body is given', () => {
    expect(turnMirrorNoticeContent('🔧 dev: ⏳ >_ bash\n✓ ✏️ edit', '$root', '🔧 dev: ⏳ >_ bash<br>✓ ✏️ edit')).toEqual(
      {
        msgtype: 'm.notice',
        body: '🔧 dev: ⏳ >_ bash\n✓ ✏️ edit',
        format: 'org.matrix.custom.html',
        formatted_body: '🔧 dev: ⏳ >_ bash<br>✓ ✏️ edit',
        'dev.zooid.mirror': true,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    )
  })
})

describe('turnMirrorEditContent', () => {
  it('is an m.replace of the original, with the thread relation in m.new_content', () => {
    expect(turnMirrorEditContent('$notice', '✓ >_ bash @local', '$root')).toEqual({
      msgtype: 'm.notice',
      body: '* ✓ >_ bash @local',
      'dev.zooid.mirror': true,
      'm.new_content': {
        msgtype: 'm.notice',
        body: '✓ >_ bash @local',
        'dev.zooid.mirror': true,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
    })
  })

  it('preserves the multi-line shape in the HTML edit of m.new_content', () => {
    expect(
      turnMirrorEditContent(
        '$notice',
        '🔧 dev: ⏳ >_ bash\n✓ ✏️ edit',
        '$root',
        '🔧 dev: ⏳ >_ bash<br>✓ ✏️ edit',
      ),
    ).toEqual({
      msgtype: 'm.notice',
      body: '* 🔧 dev: ⏳ >_ bash\n✓ ✏️ edit',
      format: 'org.matrix.custom.html',
      formatted_body: '* 🔧 dev: ⏳ >_ bash<br>✓ ✏️ edit',
      'dev.zooid.mirror': true,
      'm.new_content': {
        msgtype: 'm.notice',
        body: '🔧 dev: ⏳ >_ bash\n✓ ✏️ edit',
        format: 'org.matrix.custom.html',
        formatted_body: '🔧 dev: ⏳ >_ bash<br>✓ ✏️ edit',
        'dev.zooid.mirror': true,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
    })
  })
})

describe('tool diff rendering', () => {
  const entry = (over: Partial<TurnToolEntry>): TurnToolEntry => ({
    toolCallId: 'tc-1',
    title: 'edit src/x.ts',
    status: 'completed',
    path: '/w/src/x.ts',
    ...over,
  })
  const diff = ['--- a/src/x.ts', '+++ b/src/x.ts', '@@ -1 +1 @@', '-a', '+b'].join('\n')

  it('renders the change in the plain body as a unified diff, keeping the params the diff omits', () => {
    // upsertGroupEntry filters the diff's own keys out of `params` before the
    // entry is built, so what reaches the renderer is the remainder.
    const body = turnGroupBody('dev', [
      entry({ params: 'filePath=src/x.ts, replace_all=false', diff }),
    ])
    expect(body).toContain('@@ -1 +1 @@')
    expect(body).toContain('-a\n+b')
    expect(body).toContain('filePath=src/x.ts, replace_all=false')
    expect(body).not.toContain('oldString=')
  })

  it('renders the change in the HTML body as a language-diff code block', () => {
    const html = turnGroupHtml('dev', [entry({ diff })])
    expect(html).toContain('<pre><code class="language-diff">')
    expect(html).toContain('@@ -1 +1 @@')
    // Escaped, and the block stays a diff — no params block in its place.
    expect(html).not.toContain('oldString=')
    expect(html).not.toContain('<pre><code>filePath=')
  })

  it('escapes HTML in the diff block', () => {
    const html = turnGroupHtml('dev', [
      entry({ diff: ['--- a/f', '+++ b/f', '@@ -1 +1 @@', '-<script>alert(1)</script>', '+a & b'].join('\n') }),
    ])
    expect(html).toContain('-&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('+a &amp; b')
    expect(html).not.toContain('<script>')
  })

  it('keeps the tagline summary and the marker line unchanged', () => {
    const body = turnGroupBody('dev', [entry({ diff })])
    expect(body.split('\n')[0]).toBe('🔧 dev: 1 tool — ✏️ /w/src/x.ts')
    expect(body.split('\n')[1]).toBe('✓ ✏️ /w/src/x.ts')
    expect(turnGroupHtml('dev', [entry({ diff })])).toContain(
      '<summary>🔧 dev: 1 tool — ✏️ /w/src/x.ts</summary>',
    )
  })

  it('still shows output after a diff, separated by the rule', () => {
    const html = turnGroupHtml('dev', [entry({ diff, output: 'applied' })])
    expect(html).toContain('class="language-diff"')
    expect(html).toContain('<pre><code>applied</code></pre>')
    expect(turnGroupBody('dev', [entry({ diff, output: 'applied' })])).toContain(
      '────────────────',
    )
  })

  it('falls back to params when the entry has no diff', () => {
    const html = turnGroupHtml('dev', [entry({ title: 'bash', params: 'command=ls' })])
    expect(html).toContain('<pre><code>command=ls</code></pre>')
    expect(html).not.toContain('language-diff')
  })
})
