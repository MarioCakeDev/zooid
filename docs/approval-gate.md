# Daemon-side SSH approval gate (Phase 1)

This document describes the security gate added to the Zooid daemon for Phase 1
(SSH capability). Other MCP credentials/tools move behind the same gate in
Phase 2.

## Why the gate is outside the agent

The agent container has no SSH keys, no SSH profile config and no authority to
grant itself permissions. The approval gate and its policy/classifier/grant
store live in the zooid daemon (and its config lives in `zooid.yaml`, owned by
infra, not in an agent-writable workspace). The remote `ssh-broker` service
holds the SSH keys and asks the daemon before every host action.

- Agent → broker: remote MCP endpoint injected per ACP session by the daemon
  only for agents explicitly listed in `approvals.broker_agents`, authenticated
  with a per-session opaque bearer token (`Authorization` header) minted by the
  daemon and bound to `(agent, room, thread, sessionKey)`. Agents not on the
  allowlist get no broker MCP server and no session token.
- Broker → daemon: internal HTTP API authenticated with the broker **service**
  credential (`APPROVAL_GATE_SERVICE_TOKEN`) plus the agent's session token.
- Only Matrix users in `approvals.owners` (or `transports.matrix.admins` when
  owners is unset) can resolve prompts or revoke grants. Agents/broker service
  credentials cannot approve anything; there is no resolve endpoint on the
  internal API.
- Fail closed: unknown/expired/revoked session token, missing/incorrect service
  credential, classifier error, Matrix prompt failure, timeout, gate
  unreachable, malformed decision — every path denies.
- The broker receives the exact command string from the agent, sends that
  exact string to the gate, and executes that exact string only after
  `decision: "allow"`. The broker forwards the session token; it cannot supply
  a different room/thread/owner.

## Risk tiers and decisions (`packages/core/src/shell-classifier.ts`)

Parsing is real `tree-sitter-bash` (via `web-tree-sitter` WASM). Any parse
error, `ERROR`/`MISSING` node, unsupported shell construct, dynamic command
name, unsupported expansion/variable in a command, command substitution whose
result cannot be statically understood, or heredoc that is not a plain shell
script **fails closed to `unknown`**. The classifier handles the full shell
surface recursively: programs/lists/pipelines, `&&`/`||`/`;`, subshells and
brace groups, command substitutions and backticks, `sh -c` nested scripts,
here-docs fed to shells, quoting/backslash escapes, env prefixes, `sudo`/
`doas`, `env`, `xargs`, `find -exec`/`-delete`/write predicates, `docker exec`
nested commands, redirections (any file write is at least L1; protected paths
L2; block devices hard-denied), and per-command safe allowlists.

| Tier | Examples | Gate decision |
|---|---|---|
| **L0** read-only | `id -u`, `ls`, `cat`, `grep`, `df`, `uptime`, `ps`, `ss`, `docker ps/logs/inspect`, `docker compose ps/logs`, `systemctl status`, `journalctl`, `find` with safe predicates | auto-allow; **no Matrix prompt**; audit log only |
| **L1** mutation | `systemctl restart`, `docker restart`, `docker compose up`, `apt upgrade`, `docker exec` (nested command still classified), file writes outside protected paths, sftp uploads, signal/kill | Matrix prompt in session thread: 👍 allow once · 🔁 create bounded L1 grant (15 min default) · 👎 deny |
| **L2** destructive/high-risk | `rm`, `dd` (non-block-device), `shutdown`/`reboot`, firewall changes, writes under `/etc`/`/boot`/`/sys`, `authorized_keys`/`sudoers`, `docker run`, `docker prune`, `find -delete`, etc. | Matrix prompt with distinct 🔥 approve once · 👎 deny; **never** covered by a grant |
| **unknown** | parse errors, dynamic constructs, unparseable command, unrecognised command/flags, `eval`, variables, control flow/function definitions, arbitrary interpreters | Matrix prompt labelled “Unclassified command”: 👍 allow once · 👎 deny; no reusable broad grant |
| **hard deny** | `rm -rf /` (and recursive root variants), `dd` to block device, `mkfs`/`mke2fs`, fork bomb, direct write redirect to block device | auto-reject with a policy statement in the thread; **no prompt** |

`destructive-command` is always L2 (one-shot 🔥) even for a harmless-looking
string; `read-command` refuses any command the classifier does not place in L0
without prompting.

### Owner prompt UX

Prompts are posted as `m.text` in the session thread (with formatted HTML)
showing the agent, exact tool namespace (`ssh.<tool>`), profile, full exact
command/action, tier, reaction legend and expiry time. Reactions are seeded on
the prompt by the agent user. Only the configured owner MXID can resolve:
reaction keys are normalized for Element/mobile variation selectors/ZWJ/skin
tones. Wrong-emoji reactions on a pending prompt are consumed and do not
resolve it (e.g. 👍 on an L2 prompt is ignored).

- L1: 👍 = allow once; 🔁 = allow now **and** create a grant scoped to
  `(room, thread, agent, profile)` at L1 only, TTL `grant_ttl_seconds`
  (default 900 s / 15 min). One active grant per scope (a new one replaces the
  old). Receipt posted in-thread with expiry; grant is in-memory only.
- Grant revoke: react 🛑 on the receipt **or** reply `revoke` in the thread
  (owner only). Revoked/expired grants are gone; the next L1 call prompts again.
- L2: 🔥 = allow once (outcome notice quotes exact command); 👎 = deny.
- Unknown: 👍 = allow once; 👎 = deny.
- L0: no Matrix prompt/outcome; structured audit line only.
- Timeout (`prompt_timeout_seconds`, default 120 s): deny fail-closed, pending
  prompt cleaned up, timeout notice posted.

