import {
  ALLOW_ONCE_REACTION,
  APPROVAL_PROMPT_ACTION_LIMIT_CHARS,
  DENY_REACTION,
  DESTRUCTIVE_CONFIRM_REACTION,
  GRANT_REACTION,
  MCP_ARGUMENTS_PROMPT_MAX_CHARS,
  REVOKE_REACTION,
  boundText,
  gateReactionForKey,
  prettyMcpJson,
  type ApprovalGate,
  type ApprovalGateHooks,
  type ApprovalGrant,
  type ApprovalPromptOutcome,
  type ApprovalPromptRequest,
  type Classification,
  type GatePromptAnswer,
} from '@zooid/core'
import type { AgentBinding } from './router.js'
import type { MatrixClient } from './matrix-client.js'

interface MatrixEventLike {
  type?: string
  event_id?: string
  room_id?: string
  sender?: string
  content?: Record<string, unknown> & {
    body?: string
    key?: string
    'm.relates_to'?: {
      rel_type?: string
      event_id?: string
      key?: string
    }
  }
}

interface PendingPrompt {
  request: ApprovalPromptRequest
  resolve: (answer: GatePromptAnswer) => void
  settled: boolean
  roomId: string
  threadRoot: string
  asUserId: string
  eventId: string
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function fenceFor(value: string): string {
  let longest = 0
  for (const match of value.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  return '`'.repeat(Math.max(3, longest + 1))
}

function capAction(value: string): string {
  const limit = APPROVAL_PROMPT_ACTION_LIMIT_CHARS
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n… [truncated: ${value.length - limit} characters omitted; command too long for a Matrix event]`
}

function expiryLabel(epochMs: number): string {
  const iso = new Date(epochMs).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

function grantMinutes(grant: ApprovalGrant): number {
  return Math.max(1, Math.round((grant.expiresAt - grant.createdAt) / 60_000))
}

function grantUntil(grant: ApprovalGrant): string {
  return new Date(grant.expiresAt).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function isMcp(request: ApprovalPromptRequest): boolean {
  return request.kind === 'mcp'
}

function requestTarget(request: ApprovalPromptRequest): string {
  return isMcp(request)
    ? `${request.server ?? '(unknown-server)'}.${request.tool}`
    : `${request.brokerName}.${request.tool}`
}

function mcpArgumentsText(request: ApprovalPromptRequest): string {
  let pretty: string
  try {
    pretty = prettyMcpJson(request.arguments ?? {})
  } catch {
    pretty = JSON.stringify(request.arguments ?? {}, null, 2) ?? '{}'
  }
  return boundText(pretty, MCP_ARGUMENTS_PROMPT_MAX_CHARS)
}

export function formatPromptBlocks(request: ApprovalPromptRequest): {
  body: string
  formattedBody: string
} {
  const expires = expiryLabel(request.expiresAt)

  if (isMcp(request)) {
    const target = requestTarget(request)
    const args = mcpArgumentsText(request)
    const fence = fenceFor(args)
    const argsBlock = `${fence}\n${args}\n${fence}`
    const htmlArgs = `<pre><code>${escapeHtml(args)}</code></pre>`
    const htmlExpires = `Request expires ${escapeHtml(expires)}.`
    if (request.tier === 'L2') {
      const body = [
        `⚠️ DESTRUCTIVE — ${request.agentName} wants to run: ${target}`,
        '',
        'MCP arguments:',
        argsBlock,
        '',
        `🔥 approve this MCP call once · ${DENY_REACTION} deny`,
        `Request expires ${expires}.`,
      ].join('\n')
      const formattedBody = [
        `<p>⚠️ <b>DESTRUCTIVE</b> — <b>${escapeHtml(request.agentName)}</b> wants to run: <b>${escapeHtml(target)}</b></p>`,
        '<p>MCP arguments:</p>',
        htmlArgs,
        `<p>${DESTRUCTIVE_CONFIRM_REACTION} approve this MCP call once · ${DENY_REACTION} deny</p>`,
        `<p>${htmlExpires}</p>`,
      ].join('')
      return { body, formattedBody }
    }
    if (request.tier === 'unknown') {
      const body = [
        `⚠️ Unclassified MCP call — ${request.agentName} wants to run: ${target}`,
        '',
        'MCP arguments:',
        argsBlock,
        '',
        `${ALLOW_ONCE_REACTION} allow once · ${DENY_REACTION} deny`,
        `Request expires ${expires}.`,
      ].join('\n')
      const formattedBody = [
        `<p>⚠️ <b>Unclassified MCP call</b> — <b>${escapeHtml(request.agentName)}</b> wants to run: <b>${escapeHtml(target)}</b></p>`,
        '<p>MCP arguments:</p>',
        htmlArgs,
        `<p>${ALLOW_ONCE_REACTION} allow once · ${DENY_REACTION} deny</p>`,
        `<p>${htmlExpires}</p>`,
      ].join('')
      return { body, formattedBody }
    }
    const minutes = Math.max(1, Math.round(request.grantTtlMs / 60_000))
    const server = request.server ?? 'unknown'
    const body = [
      `🔐 ${request.agentName} wants to run: ${target}`,
      '',
      'MCP arguments:',
      argsBlock,
      '',
      `${ALLOW_ONCE_REACTION} allow once · ${GRANT_REACTION} allow L1 MCP tools on ${server} for ${minutes} min (this thread) · ${DENY_REACTION} deny`,
      `Request expires ${expires}.`,
    ].join('\n')
    const formattedBody = [
      `<p>🔐 <b>${escapeHtml(request.agentName)}</b> wants to run: <b>${escapeHtml(target)}</b></p>`,
      '<p>MCP arguments:</p>',
      htmlArgs,
      `<p>${ALLOW_ONCE_REACTION} allow once · ${GRANT_REACTION} allow L1 MCP tools on <b>${escapeHtml(server)}</b> for ${minutes} min (this thread) · ${DENY_REACTION} deny</p>`,
      `<p>${htmlExpires}</p>`,
    ].join('')
    return { body, formattedBody }
  }

  const tool = `${request.brokerName}.${request.tool}`
  const action = capAction(request.action)
  const fence = fenceFor(action)
  const commandBlock = `${fence}\n${action}\n${fence}`
  const htmlAction = `<pre><code>${escapeHtml(action)}</code></pre>`
  const htmlExpires = `Request expires ${escapeHtml(expires)}.`

  if (request.tier === 'L2') {
    const body = [
      `⚠️ DESTRUCTIVE — ${request.agentName} wants to run ${tool} on ${request.profile}`,
      '',
      commandBlock,
      '',
      `🔥 approve this command once · ${DENY_REACTION} deny`,
      `Request expires ${expires}.`,
    ].join('\n')
    const formattedBody = [
      `<p>⚠️ <b>DESTRUCTIVE</b> — <b>${escapeHtml(request.agentName)}</b> wants to run <b>${escapeHtml(tool)}</b> on <b>${escapeHtml(request.profile ?? '')}</b></p>`,
      htmlAction,
      `<p>${DESTRUCTIVE_CONFIRM_REACTION} approve this command once · ${DENY_REACTION} deny</p>`,
      `<p>${htmlExpires}</p>`,
    ].join('')
    return { body, formattedBody }
  }

  if (request.tier === 'unknown') {
    const body = [
      `⚠️ Unclassified command — ${request.agentName} wants to run ${tool} on ${request.profile}`,
      '',
      commandBlock,
      '',
      `${ALLOW_ONCE_REACTION} allow once · ${DENY_REACTION} deny`,
      `Request expires ${expires}.`,
    ].join('\n')
    const formattedBody = [
      `<p>⚠️ <b>Unclassified command</b> — <b>${escapeHtml(request.agentName)}</b> wants to run <b>${escapeHtml(tool)}</b> on <b>${escapeHtml(request.profile ?? '')}</b></p>`,
      htmlAction,
      `<p>${ALLOW_ONCE_REACTION} allow once · ${DENY_REACTION} deny</p>`,
      `<p>${htmlExpires}</p>`,
    ].join('')
    return { body, formattedBody }
  }

  const minutes = Math.max(1, Math.round(request.grantTtlMs / 60_000))
  const body = [
    `🔐 ${request.agentName} wants to run ${tool} on ${request.profile}`,
    '',
    commandBlock,
    '',
    `${ALLOW_ONCE_REACTION} allow once · ${GRANT_REACTION} allow L1 mutations on ${request.profile} for ${minutes} min (this thread) · ${DENY_REACTION} deny`,
    `Request expires ${expires}.`,
  ].join('\n')
  const formattedBody = [
    `<p>🔐 <b>${escapeHtml(request.agentName)}</b> wants to run <b>${escapeHtml(tool)}</b> on <b>${escapeHtml(request.profile ?? '')}</b></p>`,
    htmlAction,
    `<p>${ALLOW_ONCE_REACTION} allow once · ${GRANT_REACTION} allow L1 mutations on <b>${escapeHtml(request.profile ?? '')}</b> for ${minutes} min (this thread) · ${DENY_REACTION} deny</p>`,
    `<p>${htmlExpires}</p>`,
  ].join('')
  return { body, formattedBody }
}

export function outcomeText(outcome: ApprovalPromptOutcome): string {
  const { request } = outcome
  const target = requestTarget(request)
  if (isMcp(request)) {
    const server = request.server ?? 'unknown'
    if (outcome.outcome === 'timeout') {
      return `⌛ Approval timed out — denied: ${target} on MCP server ${server}.`
    }
    if (outcome.outcome === 'deny') {
      return `❌ Denied — ${target} on MCP server ${server}.`
    }
    const args = mcpArgumentsText(request)
    const fence = fenceFor(args)
    const prefix = request.tier === 'L2' ? '🔥 Approved once' : '✅ Approved once'
    return `${prefix} — ${target} on MCP server ${server}.\n\n${fence}\n${args}\n${fence}`
  }
  const tool = `${request.brokerName}.${request.tool}`
  if (outcome.outcome === 'timeout') {
    return `⌛ Approval timed out — denied: ${tool} on ${request.profile}.`
  }
  if (outcome.outcome === 'deny') {
    return `❌ Denied — ${tool} on ${request.profile}.`
  }
  const fence = fenceFor(request.action)
  if (request.tier === 'L2') {
    return `🔥 Approved once — ${tool} on ${request.profile}\n\n${fence}\n${capAction(request.action)}\n${fence}`
  }
  return `✅ Approved once — ${tool} on ${request.profile}.`
}

export function grantReceiptText(grant: ApprovalGrant): string {
  const minutes = grantMinutes(grant)
  if (grant.kind === 'mcp') {
    const server = grant.server ?? grant.profile
    return [
      `🟢 Granted: L1 MCP tools on ${server} for ${grant.agentName} in this thread for ${minutes} min (until ${grantUntil(grant)}).`,
      `React ${REVOKE_REACTION} or reply \`revoke\` to end. Grant ${grant.id.slice(0, 8)}.`,
    ].join('\n')
  }
  return [
    `🟢 Granted: L1 mutations on ${grant.profile} for ${grant.agentName} in this thread for ${minutes} min (until ${grantUntil(grant)}).`,
    `React ${REVOKE_REACTION} or reply \`revoke\` to end. Grant ${grant.id.slice(0, 8)}.`,
  ].join('\n')
}

