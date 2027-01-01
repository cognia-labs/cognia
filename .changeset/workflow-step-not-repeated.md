---
"cognia-next": patch
---

A workflow does not run a step a second time when it cannot tell whether the first attempt did its work, such as a plugin tool that must not be retried or a write that was interrupted. It stops and says so.
