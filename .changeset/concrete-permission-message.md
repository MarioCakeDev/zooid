---
'@zooid/acp-client': patch
'@zooid/core': patch
'@zooid/transport-matrix': patch
---

Approval prompts render the concrete MCP call carried on ACP `toolCall.content`

- **ACP client (`@zooid/acp-client`)** — `session/request_permission` now reads
  human-readable text items from `params.toolCall.content` (`type: "content"`
  with `content.type: "text"`; diff/terminal/non-text entries are ignored) and
  attaches them to `ApprovalRequest.permissionMessage`.
- **Correlator and Matrix event (`@zooid/core`, `@zooid/transport-matrix`)** —
  `permissionMessage` is forwarded through `ApprovalCorrelator` into the
  `dev.zooid.approval_request` custom event as `permission_message`, within the
  existing 48 KB event-content bound (explicit `[truncated: …]` marker).
- **Prompt rendering (`@zooid/transport-matrix`)** — when present,
  `permission_message` (e.g. `ssh.privileged-command on oracle: id -u` from the
  OpenCode `permission.hook("evaluate")` plugin) is shown in the approval header
  for a single-line call, or in a prominent block above the Code Mode script for
  a multiline/fenced command. The full Code Mode script is still shown, and
  direct-tool rendering, `m.text`, seeded 👍/👎 reactions, and size bounds are
  unchanged. Without `permission_message` the prompt is identical to #52.

This pairs with an OpenCode V2 plugin (`permission-detail.js`) that sets
`event.message` from the evaluate hook's `metadata.input`. The plugin needs an
OpenCode build with MCP `metadata.input`, nested source remapping, and ACP
permission-message forwarding (`#70910`, present in `@opencode/cli@0.0.0-dev-1604`
and later; not in v2.0.25 or v2.6.7). Older builds simply omit
`permission_message` and fall back to the full-script prompt.
