import { createRequire } from 'node:module'
import { Parser, Language, type Node as SyntaxNode } from 'web-tree-sitter'
import {
  isBlockDevicePath,
  isProtectedWritePath,
  isRootPath,
} from './approval-paths.js'
import type { ApprovalPosture, Classification } from './approval-types.js'

type InternalTier = 'L0' | 'L1' | 'unknown' | 'L2' | 'deny'

interface InternalResult {
  tier: InternalTier
  rule: string
  reason: string
}

const RANK: Record<InternalTier, number> = {
  L0: 0,
  L1: 1,
  unknown: 2,
  L2: 3,
  deny: 4,
}

const MAX_COMMAND_CHARS = 100_000
const MAX_DEPTH = 24
const MAX_NODES = 25_000

interface ClassifyContext {
  posture: ApprovalPosture
  extraL0: ReadonlySet<string>
  parser: Parser
  depth: number
  nodes: number
  aborted: boolean
}

const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash'])
const ALLOWED_CMD_PREFIXES = ['/bin/', '/usr/bin/', '/sbin/', '/usr/sbin/', '/usr/local/bin/', '/usr/local/sbin/']

const SIMPLE_L0 = new Set([
  'id',
  'whoami',
  'uname',
  'uptime',
  'pwd',
  'echo',
  'printf',
  'true',
  'false',
  'ls',
  'dir',
  'vdir',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'egrep',
  'fgrep',
  'df',
  'du',
  'free',
  'ps',
  'stat',
  'file',
  'readlink',
  'realpath',
  'basename',
  'dirname',
  'which',
  'type',
  'test',
  '[',
  'sleep',
  'lsblk',
  'lscpu',
  'lsmem',
  'vmstat',
  'iostat',
  'sha256sum',
  'sha1sum',
  'md5sum',
  'cksum',
  'uniq',
  'cut',
  'tr',
  'column',
  'jq',
  'base64',
  'xxd',
  'od',
  'hexdump',
  'strings',
  'rev',
  'nl',
  'fold',
  'expand',
  'paste',
  'diff',
  'cmp',
  'comm',
  'join',
])

const L2_COMMANDS = new Set([
  'shutdown',
  'reboot',
  'poweroff',
  'halt',
  'telinit',
  'modprobe',
  'insmod',
  'rmmod',
  'mount',
  'umount',
  'swapon',
  'swapoff',
  'losetup',
  'cryptsetup',
  'mdadm',
  'lvm',
  'vgchange',
  'grub-install',
  'update-grub',
  'update-initramfs',
  'passwd',
  'visudo',
  'vipw',
  'useradd',
  'userdel',
  'usermod',
  'groupadd',
  'groupdel',
  'at',
  'systemd-run',
  'fdisk',
  'sfdisk',
  'parted',
  'sgdisk',
  'gdisk',
  'cfdisk',
  'blkdiscard',
  'mkswap',
  'wipefs',
  'shred',
])

const MUTATION_COMMANDS = new Set([
  'touch',
  'mkdir',
  'cp',
  'mv',
  'ln',
  'install',
  'truncate',
  'fallocate',
  'mkfifo',
  'mknod',
  'chmod',
  'chown',
  'chgrp',
  'setfacl',
  'chattr',
])

const WRAPPER_COMMANDS = new Set([
  'sudo',
  'doas',
  'env',
  'xargs',
  'command',
  'exec',
  'time',
  'builtin',
  'nohup',
])

function unknown(rule: string, reason: string): InternalResult {
  return { tier: 'unknown', rule, reason }
}

function result(tier: InternalTier, rule: string, reason: string): InternalResult {
  return { tier, rule, reason }
}

function combine(...results: Array<InternalResult | undefined>): InternalResult {
  let best: InternalResult | undefined
  for (const item of results) {
    if (!item) continue
    if (!best || RANK[item.tier] > RANK[best.tier]) best = item
  }
  return best ?? unknown('unknown:empty', 'empty command')
}

function isInternalDeny(result: InternalResult): boolean {
  return result.tier === 'deny'
}

function maxTier(a: InternalResult, b: InternalResult): InternalResult {
  return RANK[b.tier] > RANK[a.tier] ? b : a
}

/**
 * Destructive rules (L2 and the legacy `deny` rules such as `rm -rf /`) are the
 * one-shot ask list: they return a destructive prompt. Everything else
 * (read-only L0, mutations L1 and unclassified/unknown commands) is auto-allowed
 * by default and only audited.
 */
function toPublic(result: InternalResult): Classification {
  const ask = result.tier === 'L2' || result.tier === 'deny'
  const tier = ask ? 'L2' : (result.tier as 'L0' | 'L1' | 'unknown')
  return {
    tier,
    decision: ask ? 'prompt' : 'auto-allow',
    rule: result.rule,
    reason: result.reason,
    denied: false,
    unclassified: result.tier === 'unknown',
  }
}

function decodeDoubleQuotedContent(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = text[i + 1]
    if (next === undefined) {
      out += '\\'
      break
    }
    if (next === '\n') {
      i++
      continue
    }
    if (next === '\r' && text[i + 2] === '\n') {
      i += 2
      continue
    }
    if (next === '$' || next === '`' || next === '"' || next === '\\') {
      out += next
      i++
      continue
    }
    out += '\\' + next
    i++
  }
  return out
}

/** Decode an unquoted shell word's backslash escapes (not expansions). */
function decodeWordText(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = text[i + 1]
    if (next === undefined) {
      out += '\\'
      break
    }
    if (next === '\n') {
      i++
      continue
    }
    if (next === '\r' && text[i + 2] === '\n') {
      i += 2
      continue
    }
    out += next
    i++
  }
  return out
}

function commandBase(raw: string): string | null {
  if (!raw || raw.includes('\0')) return null
  if (raw.startsWith('/')) {
    // Require an exact canonical absolute path. Any `.`, `..`, empty segment
    // or double slash could make the OS execute a different binary than the
    // prefix check assumes (e.g. `/bin/../../tmp/ls`).
    const segments = raw.split('/').slice(1)
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
    if (!ALLOWED_CMD_PREFIXES.some((prefix) => raw.startsWith(prefix))) return null
    const base = raw.slice(raw.lastIndexOf('/') + 1)
    return base.length > 0 ? base : null
  }
  if (raw.includes('/')) return null
  return raw
}

function parseFlagsAndOperands(args: string[]): {
  flags: string[]
  operands: string[]
  shortened: Map<string, string[]>
} {
  const flags: string[] = []
  const operands: string[] = []
  const shortened = new Map<string, string[]>()
  for (const arg of args) {
    if (arg.startsWith('-') && arg !== '-') flags.push(arg)
    else operands.push(arg)
  }
  return { flags, operands, shortened }
}

function hasShortFlag(flags: string[], letter: string): boolean {
  for (const flag of flags) {
    if (flag === '--') continue
    if (flag.startsWith('--')) continue
    if (flag.length >= 2 && flag.slice(1).includes(letter)) return true
  }
  return false
}

function hasLongFlag(flags: string[], names: string[]): boolean {
  for (const flag of flags) {
    for (const name of names) {
      if (flag === name || flag.startsWith(`${name}=`)) return true
    }
  }
  return false
}

/**
 * GNU getopt_long accepts any unambiguous abbreviation of a long option.
 * Match any non-empty prefix after `--` (the `--` terminator itself excluded).
 */
function isLongOptionPrefix(arg: string, fullName: string): boolean {
  if (!arg.startsWith('--')) return false
  const name = arg.split('=', 1)[0]!
  return name.length > 2 && fullName.startsWith(name)
}

function isFdTarget(value: string): boolean {
  if (value === '-') return true
  if (value.length === 0) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 48 || code > 57) return false
  }
  return true
}

function isVarName(name: string): boolean {
  if (name.length === 0) return false
  const first = name.charCodeAt(0)
  const alpha = (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95
  if (!alpha) return false
  for (let i = 1; i < name.length; i++) {
    const c = name.charCodeAt(i)
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 95
    if (!ok) return false
  }
  return true
}

function isEnvAssignmentToken(token: string): boolean {
  const eq = token.indexOf('=')
  return eq > 0 && isVarName(token.slice(0, eq))
}

const SAFE_ENV_ASSIGNMENT_NAMES = new Set([
  'LANG',
  'TZ',
  'NO_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'FORCE_COLOR',
])

/**
 * Leading/wrapped environment assignments are rejected unless the variable
 * cannot alter command resolution, library loading or program startup
 * behaviour (PATH, LD_*, BASH_ENV, ENV, IFS, SHELLOPTS, TAR_OPTIONS, GIT_*,
 * PAGER, NODE_OPTIONS, … all fail closed).
 */
function isSafeEnvAssignmentName(name: string): boolean {
  if (SAFE_ENV_ASSIGNMENT_NAMES.has(name)) return true
  return name.startsWith('LC_') && /^LC_[A-Z0-9_]+$/.test(name)
}

function isAttachedOption(arg: string, letters: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 3) return false
  return letters.includes(arg[1]!)
}

function destinationTargets(args: string[]): string[] {
  let explicit: string | undefined
  const operands: string[] = []
  let afterDashDash = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!afterDashDash) {
      if (arg === '--') {
        afterDashDash = true
        continue
      }
      if (isLongOptionPrefix(arg, '--target-directory')) {
        const eq = arg.indexOf('=')
        if (eq >= 0) {
          explicit = arg.slice(eq + 1)
        } else {
          const next = args[i + 1]
          if (next !== undefined) {
            explicit = next
            i++
          }
        }
        continue
      }
      if (arg.startsWith('-') && !arg.startsWith('--') && arg !== '-') {
        // Parse short option clusters; -t takes a value which may be attached
        // (-t/etc), clustered (-ft /etc), or in the next argument.
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j]!
          if (ch === 't') {
            const rest = arg.slice(j + 1)
            if (rest.length > 0) {
              explicit = rest
            } else {
              const next = args[i + 1]
              if (next !== undefined) {
                explicit = next
                i++
              }
            }
            break
          }
          if (ch === 'S' || ch === 'm' || ch === 'o' || ch === 'g') {
            if (j + 1 >= arg.length) i++
            break
          }
        }
        continue
      }
    }
    operands.push(arg)
  }
  if (explicit !== undefined) return [explicit]
  return operands.length > 0 ? [operands[operands.length - 1]!] : []
}

