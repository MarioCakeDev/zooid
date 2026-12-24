# Daemon-side approval gate (SSH Phase 1 + MCP Phase 2)

This document describes the security gate in the Zooid daemon. Phase 1 moved
SSH behind `ssh-broker`; Phase 2 moves the other MCP servers (Coolify,
Home Assistant, TrueNAS, Pocket ID, Homelable, GitHub, CrowdSec) behind
`mcp-broker` using the same trusted-broker + daemon-gate pattern.

## Why the gate is outside the agent

Agent containers hold no SSH keys, no MCP credentials and no authority to grant
themselves permissions. The approval gate, policy/classifier and grant store
live in the zooid daemon (their config lives in `zooid.yaml`, owned by infra,
not in an agent-writable workspace). The remote `ssh-broker` and `mcp-broker`
services hold the upstream credentials and ask the daemon before every action.

- Agent → broker: remote MCP endpoints are injected per ACP session by the daemon
  only for agents explicitly listed in `approvals.broker_agents` (SSH) or
  `approvals.mcp.agents` (per-server MCP allowlist), authenticated with a
  per-session opaque bearer token (`Authorization` header) minted by the daemon
  and bound to `(agent, room, thread, sessionKey)`. Agents not on an allowlist
  get no broker MCP server and no session token for it.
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

## MCP risk policy (Phase 2, `packages/core/src/mcp-policy.ts`)

MCP calls are classified from an **explicit per-server table** of reviewed tool
names (plus explicit `action` enums for action-multiplexed tools). There are no
broad regexes: a mutation can only become L0 by being listed. Unknown servers or
tools, missing/unlisted actions, and `reveal: true` credential-read flags fail
closed to an **unclassified one-shot prompt** (👍 allow once / 👎 deny, never a
grant). Malformed/unparseable argument objects and oversized arguments are
**denied** (`INVALID_ARGUMENTS` / `ARGUMENTS_TOO_LONG`) before prompting, so
the owner never approves hidden arguments.

| Tier | Meaning | Examples (curated) | Gate decision |
|---|---|---|---|
| **L0** | explicit read-only allowlist | `coolify.list_applications`, `get_infrastructure_overview`, `diagnose_app`; `ha.homeassistant__GetLiveContext`, `llm__GetDateTime`; `truenas.list_pools`, `get_app_config`; `pocketid.user_list`, `oidc_client_get`; `homelable.list_node_summaries`, `search_documentation`; `github.get_me`, `list_pull_requests`, `search_code`; `crowdsec.crowdsec_alerts` | auto-allow + audit only, no prompt |
| **L1** | explicit reversible mutation | `coolify.application` action `update`/`create_*`, `deploy`, `control` start/restart; `ha.light__HassLightSet`, `intent__HassTurnOn`; `truenas.update_dataset`, `create_snapshot`; `pocketid.user_update`, `oidc_client_update`; `homelable.update_node`, `create_document`; `github.create_pull_request`, `add_issue_comment`; `crowdsec_add_decision` | Matrix prompt: 👍 once · 🔁 L1 grant (15 min) · 👎 deny |
| **L2** | explicit destructive/high-impact | `coolify.application.delete`, `control.stop`, `service.delete`/`stop_application`, `stop_all_apps`, `scheduled_tasks.run_once`, `hetzner.create_server`; `ha.cover__HassOpenCover`, `lock__HassUnlock`; `truenas.delete_dataset`, `stop_app`, `rollback_snapshot`; `pocketid.user_delete`; `homelable.delete_node`; `github.delete_file`, `merge_pull_request`; `crowdsec_delete_decision` | Matrix prompt with 🔥 approve once · 👎 deny; never grant-covered |
| **deny** | hard-deny list | `coolify.system` action `disable_api` | auto-reject + hard-deny statement, no prompt |
| **unknown** | not explicitly listed / missing or unlisted action / reveal flag | any unreviewed tool/action or `reveal: true` read | one-shot 👍/👎 prompt, no grant |

MCP Matrix prompts show the exact `server.tool` target in the header (e.g.
`🔐 infra wants to run: coolify.application`), then the pretty-printed JSON
arguments in a code block. Allow-once outcomes and hard-deny statements include
the bounded arguments; deny/timeout outcomes name `server.tool` and the MCP
server (without echoing arguments), and grant receipts/revokes name the server
and grant id. L1 grants are scoped to `(room, thread, agent, server)` (not
tool), TTL 15 min default, and are isolated from SSH grants even when a profile
and server share a name. L2 and unknown calls are always one-shot.

