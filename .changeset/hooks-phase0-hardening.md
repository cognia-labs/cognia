---
"cognia-next": patch
---

Harden and align lifecycle hooks across desktop, sidecar, and CLI: filter Fleet's `claude-hook.sh` forwarder from desktop hook loading with `COGNIA_HOOK_RUNNER` re-entrancy guards, prevent double execution on external Claude Code sessions and retain Cognia plugin handlers with drift warnings in Engine Mode, enforce public-HTTPS SSRF / no-redirect / 1 MiB body limits and `allowedEnvVars` header interpolation in `@cognia/hooks-kernel` and `cognia-hooks`, read `.cognia/config.json` on desktop to match the CLI, wire handler `if` conditions and `allowedEnvVars` into Settings → Hooks and rule preview, and map Codex's `Interrupt` hook event.