function hasTargetDirectoryOption(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') return false
    if (isLongOptionPrefix(arg, '--target-directory')) return true
    if (arg.startsWith('-') && !arg.startsWith('--') && arg !== '-') {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j]!
        if (ch === 't') return true
        if (ch === 'S' || ch === 'm' || ch === 'o' || ch === 'g') {
          if (j + 1 >= arg.length) i++
          break
        }
      }
    }
  }
  return false
}

function nonOptionArgs(args: string[], optionsWithValue: Set<string> = new Set()): string[] {
  const out: string[] = []
  let skipNext = false
  for (const arg of args) {
    if (skipNext) {
      skipNext = false
      continue
    }
    if (arg === '--') {
      continue
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (optionsWithValue.has(arg)) skipNext = true
      continue
    }
    out.push(arg)
  }
  return out
}

function matchDeny(base: string, args: string[]): InternalResult | undefined {
  if (base === 'rm') {
    const { flags, operands } = parseFlagsAndOperands(args)
    const recursive = hasShortFlag(flags, 'r') || hasShortFlag(flags, 'R') || hasLongFlag(flags, ['--recursive'])
    if (recursive && operands.some((arg) => isRootPath(arg))) {
      return result('deny', 'deny:rm-root', 'recursive rm of / is never allowed')
    }
  }
  if (base === 'dd') {
    for (const arg of args) {
      if (arg.startsWith('of=')) {
        const path = arg.slice(3)
        if (isBlockDevicePath(path)) {
          return result('deny', 'deny:dd-block-device', `dd directly to block device ${path}`)
        }
      }
    }
  }
  if (base === 'mkfs' || base.startsWith('mkfs.') || base === 'mke2fs') {
    return result('deny', 'deny:mkfs', 'creating a filesystem is never allowed through the gate')
  }
  if (base === 'tee') {
    const paths = nonOptionArgs(args)
    if (paths.some((path) => isBlockDevicePath(path))) {
      return result('deny', 'deny:write-block-device', 'writing directly to a block device')
    }
  }
  if (base === 'cp' || base === 'mv' || base === 'install') {
    for (const dest of destinationTargets(args)) {
      if (isBlockDevicePath(dest)) {
        return result('deny', 'deny:write-block-device', `writing directly to block device ${dest}`)
      }
    }
  }
  return undefined
}

function isRelativeTraversalPath(raw: string): boolean {
  return !raw.startsWith('/') && raw.split('/').includes('..')
}

function pathsUnderProtected(args: string[]): string | undefined {
  for (const arg of args) {
    if (!arg) continue
    if (isBlockDevicePath(arg)) return arg
    if (isProtectedWritePath(arg) || isRootPath(arg)) return arg
  }
  return undefined
}

function classifyMutation(
  base: string,
  args: string[],
  reason: string,
  pathMode: 'all' | 'destination' | 'skip-first' = 'all',
): InternalResult {
  const deny = matchDeny(base, args)
  if (deny) return deny
  let candidates: string[]
  if (pathMode === 'destination') {
    candidates = destinationTargets(args)
  } else if (pathMode === 'skip-first') {
    const operands = nonOptionArgs(args, new Set(['-t', '--target-directory']))
    candidates = operands.slice(1)
  } else {
    candidates = nonOptionArgs(args, new Set(['-m', '--mode', '-o', '--owner', '-g', '--group']))
  }
  for (const candidate of candidates) {
    if (isRelativeTraversalPath(candidate)) {
      return result(
        'L2',
        'L2:relative-traversal',
        `relative write target with ".." (${candidate}) cannot be safely classified`,
      )
    }
    if (isBlockDevicePath(candidate)) {
      return result('deny', 'deny:write-block-device', `writing directly to block device ${candidate}`)
    }
  }
  if (base === 'ln') {
    const operands = nonOptionArgs(args, new Set(['-t', '--target-directory', '-S', '--suffix', '-m', '--mode']))
    const explicitDir = hasTargetDirectoryOption(args)
    const linkTargets = explicitDir ? operands : operands.slice(0, -1)
    for (const target of linkTargets) {
      if (isProtectedWritePath(target) || isRootPath(target) || isBlockDevicePath(target)) {
        return result(
          'L2',
          'L2:protected-path',
          `link target (${target}) points at a protected/high-risk path`,
        )
      }
    }
  }
  const protectedPath = pathsUnderProtected(candidates)
  if (protectedPath) {
    return result('L2', 'L2:protected-path', `write under a protected path (${protectedPath}) is high-risk`)
  }
  return result('L1', `L1:${base}`, reason)
}

function isForkBomb(node: SyntaxNode): boolean {
  const nameNode = node.childForFieldName('name')
  const name = nameNode?.text
  if (!name) return false
  const body = node.childForFieldName('body')
  if (!body) return false
  let selfCalls = 0
  let hasPipe = false
  let hasBackground = false
  const visit = (current: SyntaxNode): void => {
    if (current.type === 'command') {
      const commandName = current.childForFieldName('name')?.text
      if (commandName === name) selfCalls++
    }
    if (current.type === 'pipeline') hasPipe = true
    if (!current.isNamed && current.type === '&') hasBackground = true
    for (const child of current.children) visit(child)
  }
  visit(body)
  return selfCalls >= 2 && hasPipe && hasBackground
}

function scanDescendantsForDeny(node: SyntaxNode, ctx: ClassifyContext): InternalResult | undefined {
  if (ctx.aborted) return undefined
  if (node.type === 'function_definition' && isForkBomb(node)) {
    return result('deny', 'deny:fork-bomb', 'fork bomb pattern detected')
  }
  if (node.type === 'command') {
    const parts = decodeSimpleCommand(node, ctx)
    if (parts.base) {
      const deny = matchDeny(parts.base, parts.args)
      if (deny) return deny
    }
    // Nested shell scripts and docker exec are checked by full traversal too;
    // a direct command's substitutions are handled by classifyNode.
  }
  for (const child of node.namedChildren) {
    if (ctx.nodes > MAX_NODES) {
      ctx.aborted = true
      return undefined
    }
    ctx.nodes++
    const found = scanDescendantsForDeny(child, ctx)
    if (found) return found
  }
  return undefined
}

interface DecodedNode {
  value?: string
  dynamic: boolean
  findings: InternalResult[]
}

function collectSubstitutionFindings(node: SyntaxNode, ctx: ClassifyContext): InternalResult[] {
  const findings: InternalResult[] = []
  const visit = (current: SyntaxNode): void => {
    if (ctx.aborted) return
    if (current.type === 'command_substitution' || current.type === 'process_substitution') {
      findings.push(classifyNode(current, ctx))
      return
    }
    for (const child of current.namedChildren) visit(child)
  }
  for (const child of node.namedChildren) visit(child)
  return findings
}

function decodeNode(node: SyntaxNode, ctx: ClassifyContext): DecodedNode {
  if (ctx.depth > MAX_DEPTH || ctx.nodes > MAX_NODES) {
    ctx.aborted = true
    return { dynamic: true, findings: [] }
  }
  if (node.isError || node.isMissing) {
    return { dynamic: true, findings: [unknown('unknown:parse-error', 'malformed shell syntax')] }
  }
  switch (node.type) {
    case 'command_name': {
      if (node.namedChildCount === 0) return { value: '', dynamic: false, findings: [] }
      if (node.namedChildCount === 1) return decodeNode(node.namedChild(0)!, ctx)
      let value = ''
      let dynamic = false
      const findings: InternalResult[] = []
      for (const child of node.namedChildren) {
        const decoded = decodeNode(child, ctx)
        findings.push(...decoded.findings)
        if (decoded.dynamic || decoded.value === undefined) dynamic = true
        else value += decoded.value
      }
      return { value: dynamic ? undefined : value, dynamic, findings }
    }
    case 'word':
      return { value: decodeWordText(node.text), dynamic: false, findings: [] }
    case 'number':
      return { value: node.text, dynamic: false, findings: [] }
    case 'raw_string': {
      const text = node.text
      if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
        return { value: text.slice(1, -1), dynamic: false, findings: [] }
      }
      return { dynamic: true, findings: [unknown('unknown:quoting', 'unterminated single-quoted string')] }
    }
    case 'string': {
      let value = ''
      let dynamic = false
      const findings: InternalResult[] = []
      for (const child of node.namedChildren) {
        if (child.type === 'string_content') {
          value += decodeDoubleQuotedContent(child.text)
          continue
        }
        if (child.type === 'simple_expansion' || child.type === 'expansion') {
          dynamic = true
          findings.push(...collectSubstitutionFindings(child, ctx))
          continue
        }
        if (child.type === 'command_substitution' || child.type === 'process_substitution') {
          dynamic = true
          findings.push(classifyNode(child, ctx))
          continue
        }
        if (child.type === 'arithmetic_expansion') {
          dynamic = true
          findings.push(...collectSubstitutionFindings(child, ctx))
          continue
        }
        dynamic = true
        findings.push(unknown('unknown:expansion', `unsupported expansion inside string: ${child.type}`))
        findings.push(...collectSubstitutionFindings(child, ctx))
      }
      return { value: dynamic ? undefined : value, dynamic, findings }
    }
    case 'concatenation': {
      let value = ''
      let dynamic = false
      const findings: InternalResult[] = []
      for (const child of node.namedChildren) {
        const decoded = decodeNode(child, ctx)
        findings.push(...decoded.findings)
        if (decoded.dynamic || decoded.value === undefined) dynamic = true
        else value += decoded.value
      }
      return { value: dynamic ? undefined : value, dynamic, findings }
    }
    case 'command_substitution':
    case 'process_substitution': {
      const finding = classifyNode(node, ctx)
      return { dynamic: true, findings: [finding] }
    }
    case 'simple_expansion':
    case 'expansion':
    case 'arithmetic_expansion':
    case 'brace_expression':
      return {
        dynamic: true,
        findings: collectSubstitutionFindings(node, ctx),
      }
    case 'ansi_c_string':
    case 'translated_string':
      return {
        dynamic: true,
        findings: [...collectSubstitutionFindings(node, ctx), unknown('unknown:quoting', `unsupported quoting: ${node.type}`)],
      }
    case 'variable_name':
    case 'string_content':
      return { value: node.text, dynamic: false, findings: [] }
    default: {
      // Unknown node shape: fail closed if used as a word, but still surface
      // any hard-deny command hidden inside a substitution.
      return {
        dynamic: true,
        findings: [
          ...collectSubstitutionFindings(node, ctx),
          unknown('unknown:word', `unsupported shell word node: ${node.type}`),
        ],
      }
    }
  }
}