export function grantRevokedText(grant: ApprovalGrant): string {
  if (grant.kind === 'mcp') {
    const server = grant.server ?? grant.profile
    return `🛑 Revoked: L1 MCP tools on ${server} for ${grant.agentName} (grant ${grant.id.slice(0, 8)}).`
  }
  return `🛑 Revoked: L1 mutations on ${grant.profile} for ${grant.agentName} (grant ${grant.id.slice(0, 8)}).`
}

export function hardDenyText(request: ApprovalPromptRequest, classification: Classification): string {
  const target = requestTarget(request)
  if (isMcp(request)) {
    const server = request.server ?? 'unknown'
    const args = mcpArgumentsText(request)
    const fence = fenceFor(args)
    return [
      `⛔ Denied by policy (${classification.rule}): ${target} on MCP server ${server}`,
      '',
      `${fence}\n${args}\n${fence}`,
      '',
      classification.reason,
    ].join('\n')
  }
  const fence = fenceFor(request.action)
  return [
    `⛔ Denied by policy (${classification.rule}): ${target} on ${request.profile}`,
    '',
    `${fence}\n${capAction(request.action)}\n${fence}`,
    '',
    classification.reason,
  ].join('\n')
}

export interface MatrixApprovalGateControllerOptions {
  client: MatrixClient
  bindings: AgentBinding[]
  gate: ApprovalGate
}