Argument bounds: compact canonical JSON must be ≤ 32 KiB and pretty-printed
display ≤ 16,000 characters; larger calls are denied `ARGUMENTS_TOO_LONG`
before prompting so the owner never approves hidden arguments. Audit records
store `args` bounded to 4 KiB with an explicit truncation marker plus the full
`args_sha256` of canonical JSON. Tool names are passed through unchanged, so
OpenCode tool names remain `<server>_<tool>` (one remote MCP spec per server
name, e.g. `coolify`, `ha`, `github`).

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
  mcp: # optional; absent/empty disables MCP broker injection
    broker_url: http://mcp-broker.coolify.lan # or env MCP_BROKER_URL
    agents:
      infra: [coolify, ha, truenas, pocketid, homelable, crowdsec]
      infra-local: [coolify, ha, truenas, pocketid, homelable, crowdsec]
      dev: [coolify, github]
      smarthome: [ha]
      reviewer: [github]
      brief: [github]
      teacher: [github]
```

`approvals.mcp` is optional and defaults to absent/empty (no MCP broker
injection). `mcp.broker_url` is a base URL (http/https, no userinfo/query/
fragment); the daemon injects one remote HTTP MCP server per allowlisted server
name at `<broker_url>/mcp/<server>` with the same per-session bearer token.
`mcp.agents` is a strict mapping of declared matrix-bound agent names to
non-empty, duplicate-free lists of MCP server names (pattern
`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`); unknown keys/fields, unknown agents,
non-matrix agents, duplicates and empty lists fail config load. `MCP_BROKER_URL`
optionally overrides `approvals.mcp.broker_url`; if agents are configured but
no URL is available at startup, the daemon fails closed with a startup error.
This example mirrors the current per-agent configs (dev also has GitHub; teacher
is included per owner mapping even though its local file currently has no MCP
block).

Daemon env:

- `APPROVAL_GATE_SERVICE_TOKEN` (≥16 chars; shared with broker; if missing the
  internal API is not started and broker calls fail closed).
- `APPROVAL_GATE_PORT` (default `9100`), `APPROVAL_GATE_HOST` (default `0.0.0.0`).
- `SSH_BROKER_MCP_URL` optional override for `approvals.broker_url`.
- `MCP_BROKER_URL` optional override for `approvals.mcp.broker_url`.

`approvals` is optional; without it the gate, API and broker MCP injection are
disabled (existing behaviour unchanged). With `approvals` present and a matrix
transport, the daemon starts the internal API and injects the remote HTTP SSH
server for agents in `approvals.broker_agents` and one remote HTTP MCP server
per server name in `approvals.mcp.agents[agent]`. All injected specs for a
session share one per-session token, minted when the ACP session is created and
revoked when it ends. Agents absent from both allowlists get no broker server,
no token and no broker tools. If an agent is on both allowlists, its session
receives both the SSH spec and all its MCP server specs.

`broker_agents` is a strict allowlist and defaults to `[]`: if it is absent or
empty, no agent receives the broker injection, so a missing field or config
typo cannot widen SSH access. Entries must be unique names of matrix-bound
agents declared in `agents`; unknown names, duplicates and non-matrix agents
are rejected at config load. Approval policy, grants and session-token
behaviour for allowlisted agents are unchanged. `prompt_timeout_seconds` must
be shorter than the broker's `APPROVAL_GATE_TIMEOUT_MS`.

## Internal approval API contract

`POST $APPROVAL_GATE_URL/v1/approvals/authorize`

- Auth header: `Authorization` with the shared service credential in the Bearer scheme (constant-time digest compare; 401 otherwise).
- SSH Phase 1 contract (unchanged): body JSON has `session_token` (required),
  `tool` (required), `profile` (required), optional `command`, `remote_path`,
  `bytes`, `sha256`, `overwrite`, `mode`, `session_name`, `session_type`,
  `request_id`. Omitting `kind` or sending `kind: "ssh"` selects this path.
- MCP Phase 2 contract: send `kind: "mcp"` with `session_token`, `server`,
  `tool`, `arguments` (JSON object, required), optional `request_id`. The gate
  verifies the session token exists and the bound agent's `approvals.mcp.agents`
  allowlist contains `server` (`MCP_SERVER_NOT_ALLOWED` otherwise), validates
  arguments (`INVALID_ARGUMENTS` / `ARGUMENTS_TOO_LONG`), classifies via the MCP
  policy table, and returns the same `GateDecision` shape. Unknown `kind` is
  `INVALID_REQUEST`.
- Response (HTTP 200) `GateDecision`:
  `{ decision: 'allow'|'deny', code, reason, tier?, rule?, classification?,
  grant_id?, grant_expires_at?, request_id }`.
- `POST $APPROVAL_GATE_URL/v1/approvals/session/validate` (service bearer
  required) with `{ session_token, server?, request_id? }` returns
  `{ ok: true, agent, server? }` or `{ ok: false, code, reason }`. The MCP
  broker calls it on every `/mcp/<server>` request (including initialize and
  `tools/list`) to validate the session bearer and the agent→server allowlist
  without making a policy decision. Any non-200/malformed response or gate error
  fails closed.
- MCP brokers fail closed on unreachable/timeout/non-200/malformed gate
  responses/any decision other than `allow`; `tools/list` also requires a valid
  session bearer (validated via the endpoint above) before proxying upstream.
- `GET /healthz` returns `{status:'ok', service:'approval-gate'}` (no secrets).
- Any non-200/JSON error is treated by the broker as deny. There is no API to
  approve or revoke; only owner Matrix reactions/replies do that. Session tokens
  are opaque random 32-byte values stored in memory with a 24 h TTL, revoked on
  ACP session end; daemon restart invalidates all tokens and grants.

## Audit (Loki)

Every decision emits one JSON line to daemon stdout (collected by the existing
Alloy/Loki pipeline). SSH records keep the Phase 1 shape; MCP records add
`kind: "mcp"`, `server`, `tool`, `args` (bounded pretty JSON with an explicit
truncation marker) and `args_sha256` (SHA-256 of canonical JSON) and omit
`profile`:

```json
{"event":"approval.audit","ts":"...","request_id":"...","kind":"mcp","server":"coolify","tool":"application","args":"{\n  \"action\": \"update\", ...","args_sha256":"...","decision":"allow","code":"ALLOWED","source":"l0|grant|prompt|hard-deny|timeout|fail-closed","tier":"L0|L1|L2|unknown","rule":"L1:mcp:coolify.application.update","reason":"...","agent":"infra","room_id":"!...","thread_root":"$...","grant_id":"...","grant_expires_at":"...","duration_ms":1}
```

SSH audit record example:

```json
{"event":"approval.audit","ts":"...","request_id":"...","decision":"allow","code":"ALLOWED","source":"l0|grant|prompt|hard-deny|timeout|fail-closed","tier":"L0|L1|L2|unknown","rule":"...","reason":"...","tool":"run-command","profile":"coolify","agent":"infra","room_id":"!...","thread_root":"$...","command":"...","command_sha256":"...","action":"...","grant_id":"...","grant_expires_at":"...","duration_ms":1}
```

Grant creation/revocation emits `{"event":"approval.grant", ...}` including
`kind` (`ssh`|`mcp`) and, for MCP grants, `server`. MCP grants are scoped to
`(room, thread, agent, server)` and isolated from SSH grants even when a
profile and server share a name (e.g. `coolify`). Session tokens are never
logged. Query examples:
`{container=~".*zooid.*"} | json | event="approval.audit"` and
`{container=~".*zooid.*"} | json | event="approval.audit" | kind="mcp"`.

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
- `packages/core/src/mcp-policy.test.ts` — explicit per-server policy table
  (curated L0/L1/L2/hard-deny with real tool names for Coolify, Home Assistant,
  TrueNAS, Pocket ID, Homelable, GitHub, CrowdSec), unknown/unparseable/action/
  reveal fail-closed tests, canonical JSON/SHA-256/limits/audit bounding.
- `packages/core/src/approval-gate-mcp.test.ts` — MCP L0/L1/L2/unknown/deny
  flows, grants scoped per server and isolated from SSH, TTL/revoke, per-agent
  server allowlist enforcement, session validation endpoint contract,
  malformed/oversized arguments, hard-deny, prompt timeout/failure fail-closed,
  audit fields (`kind`, `server`, `tool`, `args`, `args_sha256`).
- `packages/transport-matrix/src/approval-gate-matrix.test.ts` — prompt content,
  seeded reactions, owner-only reactions/replies, L1 👍/🔁 receipt/🛑/revoke,
  L2 🔥/👎 (👍 ignored), unknown, hard-deny; MCP prompt header
  (`server.tool`), pretty JSON arguments/truncation, outcomes/receipts/hard-deny.
- `packages/cli/src/daemon/approval-api.test.ts`,
  `packages/cli/src/build-registry.approvals.test.ts`,
  `packages/acp-client/src/acp-client.extra-mcp.test.ts` — API auth/contract
  (SSH + MCP `kind` + session validate), allowlisted-only per-session token MCP
  injection for single/multiple servers, combined SSH+MCP specs, revocation on
  session end; `packages/core/src/config.approvals.test.ts` covers
  `broker_agents` and `mcp.broker_url`/`mcp.agents` parsing, defaults and
  validation (unknown/duplicate/non-matrix/bad server names).
- Companion broker: `MatrixAgent/apps/mcp-broker/test/*.test.ts` — config/
  secret-mode checks, gate client auth/timeout/malformed fail-closed, mock
  stdio+HTTP upstream proxying (exact args, deny blocks upstream, errors) and
  session validation on `tools/list`/`tools/call`.