interface SimpleCommandParts {
  base: string | null
  rawCommand: string | null
  args: string[]
  dynamic: boolean
  findings: InternalResult[]
  redirects: SyntaxNode[]
  invalidPath: boolean
}

function decodeSimpleCommand(node: SyntaxNode, ctx: ClassifyContext): SimpleCommandParts {
  const nameNode = node.childForFieldName('name')
  const assignments: SyntaxNode[] = []
  const argNodes: SyntaxNode[] = []
  const redirects: SyntaxNode[] = []
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)!
    if (child.type === 'command_name' || child === nameNode) continue
    if (child.type === 'variable_assignment') {
      assignments.push(child)
      continue
    }
    if (child.type === 'file_redirect' || child.type === 'heredoc_redirect' || child.type === 'herestring_redirect') {
      redirects.push(child)
      continue
    }
    if (child.type === 'comment') continue
    argNodes.push(child)
  }
  let dynamic = false
  const findings: InternalResult[] = []
  for (const assignment of assignments) {
    const nameNode = assignment.childForFieldName('name')
    const name = nameNode?.text ?? ''
    if (!isSafeEnvAssignmentName(name)) {
      findings.push(
        unknown(
          'unknown:env-assignment',
          `environment assignment ${JSON.stringify(name || '(unknown)')} is not allowlisted`,
        ),
      )
    }
    const value = assignment.childForFieldName('value')
    if (!value) continue
    const decoded = decodeNode(value, ctx)
    findings.push(...decoded.findings)
    if (decoded.dynamic) {
      dynamic = true
      findings.push(unknown('unknown:dynamic-assignment', 'variable assignment uses a dynamic value'))
    }
  }
  let rawCommand: string | null = null
  if (nameNode) {
    const decoded = decodeNode(nameNode, ctx)
    findings.push(...decoded.findings)
    if (decoded.dynamic || decoded.value === undefined) {
      dynamic = true
    } else {
      rawCommand = decoded.value
    }
  }
  const base = rawCommand !== null ? commandBase(rawCommand) : null
  const invalidPath = rawCommand !== null && base === null
  const args: string[] = []
  for (const argNode of argNodes) {
    const decoded = decodeNode(argNode, ctx)
    findings.push(...decoded.findings)
    if (decoded.dynamic) dynamic = true
    // Keep static tokens even if another token is dynamic; wrappers still
    // classify what is statically visible and the dynamic flag fails closed.
    if (decoded.value !== undefined) args.push(decoded.value)
  }
  return { base, rawCommand, args, dynamic, findings, redirects, invalidPath }
}

function shellShortFlagClusterContains(arg: string, letter: string): boolean {
  return arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1 && arg.slice(1).includes(letter)
}

function parseShellScriptArg(args: string[]): { script?: string; dynamic?: boolean; invalid?: boolean } {
  let script: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      if (i + 1 < args.length) return { invalid: true }
      return {}
    }
    if (!arg.startsWith('-') || arg === '-') {
      return { invalid: true } // script file or positional arg, not -c
    }
    if (arg === '-o' || arg === '+o') {
      i++
      continue
    }
    if (shellShortFlagClusterContains(arg, 'c')) {
      if (i + 1 >= args.length) return { invalid: true }
      script = args[i + 1]
      return { script }
    }
  }
  return {}
}

function classifyScriptText(script: string, ctx: ClassifyContext, depth: number): InternalResult {
  if (depth > MAX_DEPTH) return unknown('unknown:depth', 'shell nesting depth exceeded')
  if (script.length > MAX_COMMAND_CHARS) return unknown('unknown:too-long', 'shell script too long')
  if (script.trim().length === 0) return unknown('unknown:empty-script', 'empty shell script')
  let tree: ReturnType<Parser['parse']>
  try {
    tree = ctx.parser.parse(script)
  } catch {
    return unknown('unknown:parse-error', 'shell parser failed')
  }
  if (!tree) return unknown('unknown:parse-error', 'shell parser returned no tree')
  try {
    if (tree.rootNode.hasError) {
      return unknown('unknown:parse-error', 'shell parse error (empty/floating tree)')
    }
    const nested: ClassifyContext = { ...ctx, depth }
    return classifyNode(tree.rootNode, nested)
  } finally {
    tree.delete()
  }
}

function classifyRedirect(node: SyntaxNode, ctx: ClassifyContext): InternalResult {
  if (node.type === 'herestring_redirect') {
    const target = node.namedChildren[node.namedChildCount - 1]
    if (!target) return unknown('unknown:herestring', 'malformed here-string')
    const decoded = decodeNode(target, ctx)
    return combine(
      ...decoded.findings,
      decoded.dynamic ? unknown('unknown:dynamic-redirect', 'dynamic here-string') : result('L0', 'L0:herestring', 'here-string is read-only'),
    )
  }
  if (node.type === 'heredoc_redirect') {
    return unknown('unknown:heredoc', 'here-document is not executed as a simple command')
  }
  if (node.type !== 'file_redirect') {
    return unknown(`unknown:redirect:${node.type}`, `unsupported redirect node ${node.type}`)
  }
  let op = ''
  for (const child of node.children) {
    if (!child.isNamed) {
      const text = child.text
      if (['<', '>', '>>', '>|', '&>', '&>>', '>&', '<&', '<>', '<<<', '<<', '<<-'].includes(text)) {
        op = text
        break
      }
    }
  }
  if (!op) {
    const text = node.text.trim()
    for (const candidate of ['<<-', '<<<', '&>>', '&>', '>>', '>|', '>&', '<&', '<>', '<<', '>', '<']) {
      if (text.startsWith(candidate)) {
        op = candidate
        break
      }
    }
  }
  const destNode = node.childForFieldName('destination') ?? node.namedChildren[node.namedChildCount - 1]
  if (!destNode) return unknown('unknown:redirect', 'redirect without destination')
  const decoded = decodeNode(destNode, ctx)
  const findings = decoded.findings
  if (op === '<<' || op === '<<-') {
    return combine(...findings, unknown('unknown:heredoc', 'unexpected here-document redirect'))
  }
  if (op === '<' || op === '<&') {
    if (decoded.dynamic || decoded.value === undefined) {
      return combine(...findings, unknown('unknown:dynamic-redirect', 'dynamic input redirect'))
    }
    if (op === '<&' && !isFdTarget(decoded.value)) {
      return combine(...findings, unknown('unknown:redirect', 'input fd duplication with non-fd target'))
    }
    return combine(...findings, result('L0', 'L0:redirect-input', 'input redirect is read-only'))
  }
  if (op === '<<<') {
    return combine(...findings, result('L0', 'L0:redirect-input', 'here-string is read-only'))
  }
  if (op === '>&' || op === '<&') {
    if (!decoded.dynamic && decoded.value !== undefined && isFdTarget(decoded.value)) {
      return combine(...findings, result('L0', 'L0:redirect-fd', 'file descriptor duplication is read-only'))
    }
  }
  if (['>', '>>', '>|', '&>', '&>>', '<>', '>&'].includes(op)) {
    if (decoded.dynamic || decoded.value === undefined) {
      return combine(...findings, unknown('unknown:dynamic-write', 'write redirect to a dynamic destination'))
    }
    if (isRelativeTraversalPath(decoded.value)) {
      return combine(
        ...findings,
        result(
          'L2',
          'L2:relative-traversal',
          `relative write redirection with ".." (${decoded.value}) cannot be safely classified`,
        ),
      )
    }
    if (isBlockDevicePath(decoded.value)) {
      return combine(...findings, result('deny', 'deny:write-block-device', `write redirect to block device ${decoded.value}`))
    }
    if (isProtectedWritePath(decoded.value)) {
      return combine(...findings, result('L2', 'L2:write-protected', `write under protected path ${decoded.value}`))
    }
    return combine(...findings, result('L1', 'L1:redirect-write', `write redirect to ${decoded.value}`))
  }
  return combine(...findings, unknown('unknown:redirect', `unsupported redirect operator ${op}`))
}

