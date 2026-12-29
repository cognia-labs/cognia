---
"cognia-next": patch
---

Web app: answers from other servers are no longer stored in the browser's cache, so a request that fails (a workflow's HTTP step, for example) now reports the failure instead of an answer up to an hour old. Images still work offline, and answers stored earlier are deleted once the update is active.
