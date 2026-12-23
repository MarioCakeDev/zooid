/** Canonical reactions for daemon-side approval prompts. */
export const ALLOW_ONCE_REACTION = '👍'
export const GRANT_REACTION = '🔁'
export const DENY_REACTION = '👎'
export const DESTRUCTIVE_CONFIRM_REACTION = '🔥'
export const REVOKE_REACTION = '🛑'

export type GateReaction = 'allow-once' | 'grant' | 'deny' | 'confirm-destructive' | 'revoke'

export function gateReactionForKey(key: unknown): GateReaction | undefined {
  if (typeof key !== 'string') return undefined
  const normalised = key.replace(/[\uFE0E\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]/gu, '')
  switch (normalised) {
    case ALLOW_ONCE_REACTION:
      return 'allow-once'
    case GRANT_REACTION:
      return 'grant'
    case DENY_REACTION:
      return 'deny'
    case DESTRUCTIVE_CONFIRM_REACTION:
      return 'confirm-destructive'
    case REVOKE_REACTION:
      return 'revoke'
    default:
      return undefined
  }
}