## Configuration

```yaml
approvals:
  owners: ["@mario:mariocake.de"] # fallback: transports.matrix.admins
  broker_url: http://ssh-broker.coolify.lan/mcp # or env SSH_BROKER_MCP_URL
  broker_name: ssh
  broker_agents: [infra, infra-local] # default: [] (no agent gets the broker)
  grant_ttl_seconds: 900
  prompt_timeout_seconds: 120
  profiles:
    oracle: { posture: strict }
    coolify: { posture: strict }
    pve: { posture: strict }
    maripop: { posture: permissive } # wider L0 (e.g. git read-only)
  agents:
    infra: { posture: strict, extra_l0: [custom-read] }
```

Daemon env:

- `APPROVAL_GATE_SERVICE_TOKEN` (≥16 chars; shared with broker; if missing the
  internal API is not started and broker calls fail closed).
- `APPROVAL_GATE_PORT` (default `9100`), `APPROVAL_GATE_HOST` (default `0.0.0.0`).
- `SSH_BROKER_MCP_URL` optional override for `approvals.broker_url`.

`approvals` is optional; without it the gate, API and broker MCP injection are
disabled (existing behaviour unchanged). With `approvals` present and a matrix
transport, the daemon starts the internal API and injects the remote HTTP MCP
server only into the ACP `session/new`/`loadSession`/`resumeSession`
`mcpServers` of agents listed in `approvals.broker_agents`; those agents get a
per-session token minted and revoked when the ACP session ends. All other
agents get no broker server, no token and no broker tools.

`broker_agents` is a strict allowlist and defaults to `[]`: if it is absent or
empty, no agent receives the broker injection, so a missing field or config
typo cannot widen SSH access. Entries must be unique names of matrix-bound
agents declared in `agents`; unknown names, duplicates and non-matrix agents
are rejected at config load. Approval policy, grants and session-token
behaviour for allowlisted agents are unchanged. `prompt_timeout_seconds` must
be shorter than the broker's `APPROVAL_GATE_TIMEOUT_MS`.

## Internal approval API contract

`POST $APPROVAL_GATE_URL/v1/approvals/authorize`

- Auth: `Authorization: Bearer $APPROVAL_GATE_SERVICE_TOKEN` (constant-time
  digest compare; 401 otherwise).
- Body JSON (max 256 KiB): `session_token` (required), `tool` (required),
  `profile` (required), optional `command`, `remote_path`, `bytes`, `sha256`,
  `overwrite`, `mode`, `session_name`, `session_type`, `request_id`. Wrong
  types/missing required fields return a deny (`INVALID_REQUEST`).
- Response (HTTP 200) `GateDecision`:
  `{ decision: 'allow'|'deny', code, reason, tier?, rule?, classification?,
  grant_id?, grant_expires_at?, request_id }`.
- `GET /healthz` returns `{status:'ok', service:'approval-gate'}` (no secrets).
- Any non-200/JSON error is treated by the broker as deny. There is no API to
  approve or revoke; only owner Matrix reactions/replies do that. Session tokens
  are opaque random 32-byte values stored in memory with a 24 h TTL, revoked on
  ACP session end; daemon restart invalidates all tokens and grants.

## Audit (Loki)

Every decision emits one JSON line to daemon stdout (collected by the existing
Alloy/Loki pipeline):

```json
{"event":"approval.audit","ts":"...","request_id":"...","decision":"allow","code":"ALLOWED","source":"l0|grant|prompt|hard-deny|timeout|fail-closed","tier":"L0|L1|L2|unknown","rule":"...","reason":"...","tool":"run-command","profile":"coolify","agent":"infra","room_id":"!...","thread_root":"$...","command":"...","command_sha256":"...","action":"...","grant_id":"...","grant_expires_at":"...","duration_ms":1}
```

Grant creation/revocation emits `{"event":"approval.grant", ...}`. Session
tokens are never logged. Query example:
`{container=~".*zooid.*"} | json | event="approval.audit"`.

## Tests

- `packages/core/src/shell-classifier.test.ts` — 170+ AST classifier cases:
  L0/L1/L2/unknown/hard-deny, pipelines, lists, subshells, command substitution,
  backticks, redirections, heredocs, nested `sh -c`/`bash <<EOF`, quoting and
  escapes, env prefixes, sudo, xargs, find predicates, docker exec/run,
  variables/dynamic constructs, parse errors, permissive/strict posture,
  extra_l0, fork bomb, block-device writes.
- `packages/core/src/approval-policy.test.ts`, `approval-grants.test.ts`,
  `approval-gate.test.ts` — policy postures, grant scope/TTL/replacement/revoke,
  session tokens, gate allow/deny/timeout/unknown/hard-deny/invalid request
  paths, audit records.
- `packages/transport-matrix/src/approval-gate-matrix.test.ts` — prompt content,
  seeded reactions, owner-only reactions/replies, L1 👍/🔁 receipt/🛑/revoke,
  L2 🔥/👎 (👍 ignored), unknown, hard-deny.
- `packages/cli/src/daemon/approval-api.test.ts`,
  `packages/cli/src/build-registry.approvals.test.ts`,
  `packages/acp-client/src/acp-client.extra-mcp.test.ts` — API auth/contract,
  allowlisted-only session-token MCP injection (absent/empty list injects
  nothing; non-allowlisted matrix agents get no token/server), revocation on
  session end; `packages/core/src/config.approvals.test.ts` covers
  `broker_agents` parsing, defaults and validation (unknown/duplicate/
  non-matrix).
