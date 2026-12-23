/**
 * Code Mode (OpenCode's `execute` wrapper) approval analysis.
 *
 * ACP only reports the outer `execute` tool call with `{ code: "<script>" }`.
 * The script itself calls concrete tools (`tools.ssh["privileged-command"]({…})`,
 * `tools.github.search_code({…})`, …). The daemon intercepts at that concrete
 * call: a script that invokes no gated nested tool is allowed silently, while a
 * script that invokes a gated tool is surfaced with the actual call(s) and the
 * full script so the owner sees what they are approving.
 *
 * The scanner is deliberately dependency-free and non-evaluating: it tokenises
 * the script (skipping strings, templates and comments), follows simple `tools`
 * access chains plus `const ssh = tools.ssh` aliases, and parses literal object
 * / array arguments when possible. Anything dynamic is marked `unresolved`, so
 * an unparseable script is never auto-allowed.
 */
import type { ApprovalToolCall } from './types.js'

/**
 * Nested calls the deployment gates on. The owner's OpenCode permission rules
 * ask on `ssh_privileged-command` and `ssh_destructive-command`; matching is
 * normalised so `ssh.privileged-command`, `ssh_privileged-command` and the
 * `tools.ssh["privileged-command"]` call site all name the same action.
 */
export const DEFAULT_GATED_TOOLS: readonly string[] = [
  'ssh.privileged-command',
  'ssh.destructive-command',
]

export interface CodeModeAnalysis {
  /** True when this request is a Code Mode `execute`/`code` wrapper call. */
  codeMode: boolean
  /** The script carried by the wrapper, when present. */
  code?: string
  /** Every concrete nested tool call found in the script, in source order. */
  calls: ApprovalToolCall[]
  /** Nested calls matching the gated-tool policy. */
  gatedCalls: ApprovalToolCall[]
  /**
   * True when the script references tools in a way the static scanner cannot
   * resolve (dynamic property name, `tools` passed as a value, …). Never
   * auto-allow an unresolved script — surface its code block instead.
   */
  unresolved: boolean
}

