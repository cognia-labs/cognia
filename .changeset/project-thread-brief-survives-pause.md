---
"cognia-next": patch
---

Starting a project thread no longer loses its brief when the project is paused while the start is in flight: the brief is kept until the thread's chat actually takes it, a refused start leaves the thread staged with its brief (and says why), and resuming a project redelivers briefs the chat refused earlier.