/**
 * Matrix transport half of the daemon-side approval gate: posts prompts /
 * receipts / outcomes in the session thread, accepts only the owner's
 * reactions (or a `revoke` reply), and resolves pending prompts. The gate's
 * policy, grants and audit live in `@zooid/core`.
 */
export class MatrixApprovalGateController {
  private readonly client: MatrixClient
  private readonly bindings: AgentBinding[]
  private readonly gate: ApprovalGate
  private readonly pending = new Map<string, PendingPrompt>()
  private readonly promptByEvent = new Map<string, string>()

  constructor(opts: MatrixApprovalGateControllerOptions) {
    this.client = opts.client
    this.bindings = opts.bindings
    this.gate = opts.gate
  }

  attach(): void {
    this.gate.attachHooks(this.hooks())
  }

  private bindingFor(agentName: string): AgentBinding | undefined {
    return this.bindings.find((binding) => binding.name === agentName)
  }

  private hooks(): ApprovalGateHooks {
    return {
      prompt: (request) => this.prompt(request),
      cancelPrompt: (requestId) => this.cancelPrompt(requestId),
      postOutcome: (outcome) => this.postOutcome(outcome),
      postGrantReceipt: (grant) => this.postGrantReceipt(grant),
      postGrantRevoked: (grant) => this.postGrantRevoked(grant),
      postHardDeny: (request, classification) => this.postHardDeny(request, classification),
    }
  }

