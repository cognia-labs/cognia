---
"cognia-next": patch
---

New workflow tasks are not retried unless you set a number of retries, because a retry runs the whole workflow again. A failing task sends one failure notification, after its last attempt.