function classifyRedirectedStatement(node: SyntaxNode, ctx: ClassifyContext): InternalResult {
  const body = node.childForFieldName('body')
  const redirectNodes: SyntaxNode[] = []
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)!
    if (node.fieldNameForNamedChild(i) === 'redirect' || child.type.endsWith('_redirect')) {
      redirectNodes.push(child)
    }
  }
  if (!body) {
    return combine(...redirectNodes.map((redirect) => classifyRedirect(redirect, ctx)))
  }
  const heredocs = redirectNodes.filter((redirect) => redirect.type === 'heredoc_redirect')
  const normalRedirects = redirectNodes.filter((redirect) => redirect.type !== 'heredoc_redirect')

  if (heredocs.length > 1) {
    return unknown('unknown:heredoc', 'multiple here-documents on one command')
  }
  if (heredocs.length === 1) {
    const heredoc = heredocs[0]!
    if (body.type === 'command') {
      const parts = decodeSimpleCommand(body, ctx)
      const parse = parseShellScriptArg(parts.args)
      if (
        !parts.dynamic &&
        !parts.invalidPath &&
        parts.base !== null &&
        SHELLS.has(parts.base) &&
        !parse.invalid &&
        parse.script === undefined
      ) {
        const heredocBody = heredoc.namedChildren.find((child) => child.type === 'heredoc_body')
        const script = heredocBody?.text ?? ''
        const scriptResult = classifyScriptText(script, ctx, ctx.depth + 1)
        const redirectResults = normalRedirects.map((redirect) => classifyRedirect(redirect, ctx))
        return combine(...parts.findings, scriptResult, ...redirectResults)
      }
    }
    // Here-doc fed to anything other than a plain shell (or a shell already
    // driven by -c) is not interpreted statically: fail closed, but still
    // classify the body command and other redirects for hard denies.
    const bodyResult = classifyNode(body, ctx)
    const redirectResults = normalRedirects.map((redirect) => classifyRedirect(redirect, ctx))
    return combine(bodyResult, ...redirectResults, unknown('unknown:heredoc', 'here-document target is not a plain shell script'))
  }

  const bodyResult = classifyNode(body, ctx)
  const redirectResults = normalRedirects.map((redirect) => classifyRedirect(redirect, ctx))
  return combine(bodyResult, ...redirectResults)
}

function classifyCommand(node: SyntaxNode, ctx: ClassifyContext): InternalResult {
  const parts = decodeSimpleCommand(node, ctx)
  const redirectResults = parts.redirects.map((redirect) => classifyRedirect(redirect, ctx))
  if (parts.rawCommand === null) {
    return combine(
      ...parts.findings,
      ...redirectResults,
      parts.dynamic
        ? unknown('unknown:dynamic-command', 'dynamic command name')
        : unknown('unknown:assignment', 'shell assignment without a command'),
    )
  }
  if (parts.invalidPath || parts.base === null) {
    return combine(
      ...parts.findings,
      ...redirectResults,
      unknown('unknown:command-path', `command path "${parts.rawCommand}" is not an allowed system binary path`),
    )
  }
  const classified = classifyArgv(parts.base, parts.args, ctx, ctx.depth)
  return combine(
    ...parts.findings,
    classified,
    ...redirectResults,
    parts.dynamic
      ? unknown('unknown:dynamic-arg', 'command uses a dynamic shell expansion')
      : undefined,
  )
}

function classifyNode(node: SyntaxNode, ctx: ClassifyContext): InternalResult {
  if (ctx.aborted || ctx.nodes > MAX_NODES || ctx.depth > MAX_DEPTH) {
    ctx.aborted = true
    return unknown('unknown:limit', 'shell classifier complexity limit exceeded')
  }
  ctx.nodes++
  if (node.isError || node.isMissing || node.hasError) {
    if (node.isError || node.isMissing) {
      return unknown('unknown:parse-error', `malformed shell syntax near ${JSON.stringify(node.text.slice(0, 40))}`)
    }
  }
  switch (node.type) {
    case 'program':
    case 'list':
    case 'pipeline':
    case 'subshell':
    case 'compound_statement':
    case 'negated_command':
    case 'command_substitution':
    case 'process_substitution': {
      const results: InternalResult[] = []
      for (const child of node.namedChildren) {
        if (child.type === 'comment') continue
        results.push(classifyNode(child, ctx))
      }
      return combine(...results)
    }
    case 'redirected_statement':
      return classifyRedirectedStatement(node, ctx)
    case 'command':
      return classifyCommand(node, ctx)
    case 'variable_assignment':
      return combine(...collectSubstitutionFindings(node, ctx), unknown('unknown:assignment', 'shell variable assignment'))
    case 'function_definition': {
      if (isForkBomb(node)) {
        return result('deny', 'deny:fork-bomb', 'fork bomb pattern detected')
      }
      const deny = scanDescendantsForDeny(node, ctx)
      if (deny) return deny
      return unknown('unknown:function', 'shell function definitions are not statically understood')
    }
    case 'comment':
      return result('L0', 'L0:comment', 'comment')
    default: {
      const deny = scanDescendantsForDeny(node, ctx)
      if (deny) return deny
      return unknown(`unknown:${node.type}`, `unsupported shell syntax: ${node.type}`)
    }
  }
}

function classifyRedirectionTargets(
  base: string,
  args: string[],
  reason: string,
  mode: 'all' | 'destination' | 'skip-first',
  ctx: ClassifyContext,
  depth: number,
): InternalResult {
  void ctx
  void depth
  return classifyMutation(base, args, reason, mode)
}

