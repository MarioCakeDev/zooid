---
'@zooid/core': patch
'@zooid/cli': patch
---

Restrict SSH broker MCP injection to an explicit allowlist

- `@zooid/core`: add `approvals.broker_agents: string[]` (default `[]`). Config
  load rejects duplicate names, unknown agents and non-matrix-bound agents.
- `@zooid/cli`: only agents in `approvals.broker_agents` receive the remote SSH
  broker `extraMcpSpawn` and per-session token; all other agents get no token
  and no broker MCP tools. Absent or empty allowlist disables injection.