/** Canonical comparison form for tool names/actions (`ssh_privileged-command` → `ssh_privileged_command`). */
export function normalizeToolName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^tools[.\[]+/i, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function isCodeModeTitle(title: string | undefined): boolean {
  if (!title) return false
  const head = title.trim().toLowerCase().split(/[\s_./:-]+/)[0]
  return head === 'execute' || head === 'code'
}

/**
 * Inspect an ACP permission request for a Code Mode wrapper and return its
 * concrete nested calls. Non-Code-Mode requests return `{ codeMode: false }`.
 */
export function analyzeCodeModeApproval(
  title: string | undefined,
  rawInput: unknown,
  gatedTools: readonly string[] = DEFAULT_GATED_TOOLS,
): CodeModeAnalysis {
  const raw =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined
  const code = typeof raw?.code === 'string' ? raw.code : undefined
  if (code === undefined || !isCodeModeTitle(title)) {
    return { codeMode: false, calls: [], gatedCalls: [], unresolved: false }
  }
  const parsed = parseCodeModeCalls(code)
  const gateSet = new Set(gatedTools.map(normalizeToolName))
  const gatedCalls = parsed.calls.filter((call) => {
    const qualified = normalizeToolName(call.name)
    const underscored = normalizeToolName(`${call.server}_${call.tool}`)
    return gateSet.has(qualified) || gateSet.has(underscored)
  })
  return {
    codeMode: true,
    code,
    calls: parsed.calls,
    gatedCalls,
    unresolved: parsed.unresolved,
  }
}

type TokenKind = 'ident' | 'string' | 'template' | 'number' | 'punct' | 'regex'

interface Token {
  kind: TokenKind
  /** Decoded value for strings/templates; raw text for others. */
  value: string
  raw: string
  start: number
  end: number
  /** Template literal whose `${…}` was left unevaluated. */
  dynamic?: boolean
  /** Source of each `${…}` interpolation expression (scanned recursively). */
  expressions?: string[]
  /** A `/` inside an interpolation could be regex or division — fail closed. */
  ambiguous?: boolean
}

export interface ParsedCodeModeCalls {
  calls: ApprovalToolCall[]
  unresolved: boolean
}

/** Scan a Code Mode script for concrete `tools.<server>.<tool>(…)` calls. */
export function parseCodeModeCalls(code: string): ParsedCodeModeCalls {
  return parseCodeModeCallsWithAliases(code)
}

function parseCodeModeCallsWithAliases(
  code: string,
  inheritedAliases?: ReadonlyMap<string, string[]>,
): ParsedCodeModeCalls {
  const lexed = tokenize(code)
  const tokens = lexed
  const aliasInfo = collectAliases(tokens, code, inheritedAliases)
  const aliases = aliasInfo.aliases
  const consumedInAliases = aliasInfo.consumed
  const calls: ApprovalToolCall[] = []
  const seenAt = new Set<number>()
  let unresolved = aliasInfo.unresolved || tokens.some((tok) => tok.ambiguous === true)
  const consumed = new Set<number>(consumedInAliases)

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok.kind !== 'ident') continue
    const isTools = tok.value === 'tools'
    const aliasBase = aliases.get(tok.value)
    if (!isTools && !aliasBase) continue
    // Property names and object keys are not references to the tools object.
    const prev = tokens[i - 1]
    if (prev && prev.kind === 'punct' && prev.value === '.') continue
    const next = tokens[i + 1]
    const isObjectKey =
      next?.kind === 'punct' &&
      next.value === ':' &&
      prev?.kind === 'punct' &&
      (prev.value === '{' || prev.value === ',')
    if (isObjectKey) continue

    if (consumedInAliases.has(i)) continue

    const baseParts = isTools ? [] : aliasBase!
    const chain = readAccessChain(tokens, i, baseParts)
    for (let k = i; k < chain.nextIndex; k++) consumed.add(k)
    if (chain.dynamicProperty) {
      unresolved = true
      i = Math.max(i, chain.nextIndex - 1)
      continue
    }
    if (chain.parts.length === 0) {
      // `tools` used as a bare value (`const t = tools;`) is dynamic.
      unresolved = true
      i = Math.max(i, chain.nextIndex - 1)
      continue
    }
    if (chain.parts.length < 2) {
      // `tools.ssh` passed around outside an alias declaration cannot be
      // proven to point at an ungated tool.
      if (chain.parts.length === 1 && !consumedInAliases.has(i)) unresolved = true
      i = Math.max(i, chain.nextIndex - 1)
      continue
    }
    if (chain.parts.length > 2) {
      // More than server + tool names a property of the tool function
      // (`.call`, `.apply`, …) rather than a deeper nested tool namespace.
      unresolved = true
      i = Math.max(i, chain.nextIndex - 1)
      continue
    }
    // Skip optional chaining `?.(` between the access chain and the call.
    let callAt = chain.nextIndex
    if (
      tokens[callAt]?.kind === 'punct' &&
      tokens[callAt]!.value === '?' &&
      tokens[callAt + 1]?.kind === 'punct' &&
      tokens[callAt + 1]!.value === '.' &&
      tokens[callAt + 2]?.kind === 'punct' &&
      tokens[callAt + 2]!.value === '('
    ) {
      callAt += 2
    }
    if (tokens[callAt]?.kind !== 'punct' || tokens[callAt]!.value !== '(') {
      // A concrete tool reference that is not immediately invoked (`.call(...)`,
      // stored and invoked later outside a simple alias) cannot be proven safe.
      if (!consumedInAliases.has(i)) unresolved = true
      i = Math.max(i, chain.nextIndex - 1)
      continue
    }
    if (seenAt.has(callAt)) continue
    seenAt.add(callAt)
    const closeAt = matchingParen(tokens, callAt)
    const argStart = callAt + 1
    const argEnd = closeAt
    const parsedArgs = parseCallArguments(tokens, argStart, argEnd, code)
    const [server, ...rest] = chain.parts
    const tool = rest.join('.')
    const name = `${server}.${tool}`
    const call: ApprovalToolCall = { server: server!, tool, name }
    if (parsedArgs.input !== undefined) call.input = parsedArgs.input
    else if (parsedArgs.rawArgs) call.rawArgs = parsedArgs.rawArgs
    calls.push(call)
    i = callAt - 1
  }

  // Scan `${…}` interpolation expressions recursively: they execute before the
  // template string is assembled, so a gated tool call can hide inside one.
  for (const tok of tokens) {
    if (tok.kind !== 'template' || !tok.expressions?.length) continue
    for (const expression of tok.expressions) {
      const nested = parseCodeModeCallsWithAliases(expression, aliases)
      calls.push(...nested.calls)
      if (nested.unresolved) unresolved = true
    }
  }

  // Dynamic code evaluation is never statically analysable. Flag any direct
  // reference to eval / Function, including parenthesised, optional-chained,
  // `new Function` and aliases (`const e = eval; e(…)`).
  for (const tok of tokens) {
    if (tok.kind === 'ident' && (tok.value === 'eval' || tok.value === 'Function')) {
      unresolved = true
      break
    }
  }

  // Any `tools` reference that was neither part of a parsed chain nor an alias
  // declaration means the script does something dynamic with the tools object.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const prevTok = tokens[i - 1]
    const nextTok = tokens[i + 1]
    const isObjectKey =
      nextTok?.kind === 'punct' &&
      nextTok.value === ':' &&
      prevTok?.kind === 'punct' &&
      (prevTok.value === '{' || prevTok.value === ',')
    if (
      tok.kind === 'ident' &&
      tok.value === 'tools' &&
      !consumed.has(i) &&
      !(prevTok?.value === '.' && prevTok?.kind === 'punct') &&
      !isObjectKey
    ) {
      unresolved = true
      break
    }
  }

  return { calls, unresolved }
}

