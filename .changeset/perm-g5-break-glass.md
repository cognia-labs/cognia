---
"cognia-next": patch
---

Emergency (break-glass) access to a shared conversation: the grant and its audit record now commit together, a retried request reuses the same grant, an open grant is listed and can be ended early (the next read is refused), and the conversation's members are notified the first time its content is read under each grant.
