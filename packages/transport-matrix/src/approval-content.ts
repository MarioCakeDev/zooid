/**
 * Keep a `dev.zooid.approval_request` custom event content under Matrix's
 * per-event size limit (64 KiB by default). The approval prompt is posted in a
 * separate `m.text` event, but the custom event carries the same payload and
 * must be sent successfully before the prompt and its 👍/👎 seeds are posted.
 */

/** Conservative content budget leaving room for Matrix's event wrapper fields. */
export const APPROVAL_EVENT_CONTENT_MAX_BYTES = 48_000

const TRUNCATED_FIELD = '__truncated__'
const PROTECTED_FIELDS = new Set(['approval_id', 'session_id', 'tool_call_id', 'm.relates_to'])
/** Gated-call metadata is needed to name the call in the prompt; inputs/rawArgs carry the bulk. */
const GATED_METADATA_FIELDS = new Set(['server', 'tool', 'name'])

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
  for (const [field, item] of Object.entries(root)) {
    if (PROTECTED_FIELDS.has(field) || field === 'gated_calls_total' || field === 'gated_calls_omitted') {
      continue
    }
    if (field === 'gated_calls' && Array.isArray(item)) {
      for (const entry of item) {
        if (!isPlainObject(entry)) continue
        for (const [entryField, entryValue] of Object.entries(entry)) {
          if (GATED_METADATA_FIELDS.has(entryField)) continue
          visit(entryValue, (next) => {
            entry[entryField] = next
          })
        }
      }
      continue
    }
    if (field === 'options' && Array.isArray(item)) {
      for (const option of item) {
        if (!isPlainObject(option)) continue
        if (option.name !== undefined) {
          visit(option.name, (next) => {
            option.name = next
          })
        }
      }
      continue
    }
    visit(item, (next) => {
      root[field] = next
    })
  }
  return slots
}

function shrinkPayloadSlots(slots: StringSlot[], overflow: number): boolean {
  const totalBytes = slots.reduce((sum, slot) => sum + slot.bytes, 0)
  if (totalBytes === 0) return false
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
  const largest = slots
    .filter((slot) => slot.bytes > 3)
    .sort((a, b) => b.bytes - a.bytes)[0]
  if (!largest) return false
  const next = truncateUtf8(largest.value, largest.bytes - 1)
  if (next === largest.value || utf8Bytes(next) >= largest.bytes) return false
  largest.set(next)
  return true
}

function noteGatedTrim(copy: Record<string, unknown>): void {
  const calls = Array.isArray(copy.gated_calls) ? copy.gated_calls : []
  const total =
    typeof copy.gated_calls_total === 'number' ? copy.gated_calls_total : calls.length
  if (!Number.isFinite(total) || total < calls.length) return
  if (total > calls.length) {
    copy.gated_calls_total = Math.floor(total)
    copy.gated_calls_omitted = Math.floor(total - calls.length)
  }
}

function trimStructure(copy: Record<string, unknown>): boolean {
  if (Array.isArray(copy.gated_calls) && copy.gated_calls.length > 1) {
    if (typeof copy.gated_calls_total !== 'number') {
      copy.gated_calls_total = copy.gated_calls.length
    }
    const remove = Math.max(1, Math.ceil(copy.gated_calls.length / 2))
    copy.gated_calls.splice(copy.gated_calls.length - remove, remove)
    noteGatedTrim(copy)
    return true
  }
  if (Array.isArray(copy.gated_calls) && copy.gated_calls.length > 0) {
    if (typeof copy.gated_calls_total !== 'number') {
      copy.gated_calls_total = copy.gated_calls.length
    }
    copy.gated_calls = []
    noteGatedTrim(copy)
    return true
  }
  if (isPlainObject(copy.tool_input)) {
    const input = copy.tool_input
    const fields = Object.keys(input).filter((field) => field !== TRUNCATED_FIELD)
    if (fields.length > 0) {
      const remove = Math.max(1, Math.ceil(fields.length / 2))
      for (const field of fields.slice(fields.length - remove)) delete input[field]
      input[TRUNCATED_FIELD] = '…'
      return true
    }
    copy.tool_input = '…'
    return true
  }
  if (Array.isArray(copy.tool_input)) {
    const input = copy.tool_input
    const hasMarker = input[input.length - 1] === '…'
    const bodyLength = hasMarker ? input.length - 1 : input.length
    if (bodyLength > 0) {
      const remove = Math.max(1, Math.ceil(bodyLength / 2))
      input.splice(Math.max(0, bodyLength - remove), remove)
      if (input[input.length - 1] !== '…') input.push('…')
      return true
    }
    copy.tool_input = '…'
    return true
  }
  if (typeof copy.tool_input === 'string' && copy.tool_input !== '…') {
    copy.tool_input = '…'
    return true
  }
  if (Array.isArray(copy.options) && copy.options.length > 1) {
    const remove = Math.max(1, Math.ceil(copy.options.length / 2))
    copy.options.splice(copy.options.length - remove, remove)
    return true
  }
  if (copy.gated_calls !== undefined) {
    delete copy.gated_calls
    noteGatedTrim(copy)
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
 * (including options and gated-call inputs) proportionally, and if that is
 * still not enough trims call entries / input keys with explicit markers
 * (`gated_calls_total` / `gated_calls_omitted`, `__truncated__`, `…`) until the
 * whole content fits the budget.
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