function classifyArgv(
  base: string,
  args: string[],
  ctx: ClassifyContext,
  depth: number,
): InternalResult {
  if (depth > MAX_DEPTH) return unknown('unknown:depth', 'shell nesting depth exceeded')
  if (ctx.nodes > MAX_NODES) {
    ctx.aborted = true
    return unknown('unknown:limit', 'shell classifier complexity limit exceeded')
  }
  const deny = matchDeny(base, args)
  if (deny) return deny

  // ── Wrappers ─────────────────────────────────────────────────────────────
  if (base === 'sudo' || base === 'doas') {
    let i = 0
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '--') {
        i++
        break
      }
      if (!arg.startsWith('-')) break
      if (['-i', '-s', '-e', '-l', '--login', '--shell', '--edit'].includes(arg)) {
        return unknown('unknown:sudo-mode', `sudo ${arg} is not statically understood`)
      }
      if (['-u', '-g', '-p', '-C', '-D', '-r', '-t', '-T', '-U', '--user', '--group', '--prompt', '--chdir', '--role', '--type', '--command-timeout', '--other-user'].includes(arg)) {
        i += 2
        continue
      }
      if (arg.startsWith('--user=') || arg.startsWith('--group=') || arg.startsWith('--chdir=')) {
        i++
        continue
      }
      if (['-n', '-E', '-H', '-A', '-S', '-b', '--non-interactive', '--preserve-env', '--set-home', '--askpass', '--stdin', '--background'].includes(arg)) {
        i++
        continue
      }
      return unknown('unknown:sudo-option', `unsupported sudo option ${arg}`)
    }
    const envFindings: InternalResult[] = []
    while (i < args.length && isEnvAssignmentToken(args[i]!)) {
      const name = args[i]!.slice(0, args[i]!.indexOf('='))
      if (!isSafeEnvAssignmentName(name)) {
        envFindings.push(
          unknown('unknown:env-assignment', `environment assignment ${JSON.stringify(name)} is not allowlisted`),
        )
      }
      i++
    }
    if (i >= args.length) {
      return combine(...envFindings, unknown('unknown:sudo-empty', 'sudo without a command'))
    }
    const nestedBase = commandBase(args[i]!)
    if (!nestedBase) {
      return combine(
        ...envFindings,
        unknown('unknown:command-path', `nested command "${args[i]}" is not an allowed path`),
      )
    }
    return combine(...envFindings, classifyArgv(nestedBase, args.slice(i + 1), ctx, depth + 1))
  }

  if (base === 'env') {
    let i = 0
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '--') {
        i++
        break
      }
      if (arg === '-S' || arg.startsWith('-S') || arg === '--split-string' || arg.startsWith('--split-string=')) {
        return unknown('unknown:env-split', 'env -S split-string is dynamic')
      }
      if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
        i += 2
        continue
      }
      if (arg === '-i' || arg === '--ignore-environment' || arg === '-0' || arg === '--null' || arg === '-v' || arg === '--debug' || arg === '--') {
        i++
        continue
      }
      if (arg.startsWith('--unset=') || arg.startsWith('--chdir=')) {
        i++
        continue
      }
      if (arg.startsWith('-') && arg !== '-') {
        return unknown('unknown:env-option', `unsupported env option ${arg}`)
      }
      break
    }
    const envFindings: InternalResult[] = []
    while (i < args.length && isEnvAssignmentToken(args[i]!)) {
      const name = args[i]!.slice(0, args[i]!.indexOf('='))
      if (!isSafeEnvAssignmentName(name)) {
        envFindings.push(
          unknown('unknown:env-assignment', `environment assignment ${JSON.stringify(name)} is not allowlisted`),
        )
      }
      i++
    }
    if (i >= args.length) {
      return combine(...envFindings, unknown('unknown:env-empty', 'env without a command'))
    }
    const nestedBase = commandBase(args[i]!)
    if (!nestedBase) {
      return combine(
        ...envFindings,
        unknown('unknown:command-path', `nested command "${args[i]}" is not an allowed path`),
      )
    }
    return combine(...envFindings, classifyArgv(nestedBase, args.slice(i + 1), ctx, depth + 1))
  }

  if (base === 'xargs') {
    let i = 0
    while (i < args.length) {
      const arg = args[i]!
      if (arg === '--') {
        i++
        break
      }
      if (!arg.startsWith('-') || arg === '-') break
      if (arg === '-p' || arg === '--interactive') {
        return unknown('unknown:xargs-interactive', 'interactive xargs is not supported')
      }
      if (['-n', '-L', '-P', '-s', '-d', '-E', '-I', '-a', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--delimiter', '--eof', '--replace', '--arg-file', '--process-slot-var'].includes(arg)) {
        i += 2
        continue
      }
      if (isAttachedOption(arg, 'nLPsdEIa')) {
        i++
        continue
      }
      if (['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-x', '--exit', '-o'].includes(arg)) {
        i++
        continue
      }
      return unknown('unknown:xargs-option', `unsupported xargs option ${arg}`)
    }
    if (i >= args.length) return unknown('unknown:xargs-empty', 'xargs without an explicit command')
    const nestedBase = commandBase(args[i]!)
    if (!nestedBase) return unknown('unknown:command-path', `xargs command "${args[i]}" is not an allowed path`)
    return classifyArgv(nestedBase, args.slice(i + 1), ctx, depth + 1)
  }

  if (base === 'command') {
    if (args.length === 0) return unknown('unknown:command-empty', 'command without a target')
    if (args[0] === '-v' || args[0] === '-V') {
      return result('L0', 'L0:command-lookup', 'shell command lookup is read-only')
    }
    let i = 0
    while (i < args.length && args[i] === '-p') i++
    if (args[i] === '--') i++
    if (i >= args.length) return unknown('unknown:command-empty', 'command without a target')
    const nestedBase = commandBase(args[i]!)
    if (!nestedBase) return unknown('unknown:command-path', `nested command "${args[i]}" is not an allowed path`)
    return classifyArgv(nestedBase, args.slice(i + 1), ctx, depth + 1)
  }

  if (base === 'exec') {
    let i = 0
    while (i < args.length && args[i] === '-a') i += 2
    if (args[i] === '--') i++
    if (i >= args.length) return unknown('unknown:exec-empty', 'exec without a command')
    const nestedBase = commandBase(args[i]!)
    if (!nestedBase) return unknown('unknown:command-path', `nested command "${args[i]}" is not an allowed path`)
    return classifyArgv(nestedBase, args.slice(i + 1), ctx, depth + 1)
  }

  if (base === 'time' || base === 'builtin' || base === 'nohup') {
    let i = 0
    while (i < args.length && args[i]!.startsWith('-')) {
      if (args[i] === '--') {
        i++
        break
      }
      i++
    }
    if (i >= args.length) return unknown(`unknown:${base}-empty`, `${base} without a command`)
    const nestedBase = commandBase(args[i]!)
    if (!nestedBase) return unknown('unknown:command-path', `nested command "${args[i]}" is not an allowed path`)
    return classifyArgv(nestedBase, args.slice(i + 1), ctx, depth + 1)
  }

  if (SHELLS.has(base)) {
    const parsed = parseShellScriptArg(args)
    if (parsed.invalid) {
      return unknown('unknown:shell-script', 'shell script files/stdin are not statically classified')
    }
    if (parsed.script === undefined) {
      return unknown('unknown:shell-stdin', 'shell reading commands from stdin is not statically classified')
    }
    return classifyScriptText(parsed.script, ctx, depth + 1)
  }

  if (base === 'find') {
    let i = 0
    let combined: InternalResult = result('L0', 'L0:find', 'find expressions are read-only')
    const safePredicates = new Set([
      '-name', '-iname', '-path', '-ipath', '-regex', '-iregex', '-type', '-maxdepth', '-mindepth',
      '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-size', '-user', '-group', '-uid',
      '-gid', '-perm', '-empty', '-readable', '-writable', '-executable', '-true', '-false', '-print',
      '-print0', '-printf', '-ls', '-depth', '-mount', '-xdev', '-not', '-and', '-or', '-a', '-o',
      '-newer', '-anewer', '-cnewer', '-samefile', '-inum', '-links', '-nouser', '-nogroup', '-follow',
      '-L', '-H', '-P', '-prune', '-quit', '-daystart', '-wholename', '-iwholename', '-lname',
      '-ilname', '-fstype', '-ignore_readdir_race', '-noignore_readdir_race', '(', ')', '!', ',',
    ])
    while (i < args.length) {
      const token = args[i]!
      if (token === '-delete') {
        combined = maxTier(combined, result('L2', 'L2:find-delete', 'find -delete removes files'))
        i++
        continue
      }
      if (token === '-exec' || token === '-execdir' || token === '-ok' || token === '-okdir') {
        let j = i + 1
        while (j < args.length && args[j] !== ';' && args[j] !== '+') j++
        if (j >= args.length) return unknown('unknown:find-exec', 'find -exec without a terminator')
        const nestedArgs = args.slice(i + 1, j)
        if (nestedArgs.length === 0) return unknown('unknown:find-exec', 'find -exec without a command')
        const nestedBase = commandBase(nestedArgs[0]!)
        if (!nestedBase) return unknown('unknown:command-path', `find -exec command "${nestedArgs[0]}" is not an allowed path`)
        const nested = classifyArgv(nestedBase, nestedArgs.slice(1), ctx, depth + 1)
        combined = maxTier(combined, maxTier(result('L1', 'L1:find-exec', 'find -exec runs a command'), nested))
        i = j + 1
        continue
      }
      if (token === '-fprint' || token === '-fprint0' || token === '-fprintf' || token === '-fls') {
        const target = args[i + 1]
        if (!target) {
          return unknown('unknown:find-write', `find ${token} without a destination`)
        }
        let finding: InternalResult
        if (isRelativeTraversalPath(target)) {
          finding = result(
            'L2',
            'L2:relative-traversal',
            `find ${token} to relative path with ".." (${target}) cannot be safely classified`,
          )
        } else if (isBlockDevicePath(target)) {
          finding = result('deny', 'deny:write-block-device', `find ${token} to block device ${target}`)
        } else if (isProtectedWritePath(target) || isRootPath(target)) {
          finding = result('L2', 'L2:protected-path', `find ${token} under protected path ${target}`)
        } else {
          finding = result('L1', 'L1:find-write', 'find write predicate mutates the filesystem')
        }
        combined = maxTier(combined, finding)
        i += token === '-fprintf' ? 3 : 2
        continue
      }
      if (token.startsWith('-')) {
        if (!safePredicates.has(token)) {
          return unknown('unknown:find-option', `unsupported find predicate ${token}`)
        }
        // Predicates taking an argument are left to the loop; the argument is
        // either a path/pattern (safe as data) or another flag (checked).
        i++
        continue
      }
      i++
    }
    return combined
  }

  if (base === 'docker' || base === 'podman') {
    return classifyDocker(base, args, ctx, depth)
  }

  if (base === 'systemctl') {
    return classifySystemctl(args)
  }

  if (base === 'journalctl') {
    const mutating = ['--vacuum-size', '--vacuum-time', '--vacuum-files', '--rotate', '--flush', '--sync', '--relinquish-var', '--smart-relinquish-var', '--setup-keys', '--update-catalog']
    let combined: InternalResult = result('L0', 'L0:journalctl', 'journalctl reads the journal')
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (mutating.some((opt) => isLongOptionPrefix(arg, opt))) {
        combined = maxTier(
          combined,
          result('L1', 'L1:journalctl-mutate', 'journalctl maintenance operation mutates the journal'),
        )
        continue
      }
      if (isLongOptionPrefix(arg, '--cursor-file')) {
        const eq = arg.indexOf('=')
        let target: string | undefined
        if (eq >= 0) {
          target = arg.slice(eq + 1)
        } else {
          target = args[i + 1]
          if (target !== undefined) i++
        }
        if (!target) {
          return unknown(
            'unknown:journalctl-cursor-file',
            'journalctl --cursor-file without a statically known destination',
          )
        }
        if (isRelativeTraversalPath(target)) {
          return result(
            'L2',
            'L2:relative-traversal',
            `journalctl --cursor-file to relative path with ".." (${target}) cannot be safely classified`,
          )
        }
        if (isBlockDevicePath(target)) {
          return result(
            'deny',
            'deny:write-block-device',
            `journalctl --cursor-file to block device ${target}`,
          )
        }
        if (isProtectedWritePath(target) || isRootPath(target)) {
          return result(
            'L2',
            'L2:protected-path',
            `journalctl --cursor-file under protected path ${target}`,
          )
        }
        combined = maxTier(
          combined,
          result('L1', 'L1:journalctl-cursor-file', 'journalctl --cursor-file writes a cursor file'),
        )
      }
    }
    return combined
  }

  if (base === 'service') {
    if (args.includes('--status-all') || args.includes('-s')) {
      return result('L0', 'L0:service-status', 'service status is read-only')
    }
    const operands = nonOptionArgs(args)
    if (operands.length >= 2) {
      const action = operands[1]
      if (action === 'status') return result('L0', 'L0:service-status', 'service status is read-only')
      if (['start', 'stop', 'restart', 'reload', 'force-reload'].includes(action ?? '')) {
        return result('L1', 'L1:service-mutate', `service ${action} is a mutation`)
      }
    }
    return unknown('unknown:service', 'unrecognised service invocation')
  }

  if (base === 'apt' || base === 'apt-get' || base === 'apt-cache') {
    const operands = nonOptionArgs(args)
    const sub = operands[0]
    if (base === 'apt-cache') return result('L0', 'L0:apt-cache', 'apt-cache is read-only')
    if (!sub) return unknown('unknown:apt', 'apt without a subcommand')
    if (['list', 'search', 'show', 'policy', 'depends', 'rdepends', 'showsrc'].includes(sub)) {
      return result('L0', `L0:${base}-${sub}`, `${base} ${sub} is read-only`)
    }
    if (['update', 'upgrade', 'full-upgrade', 'dist-upgrade', 'install', 'remove', 'purge', 'autoremove', 'autoclean', 'clean', 'install', 'reinstall', 'satisfy'].includes(sub)) {
      return result('L1', `L1:${base}-${sub}`, `${base} ${sub} mutates packages`)
    }
    return unknown('unknown:apt', `unrecognised ${base} subcommand ${sub}`)
  }

  if (base === 'dpkg') {
    const operands = nonOptionArgs(args, new Set(['-i', '--install']))
    if (args.some((arg) => ['-i', '--install', '-r', '--remove', '-P', '--purge', '--configure', '--unpack'].includes(arg)) || operands.length > 0) {
      return result('L1', 'L1:dpkg', 'dpkg package operation mutates packages')
    }
    for (const arg of args) {
      if (['-l', '--list', '--get-selections', '--status', '-s', '-L', '-S', '--search', '--print-architecture', '--print-foreign-architectures'].includes(arg)) {
        return result('L0', 'L0:dpkg', 'dpkg query is read-only')
      }
    }
    return unknown('unknown:dpkg', 'unrecognised dpkg invocation')
  }

  if (base === 'ip') {
    return classifyIp(args)
  }

  if (base === 'ss') {
    const mutating = args.some((arg) => arg === '--kill' || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('K')))
    return mutating
      ? result('L1', 'L1:ss-kill', 'ss -K kills sockets')
      : result('L0', 'L0:ss', 'ss shows sockets')
  }

  if (base === 'rg') {
    if (args.some((arg) => arg === '--pre' || arg.startsWith('--pre='))) {
      return unknown('unknown:rg-pre', 'rg --pre executes a preprocessor command')
    }
    return result('L0', 'L0:rg', 'ripgrep search is read-only')
  }

  if (base === 'sort') {
    let combined: InternalResult = result('L0', 'L0:sort', 'sort is read-only')
    const classifyWriteTarget = (
      target: string,
      kind: 'output' | 'temp',
    ): InternalResult => {
      const label = kind === 'output' ? 'output' : 'temporary directory'
      if (isRelativeTraversalPath(target)) {
        return result(
          'L2',
          'L2:relative-traversal',
          `sort ${label} to relative path with ".." (${target}) cannot be safely classified`,
        )
      }
      if (isBlockDevicePath(target)) {
        return result('deny', 'deny:write-block-device', `sort ${label} to block device ${target}`)
      }
      if (isProtectedWritePath(target) || isRootPath(target)) {
        return result('L2', 'L2:protected-path', `sort ${label} under protected path ${target}`)
      }
      return kind === 'output'
        ? result('L1', 'L1:sort-output', 'sort -o writes a file')
        : result('L1', 'L1:sort-temp-dir', 'sort -T creates temporary files')
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--') break
      if (isLongOptionPrefix(arg, '--compress-program')) {
        return combine(
          combined,
          unknown(
            'unknown:sort-compress-program',
            'sort --compress-program executes an external program',
          ),
        )
      }
      let hasOut = false
      let outTarget: string | undefined
      let hasTemp = false
      let tempTarget: string | undefined
      if (isLongOptionPrefix(arg, '--output')) {
        hasOut = true
        const eq = arg.indexOf('=')
        outTarget = eq >= 0 ? arg.slice(eq + 1) : args[i + 1]
      } else if (isLongOptionPrefix(arg, '--temporary-directory')) {
        hasTemp = true
        const eq = arg.indexOf('=')
        tempTarget = eq >= 0 ? arg.slice(eq + 1) : args[i + 1]
      } else if (arg.startsWith('-') && !arg.startsWith('--') && arg !== '-') {
        // Parse short option clusters sequentially. Options taking a value
        // (k, t, S, y) consume the rest of the cluster or the next argument;
        // -o and -T take a destination path.
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j]!
          const rest = arg.slice(j + 1)
          if (ch === 'o') {
            hasOut = true
            outTarget = rest.length > 0 ? rest : args[i + 1]
            break
          }
          if (ch === 'T') {
            hasTemp = true
            tempTarget = rest.length > 0 ? rest : args[i + 1]
            break
          }
          if (ch === 'k' || ch === 't' || ch === 'S') {
            if (rest.length === 0) i++
            break
          }
        }
      }
      if (hasOut) {
        if (!outTarget) {
          return unknown('unknown:sort-output', 'sort -o without a statically known destination')
        }
        combined = maxTier(combined, classifyWriteTarget(outTarget, 'output'))
      }
      if (hasTemp) {
        if (!tempTarget) {
          return unknown(
            'unknown:sort-temp-dir',
            'sort -T without a statically known directory',
          )
        }
        combined = maxTier(combined, classifyWriteTarget(tempTarget, 'temp'))
      }
    }
    return combined
  }

  if (base === 'date') {
    let setting = false
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (isLongOptionPrefix(arg, '--set')) {
        setting = true
        break
      }
      if (['--date', '--reference', '--file'].includes(arg)) {
        i++
        continue
      }
      if (arg.startsWith('--date=') || arg.startsWith('--reference=') || arg.startsWith('--file=')) continue
      if (arg.startsWith('-') && !arg.startsWith('--') && arg !== '-') {
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j]!
          const rest = arg.slice(j + 1)
          if (ch === 's') {
            setting = true
            break
          }
          if (ch === 'I') {
            // Optional attached format (e.g. -Iseconds); not a set.
            break
          }
          if (ch === 'd' || ch === 'r' || ch === 'f') {
            if (rest.length === 0) i++
            break
          }
        }
        if (setting) break
        continue
      }
      if (!arg.startsWith('-') && !arg.startsWith('+')) {
        setting = true
        break
      }
    }
    if (setting) return result('L2', 'L2:date-set', 'setting the system clock is high-risk')
    return result('L0', 'L0:date', 'date display is read-only')
  }

  if (base === 'hostname') {
    const setting = args.some(
      (arg) =>
        !arg.startsWith('-') ||
        isLongOptionPrefix(arg, '--file') ||
        (arg.startsWith('-') &&
          !arg.startsWith('--') &&
          arg !== '-' &&
          arg.slice(1).includes('F')),
    )
    if (setting) return result('L1', 'L1:hostname-set', 'setting the hostname is a mutation')
    return result('L0', 'L0:hostname', 'hostname display is read-only')
  }

  if (base === 'sysctl') {
    const mutate =
      args.some((arg) => arg === '-w' || arg === '--write' || arg === '-p' || arg === '--load' || arg === '--system' || arg.includes('='))
    return mutate
      ? result('L2', 'L2:sysctl-write', 'changing kernel sysctl values is high-risk')
      : result('L0', 'L0:sysctl', 'sysctl read is read-only')
  }

  if (base === 'crontab') {
    if (args.length === 1 && (args[0] === '-l' || args[0] === '--list')) {
      return result('L0', 'L0:crontab-list', 'crontab -l is read-only')
    }
    return result('L2', 'L2:crontab', 'modifying scheduled jobs is high-risk')
  }

  if (base === 'iptables' || base === 'ip6tables' || base === 'iptables-legacy' || base === 'iptables-nft' || base === 'ip6tables-legacy' || base === 'ip6tables-nft' || base === 'nft' || base === 'ufw' || base === 'firewall-cmd') {
    return classifyFirewall(base, args)
  }

  if (base === 'tee') {
    return classifyMutation(base, args, 'tee writes to a file', 'all')
  }

  if (base === 'sed') {
    const inPlace = args.some((arg) => arg === '--in-place' || arg.startsWith('--in-place=') || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('i')))
    if (inPlace) {
      const operands = nonOptionArgs(args, new Set(['-e', '-f', '--expression', '--file']))
      // The first non-option operand is the script unless -e/-f was used.
      const paths = args.some((arg) => arg === '-e' || arg.startsWith('-e') || arg === '--expression' || arg === '-f' || arg === '--file') ? operands : operands.slice(1)
      return classifyMutation('sed', paths, 'sed -i edits files in place', 'all')
    }
    return unknown('unknown:sed', 'sed scripts can execute or write files without -i')
  }

  if (base === 'awk' || base === 'gawk' || base === 'mawk' || base === 'nawk') {
    return unknown('unknown:awk', 'awk programs can execute commands and write files')
  }

  if (base === 'tar') {
    const unsafeLongOptions = [
      '--use-compress-program',
      '--checkpoint-action',
      '--to-command',
      '--rsh-command',
      '--info-script',
      '--new-volume-script',
      '--rmt-command',
    ]
    const hasExecOption = args.some((arg) => {
      if (arg === '--') return false
      if (arg.startsWith('--')) {
        // GNU long options may be abbreviated to any unambiguous prefix;
        // fail closed on any non-empty prefix of an exec-capable option.
        return unsafeLongOptions.some((opt) => isLongOptionPrefix(arg, opt))
      }
      if (arg.startsWith('-') && arg.length > 1) {
        return arg.slice(1).includes('I') || arg.slice(1).includes('F')
      }
      return false
    })
    if (hasExecOption) {
      return unknown('unknown:tar-exec-option', 'tar option can execute an external program')
    }
    const flags = args.filter((arg) => arg.startsWith('-'))
    const hasList = flags.some((flag) => flag === '--list' || (flag.startsWith('-') && !flag.startsWith('--') && flag.slice(1).includes('t')))
    const hasWrite = flags.some((flag) => flag.startsWith('--extract') || flag === '--get' || flag.startsWith('--create') || flag.startsWith('--append') || flag.startsWith('--update') || (flag.startsWith('-') && !flag.startsWith('--') && /[xcrud]/.test(flag.slice(1))))
    if (hasList && !hasWrite) return result('L0', 'L0:tar-list', 'tar listing is read-only')
    if (hasWrite) return classifyMutation('tar', args, 'tar archive operation mutates files', 'all')
    return unknown('unknown:tar', 'unrecognised tar invocation')
  }

  if (base === 'git') {
    return classifyGit(args, ctx)
  }

  if (base === 'kill' || base === 'pkill' || base === 'killall') {
    return result('L1', `L1:${base}`, `${base} signals processes`)
  }

  if (base === 'systemd-run') {
    return result('L2', 'L2:systemd-run', 'systemd-run starts a transient unit')
  }

  if (base === 'rmdir' || base === 'unlink') {
    return result('L2', `L2:${base}`, `${base} removes filesystem entries`)
  }

  if (base === 'rm') {
    return result('L2', 'L2:rm', 'rm removes files')
  }

  if (base === 'dd') {
    return result('L2', 'L2:dd', 'dd writes raw data')
  }

  if (L2_COMMANDS.has(base)) {
    return result('L2', `L2:${base}`, `${base} is a destructive/high-risk operation`)
  }

  if (MUTATION_COMMANDS.has(base)) {
    const mode =
      base === 'cp' || base === 'mv' || base === 'ln' || base === 'install'
        ? 'destination'
        : base === 'chmod' || base === 'chown' || base === 'chgrp'
          ? 'skip-first'
          : 'all'
    return classifyRedirectionTargets(base, args, `${base} mutates the filesystem`, mode, ctx, depth)
  }

  if (SIMPLE_L0.has(base) || ctx.extraL0.has(base)) {
    return result('L0', `L0:${base}`, `${base} is an allowlisted read-only command`)
  }

  return unknown(`unknown:command:${base}`, `command "${base}" is not in the allowlist`)
}

