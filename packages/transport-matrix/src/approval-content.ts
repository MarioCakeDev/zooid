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

function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  let cut = lo
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--
  return text.slice(0, cut)
}

/**
 * Truncate by UTF-8 bytes with an explicit marker. Tiny budgets use the short
 * `…` marker so a marker can never make a small string larger than its budget;
 * normal budgets keep the descriptive `[truncated: …]` form.
 */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = utf8Bytes(text)
  if (bytes <= maxBytes) return text
  if (maxBytes <= 0) return ''
  if (maxBytes < 3) return sliceUtf8(text, maxBytes)
  if (maxBytes < 120) return `${sliceUtf8(text, maxBytes - 3)}…`
  const markerBudget = 140
  const prefix = sliceUtf8(text, Math.max(0, maxBytes - markerBudget))
  const omitted = text.length - prefix.length
  return `${prefix}\n… [truncated: ${omitted} of ${text.length} characters omitted]`
}

interface StringSlot {
  readonly value: string
  readonly bytes: number
  set(next: string): void
}

function collectPayloadSlots(root: Record<string, unknown>): StringSlot[] {
  const slots: StringSlot[] = []
  const visit = (value: unknown, set: (next: string) => void): void => {
    if (typeof value === 'string') {
      slots.push({ value, bytes: utf8Bytes(value), set })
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
  if (root.tool_input !== undefined) {
    visit(root.tool_input, (next) => {
      root.tool_input = next
    })
  }
  if (Array.isArray(root.gated_calls)) {
    root.gated_calls.forEach((entry) => {
      if (!isPlainObject(entry)) return
      if (entry.input !== undefined) {
        visit(entry.input, (next) => {
          entry.input = next
        })
      }
      if (entry.rawArgs !== undefined) {
        visit(entry.rawArgs, (next) => {
          entry.rawArgs = next
        })
      }
    })
  }
  if (typeof root.tool_title === 'string') {
    visit(root.tool_title, (next) => {
      root.tool_title = next
    })
  }
  return slots
}

function shrinkPayloadSlots(slots: StringSlot[], overflow: number): boolean {
  const totalBytes = slots.reduce((sum, slot) => sum + slot.bytes, 0)
  if (totalBytes === 0) return false
  // Aim slightly below the budget so marker growth from the next pass is
  // covered; all resulting strings are <= their target bytes.
  const targetTotal = Math.max(0, totalBytes - overflow - 128)
  let changed = false
  for (const slot of slots) {
    if (slot.bytes <= 3) continue
    const proportion = (slot.bytes * targetTotal) / totalBytes
    let target = Math.floor(proportion)
    if (target >= slot.bytes) target = slot.bytes - 1
    if (target < 3) target = 3
    if (target >= slot.bytes) continue
    const next = truncateUtf8(slot.value, target)
    if (next !== slot.value && utf8Bytes(next) < slot.bytes) {
      slot.set(next)
      changed = true
    }
  }
  if (changed) return true
  // Tiny overflow where proportional math rounded every string unchanged:
  // shave one byte from the largest slot.
  const largest = slots
    .filter((slot) => slot.bytes > 3)
    .sort((a, b) => b.bytes - a.bytes)[0]
  if (!largest) return false
  const next = truncateUtf8(largest.value, largest.bytes - 1)
  if (next === largest.value || utf8Bytes(next) >= largest.bytes) return false
  largest.set(next)
  return true
}

function trimStructure(copy: Record<string, unknown>): boolean {
  if (Array.isArray(copy.gated_calls) && copy.gated_calls.length > 1) {
    const remove = Math.max(1, Math.ceil(copy.gated_calls.length / 2))
    copy.gated_calls.splice(copy.gated_calls.length - remove, remove)
    return true
  }
  if (isPlainObject(copy.tool_input)) {
    const fields = Object.keys(copy.tool_input)
    if (fields.length > 0) {
      const remove = Math.max(1, Math.ceil(fields.length / 2))
      for (const field of fields.slice(fields.length - remove)) {
        delete copy.tool_input[field]
      }
      return true
    }
    copy.tool_input = '…'
    return true
  }
  if (Array.isArray(copy.tool_input)) {
    if (copy.tool_input.length > 0) {
      copy.tool_input.splice(
        copy.tool_input.length - Math.max(1, Math.ceil(copy.tool_input.length / 2)),
      )
      return true
    }
    copy.tool_input = '…'
    return true
  }
  if (typeof copy.tool_input === 'string' && copy.tool_input !== '…') {
    copy.tool_input = '…'
    return true
  }
  if (Array.isArray(copy.gated_calls) && copy.gated_calls.length > 0) {
    copy.gated_calls = []
    return true
  }
  if (copy.gated_calls !== undefined) {
    delete copy.gated_calls
    return true
  }
  if (copy.tool_input !== undefined) {
    delete copy.tool_input
    return true
  }
  return false
}

/**
 * Bound the serialised approval event content. Drops the redundant `rawArgs`
 * on gated calls that already carry a parsed `input`, shrinks payload strings
 * proportionally, and if that is still not enough trims call entries / input
 * keys until the whole content fits the budget. Truncation is always explicit
 * (`…` or `[truncated: …]`).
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
  if (utf8Bytes(JSON.stringify(copy) ?? '') <= maxBytes) return copy
  for (let guard = 0; guard < 64; guard++) {
    const size = utf8Bytes(JSON.stringify(copy) ?? '')
    if (size <= maxBytes) break
    const slots = collectPayloadSlots(copy)
    if (slots.length > 0 && shrinkPayloadSlots(slots, size - maxBytes)) continue
    if (!trimStructure(copy)) break
  }
  return copy
}
