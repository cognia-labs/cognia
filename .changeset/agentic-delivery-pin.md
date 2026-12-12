---
"cognia-next": patch
---

Bundled plugins move to cognia-plugins v0.2.7. Agentic Delivery now completes only on the pull request head that passed its checks, runs a plan only while the issue, assignee and target repository it was drafted for are unchanged, retries the cleanup a stopped delivery left behind, and works in the repository the project is bound to.