// ── Tokenizer ────────────────────────────────────────────────────────────────

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch)
}
function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch)
}

function isLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

function isAtLineStart(code: string, index: number): boolean {
  let i = index - 1
  for (;;) {
    while (i >= 0 && /\s/.test(code[i]!) && !isLineTerminator(code[i]!)) i--
    if (i < 0) return true
    if (isLineTerminator(code[i]!)) return true
    if (i >= 1 && code[i] === '/' && code[i - 1] === '*') {
      const start = code.lastIndexOf('/*', i - 2)
      if (start !== -1) {
        i = start - 1
        continue
      }
    }
    return false
  }
}

function decodeUnicodeCodepoint(hex: string): string | undefined {
  if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined
  const codepoint = parseInt(hex, 16)
  if (!Number.isFinite(codepoint) || codepoint > 0x10ffff) return undefined
  return String.fromCodePoint(codepoint)
}

function readUnicodeIdentifierEscape(
  code: string,
  index: number,
): { char: string; end: number } | undefined {
  const i = index + 2
  if (code[i] === '{') {
    const close = code.indexOf('}', i + 1)
    if (close === -1) return undefined
    const char = decodeUnicodeCodepoint(code.slice(i + 1, close))
    if (char === undefined) return undefined
    return { char, end: close + 1 }
  }
  const hex = code.slice(i, i + 4)
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined
  return { char: String.fromCharCode(parseInt(hex, 16)), end: i + 4 }
}

function tokenize(code: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < code.length) {
    const ch = code[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '<' && code[i + 1] === '!' && code[i + 2] === '-' && code[i + 3] === '-') {
      i += 4
      while (i < code.length && !isLineTerminator(code[i]!)) i++
      continue
    }
    if (
      ch === '-' &&
      code[i + 1] === '-' &&
      code[i + 2] === '>' &&
      isAtLineStart(code, i)
    ) {
      i += 3
      while (i < code.length && !isLineTerminator(code[i]!)) i++
      continue
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < code.length && !isLineTerminator(code[i]!)) i++
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++
      i = Math.min(code.length, i + 2)
      continue
    }
    if (ch === '"' || ch === "'") {
      const start = i
      const quote = ch
      i++
      while (i < code.length) {
        if (code[i] === '\\') {
          i += 2
          continue
        }
        if (code[i] === quote) {
          i++
          break
        }
        i++
      }
      const raw = code.slice(start, i)
      const content = raw.slice(1, raw.endsWith(quote) && raw.length >= 2 ? -1 : undefined)
      tokens.push({
        kind: 'string',
        value: unescapeJsString(content),
        raw,
        start,
        end: i,
        ...(hasInvalidUnicodeEscape(content) ? { ambiguous: true } : {}),
      })
      continue
    }
    if (ch === '`') {
      const start = i
      const expressions: string[] = []
      const flags = { unresolved: false }
      i = skipTemplateLiteral(code, i, expressions, flags)
      const raw = code.slice(start, i)
      const content = raw.slice(1, raw.endsWith('`') && raw.length >= 2 ? -1 : undefined)
      const dynamic = expressions.length > 0
      tokens.push({
        kind: 'template',
        value: dynamic ? content : unescapeJsString(content),
        raw,
        start,
        end: i,
        ...(dynamic ? { dynamic: true } : {}),
        ...(expressions.length > 0 ? { expressions } : {}),
        ...(flags.unresolved || hasInvalidUnicodeEscape(content)
          ? { ambiguous: true }
          : {}),
      })
      continue
    }
    if (ch === '/') {
      const slashKind = slashKindForToken(tokens)
      if (slashKind !== 'division') {
        const start = i
        i++
        let inClass = false
        while (i < code.length) {
          const c = code[i]!
          if (c === '\\') {
            i += 2
            continue
          }
          if (c === '[') inClass = true
          else if (c === ']') inClass = false
          else if (c === '/' && !inClass) {
            i++
            while (i < code.length && /[a-z]/i.test(code[i]!)) i++
            break
          } else if (isLineTerminator(c)) break
          i++
        }
        const raw = code.slice(start, i)
        const closed = /^\/[\s\S]*\/[a-z]*$/i.test(raw)
        tokens.push({
          kind: 'regex',
          value: raw,
          raw,
          start,
          end: i,
          ...(slashKind === 'ambiguous' || !closed ? { ambiguous: true } : {}),
        })
        continue
      }
    }
    if (isIdentStart(ch) || (ch === '\\' && code[i + 1] === 'u')) {
      const start = i
      let value = ''
      if (isIdentStart(ch)) {
        value += ch
        i++
      } else {
        const escaped = readUnicodeIdentifierEscape(code, i)
        if (!escaped) {
          tokens.push({
            kind: 'punct',
            value: ch,
            raw: ch,
            start,
            end: i + 1,
            ambiguous: true,
          })
          i++
          continue
        }
        value += escaped.char
        i = escaped.end
      }
      while (i < code.length) {
        const c = code[i]!
        if (isIdentPart(c)) {
          value += c
          i++
          continue
        }
        if (c === '\\' && code[i + 1] === 'u') {
          const decoded = readUnicodeIdentifierEscape(code, i)
          if (decoded) {
            value += decoded.char
            i = decoded.end
            continue
          }
        }
        break
      }
      const raw = code.slice(start, i)
      tokens.push({ kind: 'ident', value, raw, start, end: i })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      i++
      while (i < code.length && /[0-9A-Fa-fxXoObBeE._]/.test(code[i]!)) i++
      const value = code.slice(start, i)
      tokens.push({ kind: 'number', value, raw: value, start, end: i })
      continue
    }
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      const spread = '...'
      tokens.push({ kind: 'punct', value: spread, raw: spread, start: i, end: i + 3 })
      i += 3
      continue
    }
    if ((ch === '+' || ch === '-') && code[i + 1] === ch) {
      const pair = ch + ch
      const arrowComment = pair === '--' && code[i + 2] === '>'
      tokens.push({
        kind: 'punct',
        value: pair,
        raw: pair,
        start: i,
        end: i + 2,
        ...(arrowComment ? { ambiguous: true } : {}),
      })
      i += 2
      continue
    }
    tokens.push({ kind: 'punct', value: ch, raw: ch, start: i, end: i + 1 })
    i++
  }
  return tokens
}

