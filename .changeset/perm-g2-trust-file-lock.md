---
"cognia-next": patch
---

Workspace trust: the desktop and the CLI now take a shared lock around every change to the trust file, so a revocation one of them confirmed can no longer be overwritten by the other's concurrent change. Each trusted folder now carries a grant id, so withdrawing and re-granting trust counts as a new grant on every device and in the CLI.
