---
'@zooid/acp-client': patch
'@zooid/core': patch
'@zooid/transport-matrix': patch
---

Approval prompts show the concrete action and full Code Mode script

Owner reported (2026-12-23) that the Matrix approval prompt for infra's ssh work
only said `🔐 infra wants to use: execute — react 👍/👎`, and asked for the full
code / shell command. A follow-up removed the initial hand-rolled JavaScript
parser after the owner challenged relying on static script analysis for a
permission decision.

- **No script parsing in the permission path (`@zooid/acp-client`)** — every
  permission request that reaches the daemon is sent to Matrix for a human
  decision; nothing is auto-allowed from the contents of the `execute` script.
  Deleted the custom tokenizer/scanner (`code-mode.ts`) and the
  `code_mode_gated_tools` policy; dynamic, unknown, malformed or ordinary
  scripts all prompt with the complete script.
- **Rendering (`@zooid/transport-matrix`)** — the approval prompt names the real
  action and shows its full payload: ssh-mcp profile + full shell command;
  write/edit path + unified diff or content preview; read/grep path/pattern;
  generic tool input. Code Mode (`execute`/`code`) is detected from the wrapper
  title and `tool_input.code`, and always shows the full script in a fenced
  code block with a "wants to run a Code Mode script" header (optional
  `gatedCalls` display enrichment is rendered when present, but the daemon no
  longer produces it). The old 160/1800-character glance caps are gone:
  commands/code fit up to a 40 KB payload and 50 KB mirror-body cap, generic JSON
  input is capped at 4 KB and content previews at 2 KB, all with explicit
  `[truncated: …]` markers; the custom approve event content is bounded to 48 KB
  so `sendCustomEvent` cannot fail past Matrix's 64 KiB event limit before the
  prompt and seeds post.
- The existing behaviour is kept: approval prompt sent as `m.text`, seeded
  👍/👎 reactions, reaction/reply resolution, and `question: deny` config.