function skipTemplateLiteral(
  code: string,
  start: number,
  expressions?: string[],
  flags?: { unresolved: boolean },
): number {
  let i = start + 1
  while (i < code.length) {
    const ch = code[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return i + 1
    if (ch === '$' && code[i + 1] === '{') {
      const exprStart = i + 2
      const exprEnd = skipTemplateExpression(code, exprStart, flags)
      if (expressions) {
        const closed = code[exprEnd - 1] === '}'
        expressions.push(code.slice(exprStart, closed ? exprEnd - 1 : exprEnd))
      }
      i = exprEnd
      continue
    }
    i++
  }
  return i
}

type LastToken =
  | { kind: 'start' }
  | { kind: 'value' }
  | { kind: 'keyword' }
  | { kind: 'punct'; value: string }

function slashKindForLast(last: LastToken): SlashKind {
  if (last.kind === 'start' || last.kind === 'keyword') return 'regex'
  if (last.kind === 'value') return 'division'
  if (REGEX_PRECEDING_PUNCT.has(last.value)) return 'regex'
  if (last.value === ')' || last.value === ']' || last.value === '}') return 'ambiguous'
  if (last.value === '.') return 'division'
  return 'ambiguous'
}

function skipTemplateExpression(
  code: string,
  start: number,
  flags?: { unresolved: boolean },
): number {
  let depth = 1
  let i = start
  let last: LastToken = { kind: 'start' }
  let sawNewline = false
  while (i < code.length && depth > 0) {
    const ch = code[i]!
    if (/\s/.test(ch)) {
      if (isLineTerminator(ch)) sawNewline = true
      i++
      continue
    }
    if (ch === '<' && code[i + 1] === '!' && code[i + 2] === '-' && code[i + 3] === '-') {
      i += 4
      while (i < code.length && !isLineTerminator(code[i]!)) i++
      continue
    }
    if (
      ch === '-' &&
      code[i + 1] === '-' &&
      code[i + 2] === '>' &&
      isAtLineStart(code, i)
    ) {
      i += 3
      while (i < code.length && !isLineTerminator(code[i]!)) i++
      continue
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < code.length && !isLineTerminator(code[i]!)) i++
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        if (isLineTerminator(code[i]!)) sawNewline = true
        i++
      }
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      i = skipQuoted(code, i, ch)
      last = { kind: 'value' }
      sawNewline = false
      continue
    }
    if (ch === '`') {
      i = skipTemplateLiteral(code, i, undefined, flags)
      last = { kind: 'value' }
      sawNewline = false
      continue
    }
    if (ch === '/') {
      let slashKind = slashKindForLast(last)
      if (slashKind === 'division' && sawNewline) slashKind = 'ambiguous'
      if (slashKind !== 'division') {
        if (slashKind === 'ambiguous' && flags) flags.unresolved = true
        const next = skipRegexLiteral(code, i)
        if (next > i + 1) {
          i = next
          last = { kind: 'value' }
          sawNewline = false
          continue
        }
        // An unclosed regex/ambiguous slash is a syntax error or dynamic
        // construct: fail closed and continue character-wise.
        if (flags) flags.unresolved = true
      }
      i++
      last = { kind: 'punct', value: '/' }
      sawNewline = false
      continue
    }
    if (ch === '{') {
      depth++
      last = { kind: 'punct', value: '{' }
      i++
      sawNewline = false
      continue
    }
    if (ch === '}') {
      depth--
      i++
      if (depth > 0) last = { kind: 'punct', value: '}' }
      sawNewline = false
      continue
    }
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      i += 3
      last = { kind: 'punct', value: '...' }
      sawNewline = false
      continue
    }
    if ((ch === '+' || ch === '-') && code[i + 1] === ch) {
      // Postfix/prefix ++/-- leaves a value on the left for slash
      // classification; `y++ / 2` is division, never a regex.
      if (ch === '-' && code[i + 2] === '>' && flags) flags.unresolved = true
      i += 2
      last = { kind: 'value' }
      sawNewline = false
      continue
    }
    if (isIdentStart(ch) || (ch === '\\' && code[i + 1] === 'u')) {
      const propertyAccess: boolean =
        last.kind === 'punct' && (last.value === '.' || last.value === '#')
      let word = ''
      if (isIdentStart(ch)) {
        word += ch
        i++
      } else {
        const escaped = readUnicodeIdentifierEscape(code, i)
        if (!escaped) {
          if (flags) flags.unresolved = true
          i++
          last = { kind: 'value' }
          sawNewline = false
          continue
        }
        word += escaped.char
        i = escaped.end
      }
      while (i < code.length) {
        const c = code[i]!
        if (isIdentPart(c)) {
          word += c
          i++
          continue
        }
        if (c === '\\' && code[i + 1] === 'u') {
          const escaped = readUnicodeIdentifierEscape(code, i)
          if (escaped) {
            word += escaped.char
            i = escaped.end
            continue
          }
          if (flags) flags.unresolved = true
        }
        break
      }
      last = !propertyAccess && (word === 'of' || word === 'await' || word === 'yield')
        ? { kind: 'punct', value: word }
        : !propertyAccess && REGEX_PRECEDING_KEYWORDS.has(word)
          ? { kind: 'keyword' }
          : { kind: 'value' }
      sawNewline = false
      continue
    }
    if (/[0-9]/.test(ch)) {
      i++
      while (i < code.length && /[0-9A-Fa-fxXoObBeE._]/.test(code[i]!)) i++
      last = { kind: 'value' }
      sawNewline = false
      continue
    }
    last = { kind: 'punct', value: ch }
    i++
    sawNewline = false
  }
  return i
}

