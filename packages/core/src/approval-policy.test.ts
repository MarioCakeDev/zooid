import { describe, expect, it, vi } from 'vitest'
import {
  classifyGateAction,
  resolveApprovalPosture,
} from './approval-policy.js'
import type {
  ApprovalPosture,
  Classification,
} from './approval-types.js'
import { createShellClassifier, type ShellClassifier } from './shell-classifier.js'

function stub(tier: Classification['tier'], rule = `stub:${tier}`): Classification {
  return {
    tier,
    rule,
    decision: tier === 'L2' ? 'prompt' : 'auto-allow',
    reason: `stubbed ${tier}`,
    denied: false,
    unclassified: tier === 'unknown',
  }
}

describe('resolveApprovalPosture', () => {
  const config = {
    owners: ['@owner:example.org'],
    broker_name: 'ssh',
    broker_agents: ['dev'],
    grant_ttl_seconds: 900,
    profiles: {
      oracle: { posture: 'strict' as const },
      maripop: { posture: 'permissive' as const, extra_l0: ['git', 'extra-a'] },
    },
    agents: {
      infra: { posture: 'strict' as const, extra_l0: ['extra-b'] },
      dev: { posture: 'permissive' as const },
    },
  }

  it('defaults an unknown profile/agent to strict', () => {
    const p = resolveApprovalPosture(config, 'unknown-agent', 'unknown-host')
    expect(p.posture).toBe('strict')
    expect([...p.extraL0]).toEqual([])
  })

  it('uses the profile posture and extra_l0', () => {
    const p = resolveApprovalPosture(config, 'some-agent', 'maripop')
    expect(p.posture).toBe('permissive')
    expect([...p.extraL0].sort()).toEqual(['extra-a', 'git'])
  })

  it('lets an agent override the profile posture and unions extra_l0', () => {
    const p = resolveApprovalPosture(config, 'infra', 'maripop')
    expect(p.posture).toBe('strict')
    expect([...p.extraL0].sort()).toEqual(['extra-a', 'extra-b', 'git'])
  })

  it('lets a permissive agent widen a strict profile only explicitly', () => {
    expect(resolveApprovalPosture(config, 'dev', 'oracle').posture).toBe('permissive')
  })
})

