---
"cognia-next": patch
---

Harden ADR-0239 outbound authorization: detect double-quoted command substitutions (`$(...)` and backticks) in host and sidecar shell parsers, guard `GIT_DIR`/`GIT_WORK_TREE`/`CDPATH` redirections, verify same-repo `cd` targets via real git remotes, re-plan `updatedInput` against fences, isolate per-target `proactivePush` grants, and add verified Bot `originThread` support.
