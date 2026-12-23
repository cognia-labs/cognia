---
"cognia-next": patch
---

Stop now works on a member's message that is still starting or waiting for room on a shared Host. Before, Stop had no effect until the reply began. Messages sent after the stopped one still run. When the Host shuts down, a message that had not started stays unanswered instead of starting while the Host is closing, and is handled after the restart.
