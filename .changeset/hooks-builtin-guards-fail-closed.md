---
"cognia-next": minor
---

Built-in hooks are now opt-in guards only. The `auto-context-loader` hooks are removed: project text reaches the agent through `AGENTS.md`, `CLAUDE.md` and `.cognia/instructions/`. The `cost-quota-guard` hook is removed as well: spending is capped by the run budget. Saved switches for either are ignored. `command-auth-gate` now blocks the command when a credential check times out, cannot start, is killed, or its rules cannot be read, and gives a separate reason for each case.
