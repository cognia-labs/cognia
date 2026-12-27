---
"cognia-next": patch
---

Workflow steps on a phone: a run that was cancelled first sends nothing to the phone, and one cancelled later says that the phone may still carry the step out. A run that another Host process takes over keeps the open request and reads its result, and a result the phone had already sent counts even when the run comes back for it after the deadline.
