/**
 * Keep a `dev.zooid.approval_request` custom event content under Matrix's
 * per-event size limit (64 KiB by default). The approval prompt is posted in a
 * separate `m.text` event, but the custom event carries the same payload and
 * must be sent successfully before the prompt and its 👍/👎 seeds are posted.
 */

/** Conservative content budget leaving room for Matrix's event wrapper fields. */
export const APPROVAL_EVENT_CONTENT_MAX_BYTES = 48_000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [field, item] of Object.entries(value)) out[field] = cloneValue(item)
    return out
  }
  return value
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Truncate by UTF-8 bytes with an explicit marker (never silently). */
function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text
  const markerBudget = 140
  const budget = Math.max(0, maxBytes - markerBudget)
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (utf8Bytes(text.slice(0, mid)) <= budget) lo = mid
    else hi = mid - 1
  }
  let cut = lo
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--
  const omitted = text.length - cut
  return `${text.slice(0, cut)}\n… [truncated: ${omitted} of ${text.length} characters omitted]`
}

interface StringSlot {
  value: string
  bytes: number
  set(next: string): void
}

function findLongestString(root: unknown): StringSlot | undefined {
  let best: StringSlot | undefined
  const visit = (value: unknown, set: (next: string) => void): void => {
    if (typeof value === 'string') {
      const bytes = utf8Bytes(value)
      if (!best || bytes > best.bytes) best = { value, bytes, set }
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        visit(item, (next) => {
          value[index] = next
        })
      })
      return
    }
    if (isPlainObject(value)) {
      for (const [field, item] of Object.entries(value)) {
        visit(item, (next) => {
          value[field] = next
        })
      }
    }
  }
  visit(root, () => {})
  return best
}

/**
 * Bound the serialised approval event content. Drops the redundant `rawArgs`
 * on gated calls that already carry a parsed `input`, then truncates the
 * largest strings (with the `[truncated: …]` marker) until the whole content
 * fits the budget.
 */
export function boundApprovalContent(
  content: Record<string, unknown>,
  maxBytes: number = APPROVAL_EVENT_CONTENT_MAX_BYTES,
): Record<string, unknown> {
  const copy = cloneValue(content) as Record<string, unknown>
  if (Array.isArray(copy.gated_calls)) {
    copy.gated_calls = copy.gated_calls.map((entry) => {
      if (!isPlainObject(entry)) return entry
      const call = { ...entry }
      if (call.input !== undefined) delete call.rawArgs
      return call
    })
  }
  // Raw JSON size gives a safe upper bound for the Matrix event content; the
  // wrapper adds only a few hundred bytes, well inside the 16 KiB headroom.
  for (let guard = 0; guard < 128; guard++) {
    const serialised = JSON.stringify(copy)
    const size = utf8Bytes(serialised ?? '')
    if (size <= maxBytes) break
    const slot = findLongestString(copy)
    if (!slot || slot.bytes <= 64) break
    const overflow = size - maxBytes
    const shrink = Math.max(overflow + 256, Math.ceil(slot.bytes * 0.25), 64)
    let target = slot.bytes - shrink
    if (target < 160) target = Math.min(160, Math.max(32, Math.floor(slot.bytes / 2)))
    if (target >= slot.bytes) break
    const next = truncateUtf8(slot.value, target)
    if (next === slot.value || utf8Bytes(next) >= slot.bytes) break
    slot.set(next)
  }
  return copy
}