  private async sendInThread(
    agentName: string,
    roomId: string,
    threadRoot: string,
    content: { msgtype: string; body: string; [k: string]: unknown },
  ): Promise<string | undefined> {
    const binding = this.bindingFor(agentName)
    if (!binding) return undefined
    const { event_id } = await this.client.sendMessage({
      roomId,
      asUserId: binding.userId,
      threadRoot,
      content,
    })
    return event_id
  }

  private prompt(request: ApprovalPromptRequest): Promise<GatePromptAnswer> {
    const binding = this.bindingFor(request.agentName)
    if (!binding) {
      return Promise.reject(new Error(`no Matrix binding for agent ${request.agentName}`))
    }
    let resolve!: (answer: GatePromptAnswer) => void
    const promise = new Promise<GatePromptAnswer>((r) => {
      resolve = r
    })
    const { body, formattedBody } = formatPromptBlocks(request)
    const sendPrompt = async (): Promise<string> => {
      const { event_id } = await this.client.sendMessage({
        roomId: request.roomId,
        asUserId: binding.userId,
        threadRoot: request.threadRoot,
        content: {
          msgtype: 'm.text',
          body,
          format: 'org.matrix.custom.html',
          formatted_body: formattedBody,
        },
      })
      return event_id as string
    }
    // Registration happens after sendMessage resolves because we need the
    // prompt event id; Matrix cannot deliver a reaction before the event
    // exists. A rejected send rejects the prompt and the gate fails closed.
    return sendPrompt().then(async (eventId) => {
      const pending: PendingPrompt = {
        request,
        resolve,
        settled: false,
        roomId: request.roomId,
        threadRoot: request.threadRoot,
        asUserId: binding.userId,
        eventId,
      }
      this.pending.set(request.id, pending)
      this.promptByEvent.set(eventId, request.id)
      const keys =
        request.tier === 'L1'
          ? [ALLOW_ONCE_REACTION, GRANT_REACTION, DENY_REACTION]
          : request.tier === 'L2'
            ? [DESTRUCTIVE_CONFIRM_REACTION, DENY_REACTION]
            : [ALLOW_ONCE_REACTION, DENY_REACTION]
      await Promise.all(
        keys.map((key, index) =>
          this.client
            .sendCustomEvent({
              roomId: request.roomId,
              asUserId: binding.userId,
              eventType: 'm.reaction',
              content: {
                'm.relates_to': {
                  rel_type: 'm.annotation',
                  event_id: eventId,
                  key,
                },
              },
              txnId: `approval-gate-seed-${request.id}-${index}`,
            })
            .catch((err) => console.warn('[matrix] approval-gate seed reaction failed:', err)),
        ),
      )
      return promise
    })
  }

  private cancelPrompt(requestId: string): void {
    const pending = this.pending.get(requestId)
    if (!pending) return
    this.settle(pending, 'timeout')
  }

  private settle(pending: PendingPrompt, answer: GatePromptAnswer): void {
    if (pending.settled) return
    pending.settled = true
    this.pending.delete(pending.request.id)
    this.promptByEvent.delete(pending.eventId)
    pending.resolve(answer)
  }