const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>',
  '/',
  '...',
])

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'instanceof',
  'in',
  'new',
  'delete',
  'void',
  'break',
  'continue',
  'debugger',
  'extends',
  'else',
  'do',
])

type SlashKind = 'regex' | 'division' | 'ambiguous'

/**
 * Regex-vs-division heuristic from the previous token. `)` / `]` / `}` are
 * ambiguous (division after an expression vs statement-position regex); the
 * caller fails closed by marking the regex token ambiguous so the script
 * prompts instead of auto-allowing.
 */
function slashKindForToken(tokens: Token[]): SlashKind {
  const prev = tokens[tokens.length - 1]
  if (!prev) return 'regex'
  if (prev.kind === 'ident') {
    const before = tokens[tokens.length - 2]
    if (before?.kind === 'punct' && (before.value === '.' || before.value === '#')) {
      return 'division'
    }
    // `of`/`await`/`yield` are contextual keywords: `of / 2` (identifier) and
    // `for (x of /re/)` cannot be told apart lexically. Fail closed rather
    // than swallow code.
    if (prev.value === 'of' || prev.value === 'await' || prev.value === 'yield') {
      return 'ambiguous'
    }
    return REGEX_PRECEDING_KEYWORDS.has(prev.value) ? 'regex' : 'division'
  }
  if (prev.kind === 'punct') {
    if (prev.value === '++' || prev.value === '--') return 'division'
    if (prev.value === ')' || prev.value === ']' || prev.value === '}') return 'ambiguous'
    if (prev.value === '.') return 'division'
    if (REGEX_PRECEDING_PUNCT.has(prev.value)) return 'regex'
  }
  return 'division'
}

/** Skip a JavaScript regex literal, including braces/brackets inside it. */
function skipRegexLiteral(code: string, start: number): number {
  let i = start + 1
  let inClass = false
  while (i < code.length) {
    const ch = code[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (isLineTerminator(ch)) return start + 1
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      i++
      while (i < code.length && /[a-z]/i.test(code[i]!)) i++
      return i
    }
    i++
  }
  return start + 1
}

function skipQuoted(code: string, start: number, quote: string): number {
  let i = start + 1
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2
      continue
    }
    if (code[i] === quote) return i + 1
    i++
  }
  return i
}

function hasInvalidUnicodeEscape(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== '\\') continue
    i++
    if (i >= input.length) break
    const esc = input[i]!
    if (esc === 'u') {
      if (input[i + 1] === '{') {
        const close = input.indexOf('}', i + 2)
        if (close === -1 || decodeUnicodeCodepoint(input.slice(i + 2, close)) === undefined) {
          return true
        }
        i = close
      } else {
        if (!/^[0-9a-fA-F]{4}$/.test(input.slice(i + 1, i + 5))) return true
        i += 4
      }
    } else if (esc === 'x') {
      if (!/^[0-9a-fA-F]{2}$/.test(input.slice(i + 1, i + 3))) return true
      i += 2
    }
  }
  return false
}

