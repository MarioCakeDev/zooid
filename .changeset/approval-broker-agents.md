---
'@zooid/core': patch
'@zooid/cli': patch
---

Restrict SSH broker MCP injection to an explicit allowlist

- `@zooid/core`: add `approvals.broker_agents: string[]` (default `[]`). Config
  load rejects duplicate names, unknown agents and non-matrix-bound agents.
  Preserve `approvals` through `mergeCliFlags` so the daemon keeps the gate and
  allowlist when CLI flags are merged.
- `@zooid/cli`: only agents in `approvals.broker_agents` receive the remote SSH
  broker `extraMcpSpawn` and per-session token; all other agents get no token
  and no broker MCP tools. Absent or empty allowlist disables injection.
