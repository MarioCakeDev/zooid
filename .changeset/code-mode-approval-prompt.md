---
'@zooid/acp-client': patch
'@zooid/core': patch
'@zooid/transport-matrix': patch
---

Approval prompts show the concrete action instead of only `execute`

Owner reported (2026-12-23) that the Matrix approval prompt for infra's ssh work
only said `🔐 infra wants to use: execute — react 👍/👎`, and asked for the full
code / shell command plus interception at the concrete nested tool call (the same
complaint as the 11-30 C1/C2 corrections).

- **Code Mode interception (`@zooid/acp-client`)** — `execute` permission
  requests are inspected before they reach a transport: the script is tokenised
  (strings/comments/templates skipped) and concrete `tools.<server>.<tool>(…)`
  calls are extracted (including simple `const ssh = tools.ssh` aliases and
  literal object/array arguments). A script with no gated nested call is
  auto-allowed with `allow_once`; a script that invokes a gated call is
  surfaced with the concrete call(s) attached to `ApprovalRequest.gatedCalls`.
  Anything the scanner cannot resolve (dynamic property access, `.call`,
  unresolved references) still prompts rather than being auto-allowed.
- **Rendering (`@zooid/transport-matrix`)** — the approval prompt names the real
  action and shows its full payload: ssh-mcp profile + full shell command;
  write/edit path + unified diff or content preview; read/grep path/pattern;
  generic tool input; and for Code Mode the gated nested call(s) plus the full
  script in a fenced code block. The old 160/1800-character glance caps are gone:
  commands/code fit up to a 40 KB payload and 50 KB mirror-body cap, generic JSON
  input is capped at 4 KB and content previews at 2 KB, all with explicit
  `[truncated: …]` markers; the custom approve event content is bounded to 48 KB
  (raw `rawArgs` is dropped when parsed `input` is present) so `sendCustomEvent`
  cannot fail past Matrix's 64 KiB event limit before the prompt and seeds post.
- **Policy / plumbing** — default gated tools are ssh-mcp's
  `privileged-command` and `destructive-command`; per-agent
  `code_mode_gated_tools` overrides the list. `codeMode` / `gatedCalls` pass
  through `ApprovalCorrelator` to the Matrix custom event.
- The existing behaviour is kept: approval prompt sent as `m.text`, seeded
  👍/👎 reactions, reaction/reply resolution, and `question: deny` config.
