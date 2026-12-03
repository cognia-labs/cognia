---
"cognia-next": patch
---

A message a paired device queues while the Host's turn runs now waits on the Host and runs as its own turn once that turn ends, instead of cutting the running turn short; the device sends it at once to such a Host, so it is no longer lost if the app closes.
