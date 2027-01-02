---
"cognia-next": patch
---

A workflow step that uses an integration now waits for its job: approval, retries and a restart included. Only a job that succeeded lets the workflow go on, each round of a loop does its own work once, and stopping the run or the chat cancels the job. Cancelled jobs no longer block later ones, and an approval that came after a cancellation is not recorded as granted.