function unescapeJsString(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (ch !== '\\') {
      out += ch
      continue
    }
    i++
    if (i >= input.length) break
    const esc = input[i]!
    // Legacy octal escapes (`\55`, `\160`, `\163`, …) are valid in
    // non-strict scripts and must decode to the same characters Node runs.
    if (esc >= '0' && esc <= '7') {
      if (esc === '0' && !/[0-7]/.test(input[i + 1] ?? '')) {
        out += '\0'
        continue
      }
      let octal = esc
      const maxDigits = esc <= '3' ? 3 : 2
      while (octal.length < maxDigits && /[0-7]/.test(input[i + 1] ?? '')) {
        i++
        octal += input[i]!
      }
      out += String.fromCharCode(parseInt(octal, 8))
      continue
    }
    switch (esc) {
      case 'n':
        out += '\n'
        break
      case 'r':
        out += '\r'
        break
      case 't':
        out += '\t'
        break
      case 'b':
        out += '\b'
        break
      case 'f':
        out += '\f'
        break
      case 'v':
        out += '\v'
        break
      case '\n':
      case '\u2028':
      case '\u2029':
        break
      case '\r':
        if (input[i + 1] === '\n') i++
        break
      case 'x': {
        const hex = input.slice(i + 1, i + 3)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 2
        } else out += 'x'
        break
      }
      case 'u': {
        if (input[i + 1] === '{') {
          const end = input.indexOf('}', i + 2)
          const hex = end === -1 ? '' : input.slice(i + 2, end)
          const char = decodeUnicodeCodepoint(hex)
          if (char !== undefined) {
            out += char
            i = end
          } else out += 'u'
        } else {
          const hex = input.slice(i + 1, i + 5)
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16))
            i += 4
          } else out += 'u'
        }
        break
      }
      default:
        out += esc
    }
  }
  return out
}

// ── Access chains / aliases ──────────────────────────────────────────────────

interface AccessChain {
  parts: string[]
  nextIndex: number
  dynamicProperty: boolean
}

function readAccessChain(
  tokens: Token[],
  startIndex: number,
  baseParts: readonly string[],
): AccessChain {
  const parts = [...baseParts]
  let j = startIndex + 1
  let dynamicProperty = false
  while (j < tokens.length) {
    const tok = tokens[j]!
    if (tok.kind === 'punct' && tok.value === '.') {
      const prop = tokens[j + 1]
      if (prop?.kind === 'ident') {
        parts.push(prop.value)
        j += 2
        continue
      }
      break
    }
    if (tok.kind === 'punct' && tok.value === '[') {
      const prop = tokens[j + 1]
      const close = tokens[j + 2]
      if (
        (prop?.kind === 'string' || (prop?.kind === 'template' && !prop.dynamic)) &&
        close?.kind === 'punct' &&
        close.value === ']'
      ) {
        parts.push(prop.value)
        j += 3
        continue
      }
      dynamicProperty = true
      break
    }
    break
  }
  return { parts, nextIndex: j, dynamicProperty }
}

function isAliasTerminator(tokens: Token[], nextIndex: number, code: string): boolean {
  const tok = tokens[nextIndex]
  if (!tok) return true
  if (tok.kind === 'punct' && (tok.value === ';' || tok.value === ',' || tok.value === '}')) {
    return true
  }
  const prev = tokens[nextIndex - 1]
  if (prev && /[\r\n\u2028\u2029]/.test(code.slice(prev.end, tok.start))) {
    // ASI is suppressed when the next token can continue the expression
    // (call/member/operator/template tag); leave those to the main scanner.
    return tok.kind !== 'punct' && tok.kind !== 'template'
  }
  return false
}

