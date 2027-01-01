---
"cognia-next": minor
---

Plugin API: `ctx.git.bind()` ties the Git API to one repository. `sync()` now only fetches and reports, as documented. Stash calls take the entry (`{ oid }`) instead of an index, and a write that could not run fails instead of returning nothing.
