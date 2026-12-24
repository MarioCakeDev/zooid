---
'@zooid/core': patch
'@zooid/cli': patch
'@zooid/acp-client': patch
'@zooid/transport-matrix': patch
---

Add Phase 2 MCP approval-gate support for the remote MCP broker

- `@zooid/core`: add `approvals.mcp` (`broker_url` + per-agent MCP server
  allowlists) with strict validation (unknown/duplicate/non-matrix agents and
  malformed server names fail config load; absent/empty disables injection).
  Add the explicit MCP risk policy table (`mcp-policy.ts`: curated L0/L1/L2,
  hard-deny `coolify.system.disable_api`, unknown/reveal flags fail closed to
  one-shot prompts, canonical arguments/limits/audit bounding). Extend
  `/v1/approvals/authorize` with `kind: "mcp"` (`server`, `tool`, `arguments`),
  enforce session-token + agent→server allowlist, add `validateSession` for
  `tools/list`, and add `grant`/audit `kind`/`server`/`args_sha256`/bounded
  `args`. MCP L1 grants are scoped to `(room, thread, agent, server)` and
  isolated from SSH grants; L2/unknown are one-shot. Keep Phase 1 SSH
  `broker_agents` behavior and contract unchanged.
- `@zooid/cli`: inject multiple per-server remote MCP specs
  (`<broker>/mcp/<server>`, server name = OpenCode namespace) per session from
  `approvals.mcp.agents` with one shared per-session token (revoked on session
  end), combined with the optional SSH broker spec. Add
  `POST /v1/approvals/session/validate` (service-auth) and resolve
  `MCP_BROKER_URL` override.
- `@zooid/acp-client`: `extraMcpSpawn` supports returning an array of MCP server
  specs (single spec still accepted) and injects all on session new/load/resume.
- `@zooid/transport-matrix`: render MCP prompts as
  `🔐 <agent> wants to run: <server>.<tool>` with pretty JSON arguments bounded
  with explicit truncation markers; same reactions (L1 👍/🔁/👎, L2 🔥/👎,
  unknown 👍/👎), grant receipts/revoke (per server), outcomes and hard-deny.
- Docs: update `docs/approval-gate.md` for `approvals.mcp`, MCP policy tiers,
  API/validate contract, audit fields and tests.