function collectAliases(
  tokens: Token[],
  code: string,
  inheritedAliases?: ReadonlyMap<string, string[]>,
): {
  aliases: Map<string, string[]>
  consumed: Set<number>
  unresolved: boolean
} {
  const aliases = new Map<string, string[]>(inheritedAliases ?? [])
  const consumed = new Set<number>()
  let unresolved = false
  const registerAlias = (name: string, parts: string[]): void => {
    if (aliases.has(name)) {
      unresolved = true
      return
    }
    aliases.set(name, parts)
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok.kind !== 'ident' || !['const', 'let', 'var'].includes(tok.value)) continue
    const target = tokens[i + 1]
    if (!target) continue
    if (target.kind === 'ident' && tokens[i + 2]?.kind === 'punct' && tokens[i + 2]!.value === '=') {
      const chainStart = i + 3
      if (!startsToolsChain(tokens, chainStart, aliases)) continue
      const chain = readAccessChain(
        tokens,
        chainStart,
        tokens[chainStart]!.value === 'tools' ? [] : aliases.get(tokens[chainStart]!.value)!,
      )
      if (chain.dynamicProperty || chain.parts.length === 0) continue
      // Only a bare chain up to a declaration/statement terminator is a pure
      // alias; calls (`(`, `?.(`), optional access (`?.[`) and member
      // continuations (`?.call`) must stay visible to the main scanner.
      if (!isAliasTerminator(tokens, chain.nextIndex, code)) continue
      registerAlias(target.value, chain.parts)
      consumed.add(i + 1)
      for (let k = i + 2; k < chain.nextIndex; k++) consumed.add(k)
      continue
    }
    if (target.kind === 'punct' && target.value === '{') {
      const closeIdx = matchingBrace(tokens, i + 1)
      if (closeIdx === -1) continue
      const eq = tokens[closeIdx + 1]
      if (!eq || eq.kind !== 'punct' || eq.value !== '=') continue
      const rhsStart = closeIdx + 2
      if (!startsToolsChain(tokens, rhsStart, aliases)) continue
      const chain = readAccessChain(
        tokens,
        rhsStart,
        tokens[rhsStart]!.value === 'tools' ? [] : aliases.get(tokens[rhsStart]!.value)!,
      )
      if (chain.dynamicProperty) {
        unresolved = true
        continue
      }
      if (!isAliasTerminator(tokens, chain.nextIndex, code)) continue
      // Parse `{ ssh }`, `{ ssh: node }`, `{ "ssh": node }` strictly. Anything
      // else (computed `[...]` keys, nested destructuring, defaults, rest)
      // cannot be statically resolved and must never be silently consumed.
      const entries: Array<{ field: string; alias: string }> = []
      let valid = true
      let k = i + 2
      while (k < closeIdx) {
        const keyTok = tokens[k]!
        let field: string | undefined
        if (keyTok.kind === 'ident') field = keyTok.value
        else if (keyTok.kind === 'string') field = keyTok.value
        if (field === undefined) {
          valid = false
          break
        }
        k++
        let aliasName = field
        if (tokens[k]?.kind === 'punct' && tokens[k]!.value === ':') {
          k++
          const aliasTok = tokens[k]
          if (aliasTok?.kind !== 'ident') {
            valid = false
            break
          }
          aliasName = aliasTok.value
          k++
        } else if (keyTok.kind !== 'ident') {
          // A string key cannot be a shorthand binding without a new name.
          valid = false
          break
        }
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(aliasName)) {
          valid = false
          break
        }
        entries.push({ field, alias: aliasName })
        if (k < closeIdx) {
          if (tokens[k]?.kind !== 'punct' || tokens[k]!.value !== ',') {
            valid = false
            break
          }
          k++
        }
      }
      if (!valid || entries.length === 0) {
        unresolved = true
        continue
      }
      for (const entry of entries) {
        registerAlias(entry.alias, [...chain.parts, entry.field])
      }
      // Only consume the target and RHS once every entry recorded an alias.
      for (let j = i + 1; j <= closeIdx; j++) consumed.add(j)
      for (let j = closeIdx + 1; j < chain.nextIndex; j++) consumed.add(j)
    }
  }
  return { aliases, consumed, unresolved }
}

function startsToolsChain(
  tokens: Token[],
  index: number,
  aliases: Map<string, string[]>,
): boolean {
  const tok = tokens[index]
  if (tok?.kind !== 'ident') return false
  return tok.value === 'tools' || aliases.has(tok.value)
}