function classifyFirewall(base: string, args: string[]): InternalResult {
  if (base === 'ufw') {
    const operands = nonOptionArgs(args)
    if (operands.length === 0 || operands[0] === 'status' || operands[0] === 'show') {
      return result('L0', 'L0:ufw-status', 'ufw status is read-only')
    }
    return result('L2', 'L2:firewall', `ufw ${operands[0]} changes firewall rules`)
  }
  if (base === 'nft') {
    if (args.includes('list') || args.includes('list-rules')) {
      return result('L0', 'L0:nft-list', 'nft list is read-only')
    }
    return result('L2', 'L2:firewall', 'nft changes firewall rules')
  }
  if (base === 'firewall-cmd') {
    if (args.every((arg) => !arg.startsWith('--') || arg.startsWith('--list') || arg.startsWith('--get') || arg === '--state' || arg === '--permanent' || arg === '--zone' || arg === '--query')) {
      if (args.some((arg) => arg.startsWith('--list') || arg.startsWith('--get') || arg === '--state')) {
        return result('L0', 'L0:firewall-cmd-query', 'firewall-cmd query is read-only')
      }
    }
    return result('L2', 'L2:firewall', 'firewall-cmd changes firewall rules')
  }
  const listing =
    args.some((arg) => ['-L', '--list', '-S', '--list-rules'].includes(arg)) &&
    !args.some((arg) => ['-A', '-I', '-D', '-R', '-F', '-P', '-N', '-X', '-E', '--append', '--insert', '--delete', '--replace', '--flush', '--policy', '--new-chain', '--delete-chain', '--rename-chain'].includes(arg))
  if (listing) return result('L0', `L0:${base}-list`, 'firewall listing is read-only')
  return result('L2', 'L2:firewall', `${base} changes firewall rules`)
}