describe('classifyGateAction', () => {
  const strict = { posture: 'strict' as ApprovalPosture, extraL0: new Set<string>() }
  const calls: Array<{ command: string; posture: ApprovalPosture }> = []
  const fakeClassifier = (tier: Classification['tier'], rule?: string) => (command: string, opts: { posture: ApprovalPosture }) => {
    calls.push({ command, posture: opts.posture })
    return stub(tier, rule)
  }

  it('delegates shell tools to the classifier', () => {
    for (const tool of ['run-command', 'privileged-command', 'signal-process']) {
      const r = classifyGateAction(
        { tool, profile: 'oracle', command: 'ls -la' },
        strict,
        fakeClassifier('L0'),
      )
      expect(r.tier, tool).toBe('L0')
    }
    expect(calls.every((c) => c.command === 'ls -la')).toBe(true)
  })

  it('read-command default-allows non-L0 commands and asks for destructive ones', () => {
    expect(
      classifyGateAction(
        { tool: 'read-command', profile: 'oracle', command: 'systemctl restart x' },
        strict,
        fakeClassifier('L1'),
      ),
    ).toMatchObject({ decision: 'auto-allow', tier: 'L1' })
    expect(
      classifyGateAction(
        { tool: 'read-command', profile: 'oracle', command: 'mystery' },
        strict,
        fakeClassifier('unknown'),
      ),
    ).toMatchObject({ decision: 'auto-allow', tier: 'unknown' })
    expect(
      classifyGateAction(
        { tool: 'read-command', profile: 'oracle', command: 'rm -rf /tmp/x' },
        strict,
        fakeClassifier('L2'),
      ),
    ).toMatchObject({ decision: 'prompt', tier: 'L2' })
  })

  it('read-command allows an L0 command', () => {
    const r = classifyGateAction(
      { tool: 'read-command', profile: 'oracle', command: 'ls' },
      strict,
      fakeClassifier('L0'),
    )
    expect(r.decision).toBe('auto-allow')
    expect(r.tier).toBe('L0')
  })

  it('destructive-command always asks as L2 (one-shot)', () => {
    const forced = classifyGateAction(
      { tool: 'destructive-command', profile: 'oracle', command: 'id' },
      strict,
      fakeClassifier('L0'),
    )
    expect(forced).toMatchObject({
      tier: 'L2',
      decision: 'prompt',
      rule: 'L2:destructive-command',
      denied: false,
    })
    const legacyDeny = classifyGateAction(
      { tool: 'destructive-command', profile: 'oracle', command: 'rm -rf /' },
      strict,
      () => ({
        tier: 'L2',
        decision: 'deny',
        rule: 'deny:rm-root',
        reason: 'no',
        denied: true,
        unclassified: false,
      }),
    )
    expect(legacyDeny).toMatchObject({
      decision: 'prompt',
      denied: false,
      rule: 'deny:rm-root',
      tier: 'L2',
    })
  })

  it('classifies read-only local/session tools as L0', () => {
    for (const tool of ['list-connections', 'list-sessions', 'read-session-output', 'reload-config']) {
      expect(
        classifyGateAction({ tool, profile: 'coolify' }, strict, fakeClassifier('L0')).tier,
        tool,
      ).toBe('L0')
    }
  })

  it('auto-allows SFTP writes/reads by default and asks for protected/block-device paths as L2', () => {
    expect(
      classifyGateAction(
        { tool: 'sftp-upload', profile: 'coolify', remotePath: '/tmp/app.conf' },
        strict,
        fakeClassifier('L0'),
      ),
    ).toMatchObject({ tier: 'L1', decision: 'auto-allow', rule: 'L1:sftp-upload' })
    expect(
      classifyGateAction(
        { tool: 'sftp-upload', profile: 'coolify', remotePath: '/etc/hosts' },
        strict,
        fakeClassifier('L0'),
      ),
    ).toMatchObject({ tier: 'L2', decision: 'prompt', rule: 'L2:sftp-protected-path' })
    expect(
      classifyGateAction(
        { tool: 'sftp-upload', profile: 'coolify', remotePath: '/root/.ssh/authorized_keys' },
        strict,
        fakeClassifier('L0'),
      ).rule,
    ).toBe('L2:sftp-protected-path')
    for (const tool of ['sftp-download', 'sftp-list', 'sftp-upload', 'sftp-upload-file']) {
      const r =
        tool === 'sftp-upload' || tool === 'sftp-upload-file'
          ? classifyGateAction(
              { tool, profile: 'coolify', remotePath: '/tmp/x' },
              strict,
              fakeClassifier('L0'),
            )
          : classifyGateAction(
              { tool, profile: 'coolify', remotePath: '/tmp/x' },
              strict,
              fakeClassifier('L0'),
            )
      expect(r.decision, tool).toBe('auto-allow')
    }
  })

  it('auto-allows unknown unsafe SFTP paths (broker rejects them) with audit', () => {
    for (const tool of ['sftp-upload', 'sftp-download', 'sftp-list']) {
      for (const remotePath of ['../../etc/passwd', 'etc/passwd', '/tmp/../etc/passwd']) {
        const r = classifyGateAction(
          { tool, profile: 'coolify', remotePath },
          strict,
          fakeClassifier('L0'),
        )
        expect(r, `${tool} ${remotePath}`).toMatchObject({
          tier: 'unknown',
          decision: 'auto-allow',
          unclassified: true,
          rule: 'unknown:sftp-path',
        })
      }
    }
  })

  it('auto-allows sessions by default and asks when a background command is destructive', () => {
    expect(
      classifyGateAction(
        { tool: 'open-session', profile: 'coolify', sessionType: 'background', command: 'ls -la' },
        strict,
        fakeClassifier('L0'),
      ),
    ).toMatchObject({ tier: 'L1', decision: 'auto-allow', rule: 'L1:open-session' })
    expect(
      classifyGateAction(
        { tool: 'open-session', profile: 'coolify', sessionType: 'background', command: 'rm -rf /tmp/x' },
        strict,
        fakeClassifier('L2', 'L2:rm'),
      ),
    ).toMatchObject({ tier: 'L2', decision: 'prompt', rule: 'L2:rm' })
    expect(
      classifyGateAction(
        { tool: 'close-session', profile: 'coolify' },
        strict,
        fakeClassifier('L0'),
      ),
    ).toMatchObject({ tier: 'L1', decision: 'auto-allow' })
  })

  it('auto-allows unknown tools with unclassified audit', () => {
    const r = classifyGateAction({ tool: 'mystery', profile: 'coolify' }, strict, fakeClassifier('L0'))
    expect(r).toMatchObject({
      tier: 'unknown',
      decision: 'auto-allow',
      unclassified: true,
      rule: 'unknown:tool:mystery',
    })
  })
})

describe('real classifier + policy integration', () => {
  let classifier: ShellClassifier
  it('resolves per-profile posture through the real tree-sitter classifier', async () => {
    classifier = classifier ?? (await createShellClassifier())
    const permissive = { posture: 'permissive' as ApprovalPosture, extraL0: new Set<string>() }
    const strict = { posture: 'strict' as ApprovalPosture, extraL0: new Set<string>() }
    expect(
      classifyGateAction(
        { tool: 'run-command', profile: 'maripop', command: 'git rev-parse HEAD' },
        permissive,
        (c, o) => classifier.classify(c, o),
      ).tier,
    ).toBe('L0')
    expect(
      classifyGateAction(
        { tool: 'run-command', profile: 'oracle', command: 'git rev-parse HEAD' },
        strict,
        (c, o) => classifier.classify(c, o),
      ).tier,
    ).toBe('unknown')
    expect(
      classifyGateAction(
        { tool: 'run-command', profile: 'oracle', command: 'rm -rf /' },
        strict,
        (c, o) => classifier.classify(c, o),
      ),
    ).toMatchObject({ tier: 'L2', decision: 'prompt' })
    void vi
  })
})
