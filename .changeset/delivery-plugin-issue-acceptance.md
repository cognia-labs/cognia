---
"cognia-next": minor
---

Plugins can complete a delivered issue on a person's acceptance: `ctx.issues.acceptCompletion` satisfies the root's completion hold with an acceptance decision a person approved on that root, so the issue can then be moved to Done without an override, and `ctx.issues.getProject` reads an issue's project (for example to see that it is paused).