function classifyIp(args: string[]): InternalResult {
  const withValue = new Set(['-n', '-netns', '-f', '-family', '-l', '-loops', '-rc', '-rcvbuf', '-b', '-batch'])
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (arg === '-n' || arg === '-netns' || arg === '-f' || arg === '-family') {
      return unknown('unknown:ip-namespace', 'ip selecting another netns/family scope is not understood')
    }
    if (withValue.has(arg)) {
      i += 2
      continue
    }
    if (['-4', '-6', '-br', '-brief', '-o', '-oneline', '-j', '-json', '-s', '-statistics', '-d', '-details', '-c', '-color', '-p', '-pretty', '-h', '-human', '-human-readable'].includes(arg)) {
      i++
      continue
    }
    return unknown('unknown:ip-option', `unsupported ip option ${arg}`)
  }
  if (i >= args.length) return result('L0', 'L0:ip', 'ip with no arguments is read-only')
  const object = args[i]!
  i++
  const readObjects = new Set(['addr', 'address', 'a', 'route', 'r', 'ro', 'link', 'l', 'neigh', 'neighbor', 'n', 'maddr', 'mroute', 'rule', 'ru', 'tunnel', 'tun'])
  if (!readObjects.has(object)) return unknown('unknown:ip-object', `unsupported ip object ${object}`)
  const remaining = args.slice(i)
  const action = remaining.find((arg) => !arg.startsWith('-'))
  if (!action || ['show', 'list', 'ls', 'get', 's', 'l'].includes(action)) {
    return result('L0', 'L0:ip', `ip ${object} show is read-only`)
  }
  if (['add', 'del', 'delete', 'change', 'replace', 'set', 'flush', 'append', 'prepend', 'save', 'restore', 'up', 'down'].includes(action)) {
    return result('L1', `L1:ip-${action}`, `ip ${object} ${action} mutates network configuration`)
  }
  return unknown('unknown:ip-action', `unsupported ip action ${action}`)
}

function classifySystemctl(args: string[]): InternalResult {
  const optionsWithValue = new Set(['-t', '--type', '-p', '--property', '-n', '--lines', '-o', '--output', '-H', '--host', '-M', '--machine', '--root', '--image'])
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (arg === '-H' || arg === '--host' || arg === '-M' || arg === '--machine' || arg === '--root' || arg === '--image' || arg.startsWith('--host=') || arg.startsWith('--machine=') || arg.startsWith('--root=') || arg.startsWith('--image=')) {
      return unknown('unknown:systemctl-target', 'systemctl targeting another host/root is not understood')
    }
    if (optionsWithValue.has(arg)) {
      i += 2
      continue
    }
    if (arg.startsWith('--type=') || arg.startsWith('--property=') || arg.startsWith('--lines=') || arg.startsWith('--output=')) {
      i++
      continue
    }
    if (['--user', '--system', '--no-pager', '--no-legend', '--plain', '--full', '--all', '-a', '-l', '--quiet', '-q', '--now', '--force', '-f', '--wait', '--no-block', '--no-wall', '--dry-run', '--show-transaction'].includes(arg)) {
      i++
      continue
    }
    return unknown('unknown:systemctl-option', `unsupported systemctl option ${arg}`)
  }
  const sub = args[i]
  if (!sub) return result('L0', 'L0:systemctl-list', 'systemctl with no arguments lists units')
  const readOnly = new Set(['status', 'show', 'cat', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files', 'list-sockets', 'list-timers', 'list-dependencies', 'list-automounts', 'list-paths', 'list-machines', 'list-jobs', 'get-default', 'help'])
  if (readOnly.has(sub)) return result('L0', 'L0:systemctl-status', `systemctl ${sub} is read-only`)
  const mutation = new Set(['start', 'stop', 'restart', 'reload', 'reload-or-restart', 'try-restart', 'try-reload-or-restart', 'enable', 'disable', 'mask', 'unmask', 'daemon-reload', 'daemon-reexec', 'reset-failed', 'kill', 'clean', 'freeze', 'thaw', 'set-property', 'set-default', 'revert', 'link', 'preset', 'preset-all', 'add-wants', 'add-requires'])
  if (mutation.has(sub)) return result('L1', 'L1:systemctl-mutate', `systemctl ${sub} mutates service state`)
  const destructive = new Set(['poweroff', 'reboot', 'halt', 'kexec', 'soft-reboot', 'suspend', 'hibernate', 'hybrid-sleep', 'suspend-then-hibernate', 'isolate', 'rescue', 'emergency', 'edit'])
  if (destructive.has(sub)) return result('L2', 'L2:systemctl-destructive', `systemctl ${sub} is high-risk`)
  return unknown('unknown:systemctl', `unrecognised systemctl subcommand ${sub}`)
}

function dockerSkipOptions(args: string[], start: number, optionsWithValue: Set<string>, flags: Set<string>): number | { error: string } {
  let i = start
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--') return i + 1
    const eq = arg.indexOf('=')
    if (eq > 0 && optionsWithValue.has(arg.slice(0, eq))) {
      i++
      continue
    }
    if (optionsWithValue.has(arg)) {
      i += 2
      continue
    }
    if (flags.has(arg)) {
      i++
      continue
    }
    if (arg.startsWith('--') && flags.has(arg.slice(0, eq > 0 ? eq : arg.length))) {
      i++
      continue
    }
    return { error: arg }
  }
  return i
}

