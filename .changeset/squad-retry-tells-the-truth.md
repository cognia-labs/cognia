---
"cognia-next": patch
---

Retrying one part of a Squad run now also runs the tasks that depend on it, keeps the run open while another task waits for your decision, and says why when the retry does not start. A device you choose is always used: the task waits for it instead of running somewhere else, and "same host" returns each part to its own device. A Squad run now triggers event tasks only when it succeeds, and a run started by a schedule is announced once.
