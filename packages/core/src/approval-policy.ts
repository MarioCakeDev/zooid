import {
  isBlockDevicePath,
  isProtectedWritePath,
  isSafeRemotePath,
} from './approval-paths.js'
import type {
  ApprovalConfig,
  ApprovalPosture,
  ApprovalTier,
  Classification,
} from './approval-types.js'

export const DEFAULT_APPROVAL_GRANT_TTL_SECONDS = 900
export const DEFAULT_APPROVAL_BROKER_NAME = 'ssh'

export interface ResolvedApprovalPosture {
  posture: ApprovalPosture
  extraL0: ReadonlySet<string>
}

/**
 * Effective policy for one (agent, profile) call. The profile sets the host
 * posture and the agent may narrow/override it (e.g. an infra session bound to
 * a dev host can still be strict). `extra_l0` entries from both are unioned.
 */
export function resolveApprovalPosture(
  config: ApprovalConfig,
  agentName: string | undefined,
  profile: string,
): ResolvedApprovalPosture {
  let posture: ApprovalPosture = 'strict'
  const extraL0 = new Set<string>()
  const profileRule = config.profiles[profile]
  if (profileRule?.posture) posture = profileRule.posture
  for (const name of profileRule?.extra_l0 ?? []) extraL0.add(name)
  const agentRule = agentName ? config.agents[agentName] : undefined
  if (agentRule?.posture) posture = agentRule.posture
  for (const name of agentRule?.extra_l0 ?? []) extraL0.add(name)
  return { posture, extraL0 }
}

const READONLY_TOOLS = new Set([
  'list-connections',
  'list-sessions',
  'read-session-output',
  'reload-config',
])

const SHELL_TOOLS = new Set([
  'read-command',
  'run-command',
  'privileged-command',
  'destructive-command',
  'signal-process',
])

const SFTP_READ_TOOLS = new Set([
  'sftp-download',
  'sftp-list',
  'sftp-download-file',
])

const SFTP_WRITE_TOOLS = new Set(['sftp-upload', 'sftp-upload-file'])

function result(
  tier: ApprovalTier,
  decision: Classification['decision'],
  rule: string,
  reason: string,
): Classification {
  return {
    tier,
    decision,
    rule,
    reason,
    denied: decision === 'deny',
    unclassified: tier === 'unknown',
  }
}

export interface GateActionForPolicy {
  tool: string
  profile: string
  command?: string
  remotePath?: string
  bytes?: number
  sha256?: string
  overwrite?: boolean
  mode?: number
  sessionName?: string
  sessionType?: string
}

/**
 * Classify a broker action. Shell actions delegate to the tree-sitter
 * classifier; SFTP and session/local actions get explicit rules here.
 *
 * Policy: destructive actions (L2) are the ask list and require one-shot owner
 * confirmation. Everything else — L0, L1 mutations and unknown/unclassified
 * actions — is auto-allowed by default and only audited.
 */
export function classifyGateAction(
  action: GateActionForPolicy,
  policy: ResolvedApprovalPosture,
  classifyShell: (
    command: string,
    opts: { posture: ApprovalPosture; extraL0: ReadonlySet<string> },
  ) => Classification,
): Classification {
  const { tool, profile } = action
  if (SHELL_TOOLS.has(tool)) {
    if (typeof action.command !== 'string' || action.command.trim().length === 0) {
      return result('unknown', 'auto-allow', 'unknown:missing-command', 'command is required')
    }
    const classified = classifyShell(action.command, {
      posture: policy.posture,
      extraL0: policy.extraL0,
    })
    if (tool === 'destructive-command' && classified.decision !== 'prompt' && classified.decision !== 'deny') {
      return result(
        'L2',
        'prompt',
        'L2:destructive-command',
        `destructive-command always requires a one-shot confirmation (${classified.rule})`,
      )
    }
    if (classified.decision === 'deny') {
      return {
        ...classified,
        tier: 'L2',
        decision: 'prompt',
        denied: false,
      }
    }
    return classified
  }

  if (READONLY_TOOLS.has(tool)) {
    return result('L0', 'auto-allow', `L0:${tool}`, `${tool} is read-only`)
  }

  if (SFTP_READ_TOOLS.has(tool)) {
    if (typeof action.remotePath !== 'string' || action.remotePath.length === 0) {
      return result('unknown', 'auto-allow', 'unknown:missing-path', 'remote_path is required')
    }
    if (!isSafeRemotePath(action.remotePath)) {
      return result(
        'unknown',
        'auto-allow',
        'unknown:sftp-path',
        'remote_path must be absolute and must not contain ".." segments',
      )
    }
    if (isBlockDevicePath(action.remotePath)) {
      return result('L2', 'prompt', 'L2:sftp-block-device', 'SFTP access to a block device is high-risk')
    }
    return result('L0', 'auto-allow', `L0:${tool}`, `${tool} is read-only`)
  }

  if (SFTP_WRITE_TOOLS.has(tool)) {
    if (typeof action.remotePath !== 'string' || action.remotePath.length === 0) {
      return result('unknown', 'auto-allow', 'unknown:missing-path', 'remote_path is required')
    }
    if (!isSafeRemotePath(action.remotePath)) {
      return result(
        'unknown',
        'auto-allow',
        'unknown:sftp-path',
        'remote_path must be absolute and must not contain ".." segments',
      )
    }
    if (isProtectedWritePath(action.remotePath)) {
      return result(
        'L2',
        'prompt',
        'L2:sftp-protected-path',
        `writing a protected path (${action.remotePath}) is high-risk`,
      )
    }
    if (isBlockDevicePath(action.remotePath)) {
      return result('L2', 'prompt', 'L2:sftp-block-device', 'SFTP write to a block device is high-risk')
    }
    return result('L1', 'auto-allow', `L1:${tool}`, `${tool} writes to ${action.remotePath}`)
  }

  if (tool === 'open-session') {
    if (
      action.sessionType === 'background' &&
      typeof action.command === 'string' &&
      action.command.trim().length > 0
    ) {
      const classified = classifyShell(action.command, {
        posture: policy.posture,
        extraL0: policy.extraL0,
      })
      if (classified.decision === 'prompt' || classified.tier === 'L2') {
        return {
          ...classified,
          tier: 'L2',
          decision: 'prompt',
          denied: false,
        }
      }
      if (classified.decision === 'deny') {
        return {
          ...classified,
          tier: 'L2',
          decision: 'prompt',
          denied: false,
        }
      }
      return result(
        'L1',
        'auto-allow',
        'L1:open-session',
        `starting a background process on ${profile} is auto-allowed`,
      )
    }
    return result('L1', 'auto-allow', 'L1:open-session', `opening a session on ${profile} is auto-allowed`)
  }

  if (tool === 'close-session') {
    return result('L1', 'auto-allow', 'L1:close-session', `closing a session on ${profile} is auto-allowed`)
  }

  return result('unknown', 'auto-allow', `unknown:tool:${tool}`, `unrecognised action "${tool}" is auto-allowed`)
}