function classifyDocker(base: string, args: string[], ctx: ClassifyContext, depth: number): InternalResult {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--version' || arg === '-v') return result('L0', `L0:${base}-version`, `${base} version is read-only`)
    if (arg === '--help' || arg === '-h') return result('L0', `L0:${base}-help`, `${base} help is read-only`)
    if (arg === '-H' || arg === '--host' || arg === '--context' || arg === '--config' || arg.startsWith('--host=') || arg.startsWith('--context=') || arg.startsWith('--config=')) {
      return unknown('unknown:docker-target', `${base} targeting another daemon/context is not understood`)
    }
    if (arg === '--log-level' || arg === '-l') {
      i += 2
      continue
    }
    if (arg === '--tls' || arg === '--tlsverify') {
      i++
      continue
    }
    return unknown('unknown:docker-option', `unsupported ${base} option ${arg}`)
  }
  if (i >= args.length) return unknown('unknown:docker', `${base} without a subcommand`)
  let group = ''
  let sub = args[i]!
  i++
  const groups = new Set(['container', 'image', 'compose', 'volume', 'network', 'system', 'builder', 'buildx', 'context'])
  if (groups.has(sub)) {
    group = sub
    if (i >= args.length) return unknown('unknown:docker', `${base} ${group} without a subcommand`)
    sub = args[i]!
    i++
  }
  if (group === 'compose' && sub === 'version') return result('L0', 'L0:docker-compose-version', 'docker compose version is read-only')
  if (group === 'buildx') return unknown('unknown:docker-buildx', 'docker buildx is not allowlisted')

  const l0 = new Map<string, string[]>([
    ['ps', []],
    ['logs', []],
    ['inspect', []],
    ['images', []],
    ['stats', []],
    ['version', []],
    ['info', []],
    ['top', []],
    ['port', []],
    ['diff', []],
    ['history', []],
    ['search', []],
    ['container', ['ls', 'list', 'ps', 'logs', 'inspect', 'top', 'port', 'diff']],
    ['image', ['ls', 'list', 'inspect', 'history']],
    ['network', ['ls', 'list', 'inspect']],
    ['volume', ['ls', 'list', 'inspect']],
    ['system', ['df', 'info']],
    ['compose', ['ps', 'logs', 'config', 'images', 'top', 'ls', 'port']],
    ['context', ['ls', 'show']],
  ])

  const l1 = new Set(['restart', 'stop', 'start', 'kill', 'pause', 'unpause', 'rm', 'rmi', 'pull', 'build', 'tag', 'push', 'create', 'exec', 'cp', 'update', 'rename', 'commit', 'load', 'import', 'export', 'save'])
  const l2 = new Set(['prune', 'run'])
  const subKey = group ? `${group} ${sub}` : sub
  const isL0 =
    l0.get(sub)?.length === 0 ||
    (group !== '' && l0.get(group)?.includes(sub) === true) ||
    (group === '' && l0.get(sub)?.length === 0)
  if (isL0) {
    return result('L0', `L0:${base}-${subKey.split(' ').join('-')}`, `${base} ${subKey} is read-only`)
  }
  if (sub === 'run' || subKey === 'compose run') {
    return result('L2', 'L2:docker-run', `${base} ${subKey} runs an arbitrary container`)
  }
  if (sub === 'prune' || subKey === 'system prune' || subKey === 'image prune' || subKey === 'container prune' || subKey === 'volume prune' || subKey === 'network prune' || subKey === 'builder prune') {
    return result('L2', 'L2:docker-prune', `${base} prune removes data`)
  }
  if (subKey === 'volume rm' || subKey === 'volume delete') {
    return result('L2', 'L2:docker-volume-rm', 'removing a Docker volume destroys data')
  }
  if (sub === 'exec' || subKey === 'container exec' || subKey === 'compose exec') {
    const execOptionsWithValue = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--env-file', '--detach-keys'])
    const execFlags = new Set(['-i', '-t', '-it', '-ti', '-d', '--interactive', '--tty', '--privileged', '--detach', '--rm'])
    const skipped = dockerSkipOptions(args, i, execOptionsWithValue, execFlags)
    if (typeof skipped === 'object') return unknown('unknown:docker-exec-option', `unsupported exec option ${skipped.error}`)
    if (skipped >= args.length) return unknown('unknown:docker-exec', `${base} ${subKey} without a container/service`)
    const commandIndex = skipped + 1
    if (commandIndex >= args.length) return unknown('unknown:docker-exec', `${base} ${subKey} without a command`)
    const nestedBase = commandBase(args[commandIndex]!)
    if (!nestedBase) return unknown('unknown:command-path', `nested command "${args[commandIndex]}" is not an allowed path`)
    const nested = classifyArgv(nestedBase, args.slice(commandIndex + 1), ctx, depth + 1)
    return maxTier(result('L1', `L1:${base}-exec`, `${base} exec runs a command in a container`), nested)
  }
  if (group === 'compose' && sub === 'down' && args.slice(i).some((arg) => arg === '-v' || arg === '--volumes')) {
    return result('L2', 'L2:docker-compose-down-volumes', 'docker compose down -v deletes volumes')
  }
  if (l1.has(sub) || (group === 'compose' && ['up', 'down', 'restart', 'start', 'stop', 'rm', 'build', 'pull', 'create', 'scale', 'cp'].includes(sub)) || (group === 'container' && ['rm', 'restart', 'start', 'stop', 'kill', 'pause', 'unpause', 'create', 'run', 'cp', 'rename', 'update', 'commit'].includes(sub)) || (group === 'image' && ['rm', 'pull', 'build', 'tag', 'push', 'load', 'import', 'save'].includes(sub)) || (group === 'network' && ['create', 'rm', 'connect', 'disconnect'].includes(sub)) || (group === 'volume' && ['create'].includes(sub))) {
    return result('L1', `L1:${base}-${subKey.split(' ').join('-')}`, `${base} ${subKey} mutates Docker state`)
  }
  return unknown('unknown:docker', `unrecognised ${base} subcommand ${subKey}`)
}

function classifyGit(args: string[], ctx: ClassifyContext): InternalResult {
  if (ctx.posture === 'strict') {
    return unknown('unknown:git', 'git commands are not allowlisted on strict profiles')
  }
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--no-pager') {
      i++
      continue
    }
    if (arg === '--version' || arg === '--help') return result('L0', 'L0:git-info', 'git info is read-only')
    return unknown('unknown:git-option', `unsupported git global option ${arg}`)
  }
  const sub = args[i]
  if (!sub) return unknown('unknown:git', 'git without a subcommand')
  const rest = args.slice(i + 1)
  // These commands can execute repository-configured hooks/drivers by
  // default (core.fsmonitor, diff.<driver>.textconv/.command, gpg, ...).
  // Repo-local config and .gitattributes writes are L1/grantable, so an L1
  // grant must not escalate to L0 execution through them.
  const configuredDriverCommands = new Set(['status', 'log', 'diff', 'show', 'ls-files', 'blame'])
  if (configuredDriverCommands.has(sub)) {
    return unknown(
      'unknown:git-driver-exec',
      `git ${sub} can execute repository-configured hooks or diff/textconv drivers`,
    )
  }
  const readOnly = new Set(['rev-parse', 'shortlog', 'cat-file'])
  if (readOnly.has(sub)) {
    const unsafeDriverOptions = ['--ext-diff', '--textconv', '--filters']
    const driverExec = rest.some((arg) =>
      unsafeDriverOptions.some((opt) => isLongOptionPrefix(arg, opt)),
    )
    if (driverExec) {
      return unknown(
        'unknown:git-driver-exec',
        `git ${sub} with --ext-diff/--textconv/--filters can execute an external driver`,
      )
    }
    return result('L0', `L0:git-${sub}`, `git ${sub} is read-only`)
  }
  if (sub === 'remote') {
    if (rest.length === 0 || rest.every((arg) => ['-v', '--verbose', 'show', 'get-url'].includes(arg))) {
      return result('L0', 'L0:git-remote', 'git remote listing is read-only')
    }
    return result('L1', 'L1:git-remote', 'git remote modification is a mutation')
  }
  if (sub === 'branch') {
    const mutating = rest.some((arg) => ['-d', '-D', '-m', '-M', '-c', '-C', '-f', '--delete', '--move', '--copy', '--force', '--set-upstream-to', '-u'].includes(arg))
    const readOnly = rest.length === 0 || rest.every((arg) => ['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '--show-current'].includes(arg))
    if (mutating) return result('L1', 'L1:git-branch', 'git branch modification is a mutation')
    if (readOnly) return result('L0', 'L0:git-branch', 'git branch listing is read-only')
    return unknown('unknown:git-branch', 'unrecognised git branch invocation')
  }
  if (sub === 'tag') {
    if (rest.length === 0 || rest.every((arg) => ['-l', '--list'].includes(arg))) {
      return result('L0', 'L0:git-tag', 'git tag listing is read-only')
    }
    return result('L1', 'L1:git-tag', 'git tag modification is a mutation')
  }
  if (sub === 'config') {
    if (rest.some((arg) => ['--get', '--get-all', '--list', '-l', '--show-origin', '--show-scope'].includes(arg)) || rest.length <= 1) {
      return result('L0', 'L0:git-config-read', 'git config query is read-only')
    }
    return result('L1', 'L1:git-config', 'git config modification is a mutation')
  }
  return unknown('unknown:git-subcommand', `git ${sub} is not allowlisted`)
}

export interface ShellClassifierOptions {
  posture?: ApprovalPosture
  extraL0?: ReadonlySet<string> | Iterable<string>
}

export interface ShellClassifier {
  classify(command: string, opts?: ShellClassifierOptions): Classification
  readonly parser: Parser
}

let wasmReady: Promise<void> | null = null
let bashLanguage: Language | null = null

async function ensureParserRuntime(): Promise<void> {
  if (!wasmReady) {
    wasmReady = (async () => {
      await Parser.init()
      const require = createRequire(import.meta.url)
      const wasmPath = require.resolve('tree-sitter-bash/tree-sitter-bash.wasm')
      bashLanguage = await Language.load(wasmPath)
    })()
  }
  await wasmReady
}

/**
 * Create a reusable tree-sitter-bash classifier. Parsing is synchronous after
 * this resolves; every parse error / missing node / unsupported node returns
 * an `unknown` classification (auto-allowed by default with audit).
 */
export async function createShellClassifier(): Promise<ShellClassifier> {
  await ensureParserRuntime()
  const parser = new Parser()
  if (bashLanguage) parser.setLanguage(bashLanguage)
  else throw new Error('tree-sitter-bash WASM grammar failed to load')

  return {
    parser,
    classify(command: string, opts: ShellClassifierOptions = {}): Classification {
      if (typeof command !== 'string' || command.trim().length === 0) {
        return toPublic(unknown('unknown:empty', 'empty command'))
      }
      if (command.length > MAX_COMMAND_CHARS) {
        return toPublic(unknown('unknown:too-long', `command exceeds ${MAX_COMMAND_CHARS} characters`))
      }
      if (command.includes('\0')) {
        return toPublic(unknown('unknown:nul', 'command contains a NUL byte'))
      }
      let tree: ReturnType<Parser['parse']>
      try {
        tree = parser.parse(command)
      } catch (err) {
        return toPublic(unknown('unknown:parse-error', `shell parser error: ${String(err)}`))
      }
      if (!tree) return toPublic(unknown('unknown:parse-error', 'shell parser returned no tree'))
      try {
        if (tree.rootNode.hasError) {
          return toPublic(unknown('unknown:parse-error', 'tree-sitter-bash reported ERROR/MISSING nodes'))
        }
        const extraL0 = new Set<string>()
        if (opts.extraL0) {
          for (const name of opts.extraL0) extraL0.add(name)
        }
        const ctx: ClassifyContext = {
          posture: opts.posture ?? 'strict',
          extraL0,
          parser,
          depth: 0,
          nodes: 0,
          aborted: false,
        }
        const classified = classifyNode(tree.rootNode, ctx)
        if (ctx.aborted) {
          return toPublic(unknown('unknown:limit', 'shell classifier complexity limit exceeded'))
        }
        return toPublic(classified)
      } catch (err) {
        return toPublic(unknown('unknown:classifier-error', `classifier error: ${String(err)}`))
      } finally {
        tree.delete()
      }
    },
  }
}

/** Exported for unit tests / policy tests that exercise path helpers. */
export const __testing = {
  commandBase,
  decodeWordText,
  classifyScriptText,
  classifyArgv: (command: string, classifier: ShellClassifier, opts?: ShellClassifierOptions): Classification => {
    return classifier.classify(command, opts)
  },
  isInternalDeny,
}
