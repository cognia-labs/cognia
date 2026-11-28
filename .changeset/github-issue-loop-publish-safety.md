---
"cognia-next": patch
---

GitHub Issue Loop: a coding run that stopped at its turn or budget limit, degraded, or ended on a cut-off reply no longer commits, pushes or opens a pull request. The coding agent now sees the context the run was started with (an issue wakeup's feedback, such as failing CI or review comments), and opening the pull request looks up the branch's existing one first, so a lost response or a retry no longer fails on a pull request that already exists.
