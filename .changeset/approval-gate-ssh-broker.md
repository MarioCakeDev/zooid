---
'@zooid/core': minor
'@zooid/acp-client': minor
'@zooid/transport-matrix': minor
'@zooid/cli': minor
---

Add daemon-side approval gate + per-session SSH broker MCP injection

- `@zooid/core`: tree-sitter-bash AST classifier (L0 read-only allowlist, L1
  mutations, L2 destructive/high-risk, unknown fail-closed, hard-deny list) with
  extensive tests; in-memory L1 grant store (thread+agent+profile scope, TTL,
  one active, revoke); opaque per-session token store; risk-tiered approval gate
  with fail-closed prompt flow and structured audit records; `approvals` config
  section with per-profile/agent posture and `extra_l0`.
- `@zooid/acp-client`: per-session extra HTTP MCP servers (`extraMcpSpawn`)
  included in ACP `session/new`/`loadSession`/`resumeSession` `mcpServers`.
- `@zooid/transport-matrix`: Matrix prompt/receipt/outcome rendering, owner-only
  reactions (👍/🔁/👎 for L1, 🔥/👎 for L2, 👍/👎 for unknown), 🛑/`revoke`
  grant revocation, seeded reactions and hard-deny statements in the session
  thread.
- `@zooid/cli`: internal authenticated approval HTTP API (service credential +
  session token) started when approvals are configured; daemon wires session
  tokens into ACP sessions and revokes them on session end.