function matchingParen(tokens: Token[], openIndex: number): number {
  return matchingDelimiter(tokens, openIndex, '(', ')')
}
function matchingBrace(tokens: Token[], openIndex: number): number {
  return matchingDelimiter(tokens, openIndex, '{', '}')
}
function matchingBracket(tokens: Token[], openIndex: number): number {
  return matchingDelimiter(tokens, openIndex, '[', ']')
}
function matchingDelimiter(tokens: Token[], openIndex: number, open: string, close: string): number {
  let depth = 0
  for (let i = openIndex; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok.kind !== 'punct') continue
    if (tok.value === open) depth++
    else if (tok.value === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

// ── Literal argument parsing ─────────────────────────────────────────────────

interface ParsedArgs {
  input?: unknown
  rawArgs?: string
}

function parseCallArguments(
  tokens: Token[],
  start: number,
  endExclusive: number,
  code: string,
): ParsedArgs {
  if (start >= endExclusive) return {}
  // Tokens are offsets into the original code, so preserve whitespace exactly.
  const first = tokens[start]!
  const last = tokens[endExclusive - 1]!
  const rawArgs = code.slice(first.start, last.end).trim()
  if (!rawArgs) return {}
  // Find the first top-level argument (up to a top-level comma).
  let depth = 0
  let argEnd = endExclusive
  for (let i = start; i < endExclusive; i++) {
    const tok = tokens[i]!
    if (tok.kind !== 'punct') continue
    if (tok.value === '(' || tok.value === '[' || tok.value === '{') depth++
    else if (tok.value === ')' || tok.value === ']' || tok.value === '}') depth--
    else if (tok.value === ',' && depth === 0) {
      argEnd = i
      break
    }
  }
  const value = parseLiteral(tokens, start, argEnd)
  if (value.ok) return { input: value.value, rawArgs }
  return { rawArgs }
}

type LiteralResult = { ok: true; value: unknown } | { ok: false }

function parseLiteral(tokens: Token[], start: number, endExclusive: number): LiteralResult {
  let s = start
  let e = endExclusive
  // Strip outer grouping parentheses.
  while (
    e - s >= 2 &&
    tokens[s]?.kind === 'punct' &&
    tokens[s]!.value === '(' &&
    matchingParen(tokens, s) === e - 1
  ) {
    s++
    e--
  }
  if (s >= e) return { ok: false }
  if (e - s === 1) {
    const tok = tokens[s]!
    if (tok.kind === 'string' || (tok.kind === 'template' && !tok.dynamic)) {
      return { ok: true, value: tok.value }
    }
    if (tok.kind === 'number') {
      const n = Number(tok.value)
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false }
    }
    if (tok.kind === 'ident') {
      if (tok.value === 'true') return { ok: true, value: true }
      if (tok.value === 'false') return { ok: true, value: false }
      if (tok.value === 'null') return { ok: true, value: null }
      if (tok.value === 'undefined') return { ok: true, value: undefined }
    }
    return { ok: false }
  }
  const first = tokens[s]!
  const last = tokens[e - 1]!
  if (first.kind === 'punct' && first.value === '{' && matchingBrace(tokens, s) === e - 1) {
    return parseObjectLiteral(tokens, s, e)
  }
  if (first.kind === 'punct' && first.value === '[' && matchingBracket(tokens, s) === e - 1) {
    return parseArrayLiteral(tokens, s, e)
  }
  // String concatenation with `+` is common for composed commands.
  for (let i = s + 1; i < e - 1; i++) {
    if (tokens[i]?.kind === 'punct' && tokens[i]!.value === '+') {
      const left = parseLiteral(tokens, s, i)
      const right = parseLiteral(tokens, i + 1, e)
      if (left.ok && right.ok && typeof left.value === 'string' && typeof right.value === 'string') {
        return { ok: true, value: left.value + right.value }
      }
    }
  }
  return { ok: false }
}

function parseObjectLiteral(tokens: Token[], open: number, closeExclusive: number): LiteralResult {
  const obj: Record<string, unknown> = {}
  let i = open + 1
  const end = closeExclusive - 1
  while (i < end) {
    const keyTok = tokens[i]!
    let field: string | undefined
    if (keyTok.kind === 'ident') field = keyTok.value
    else if (keyTok.kind === 'string') field = keyTok.value
    else if (keyTok.kind === 'number') field = keyTok.value
    if (field === undefined) return { ok: false }
    i++
    if (tokens[i]?.kind === 'punct' && tokens[i]!.value === ':') {
      i++
      const valueStart = i
      let depth = 0
      while (i < end) {
        const tok = tokens[i]!
        if (tok.kind === 'punct') {
          if (tok.value === '{' || tok.value === '[' || tok.value === '(') depth++
          else if (tok.value === '}' || tok.value === ']' || tok.value === ')') depth--
          else if (tok.value === ',' && depth === 0) break
        }
        i++
      }
      const value = parseLiteral(tokens, valueStart, i)
      if (!value.ok) return { ok: false }
      obj[field] = value.value
    } else if (tokens[i]?.kind === 'punct' && tokens[i]!.value === ',') {
      // Shorthand `{ command }` is a runtime variable, not a literal.
      return { ok: false }
    } else {
      return { ok: false }
    }
    if (tokens[i]?.kind === 'punct' && tokens[i]!.value === ',') i++
  }
  return { ok: true, value: obj }
}

function parseArrayLiteral(tokens: Token[], open: number, closeExclusive: number): LiteralResult {
  const arr: unknown[] = []
  let i = open + 1
  const end = closeExclusive - 1
  while (i < end) {
    const valueStart = i
    let depth = 0
    while (i < end) {
      const tok = tokens[i]!
      if (tok.kind === 'punct') {
        if (tok.value === '{' || tok.value === '[' || tok.value === '(') depth++
        else if (tok.value === '}' || tok.value === ']' || tok.value === ')') depth--
        else if (tok.value === ',' && depth === 0) break
      }
      i++
    }
    const value = parseLiteral(tokens, valueStart, i)
    if (!value.ok) return { ok: false }
    arr.push(value.value)
    if (tokens[i]?.kind === 'punct' && tokens[i]!.value === ',') i++
  }
  return { ok: true, value: arr }
}
