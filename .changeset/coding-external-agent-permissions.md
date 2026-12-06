---
"cognia-next": minor
---

External agents such as Codex now run a main conversation under the permission level you chose, not their own default. In an untrusted workspace they run read-only and their file edits and commands are refused, and an enforced outbound policy reviews their `gh` writes like Claude Code's. Permission ceilings now share one ordering, so a `dontAsk` ceiling can no longer be widened to edits.