  private async postOutcome(outcome: ApprovalPromptOutcome): Promise<void> {
    const { request } = outcome
    await this.sendInThread(request.agentName, request.roomId, request.threadRoot, {
      msgtype: 'm.text',
      body: outcomeText(outcome),
    }).catch((err) => console.warn('[matrix] approval-gate outcome send failed:', err))
  }

  private async postGrantReceipt(grant: ApprovalGrant): Promise<string | undefined> {
    return this.sendInThread(grant.agentName, grant.roomId, grant.threadRoot, {
      msgtype: 'm.text',
      body: grantReceiptText(grant),
    }).catch((err) => {
      console.warn('[matrix] approval-gate grant receipt send failed:', err)
      return undefined
    })
  }

  private async postGrantRevoked(grant: ApprovalGrant): Promise<void> {
    await this.sendInThread(grant.agentName, grant.roomId, grant.threadRoot, {
      msgtype: 'm.text',
      body: grantRevokedText(grant),
    }).catch((err) => console.warn('[matrix] approval-gate grant revoked send failed:', err))
  }

  private async postHardDeny(
    request: ApprovalPromptRequest,
    classification: Classification,
  ): Promise<void> {
    await this.sendInThread(request.agentName, request.roomId, request.threadRoot, {
      msgtype: 'm.text',
      body: hardDenyText(request, classification),
    }).catch((err) => console.warn('[matrix] approval-gate hard-deny send failed:', err))
  }

  async handleReaction(evt: MatrixEventLike): Promise<boolean> {
    if (evt.type !== 'm.reaction') return false
    if (!this.gate.isOwner(evt.sender)) return false
    const rel = evt.content?.['m.relates_to']
    if (!rel || rel.rel_type !== 'm.annotation' || !rel.event_id) return false
    const reaction = gateReactionForKey(evt.content?.key ?? rel.key)
    if (!reaction) return false
    const target = rel.event_id
    const requestId = this.promptByEvent.get(target)
    if (requestId) {
      const pending = this.pending.get(requestId)
      if (!pending || pending.settled) return true
      let answer: GatePromptAnswer | undefined
      if (pending.request.tier === 'L1') {
        if (reaction === 'allow-once') answer = 'allow-once'
        else if (reaction === 'grant') answer = 'grant'
        else if (reaction === 'deny') answer = 'deny'
      } else if (pending.request.tier === 'L2') {
        if (reaction === 'confirm-destructive') answer = 'allow-once'
        else if (reaction === 'deny') answer = 'deny'
      } else if (pending.request.tier === 'unknown') {
        if (reaction === 'allow-once') answer = 'allow-once'
        else if (reaction === 'deny') answer = 'deny'
      }
      if (answer) this.settle(pending, answer)
      // Any reaction on our pending prompt is consumed even if it is not one
      // of the offered answers (e.g. 👍 on a destructive prompt does not allow).
      return true
    }
    if (reaction === 'revoke') {
      return this.gate.revokeGrantByReceipt(target, evt.sender!)
    }
    return false
  }

  async handleMessage(evt: MatrixEventLike): Promise<boolean> {
    if (evt.type !== 'm.room.message') return false
    if (!this.gate.isOwner(evt.sender)) return false
    const body = typeof evt.content?.body === 'string' ? evt.content.body.trim() : ''
    if (body.toLowerCase() !== 'revoke') return false
    const rel = evt.content?.['m.relates_to']
    const threadRoot =
      rel?.rel_type === 'm.thread' && rel.event_id ? rel.event_id : undefined
    if (!threadRoot || !evt.room_id) return false
    const revoked = await this.gate.revokeGrantsInThread(evt.room_id, threadRoot, evt.sender!)
    if (revoked.length > 0) return true
    const responder =
      this.bindings.find((binding) => binding.rooms.some((room) => room.alias === evt.room_id)) ??
      this.bindings[0]
    if (responder) {
      await this.client
        .sendMessage({
          roomId: evt.room_id,
          asUserId: responder.userId,
          threadRoot,
          content: {
            msgtype: 'm.text',
            body: 'No active approval grant in this thread.',
          },
        })
        .catch((err) => console.warn('[matrix] approval-gate revoke notice failed:', err))
    }
    return true
  }
}
