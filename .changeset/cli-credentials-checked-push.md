---
"cognia-next": patch
---

Pushing desktop credentials to the CLI no longer wipes CLI accounts when `credentials.json` cannot be read, and no longer overwrites an account the CLI added while the push was running. The push merges again or stops with the reason.
