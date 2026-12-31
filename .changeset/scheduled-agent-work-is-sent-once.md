---
"cognia-next": minor
---

Scheduled Agent work is sent once. A chat, skill, goal, external Agent, Squad or board task is retried only while its instruction has not left. If saving the result fails, only the save is repeated, and a task that still cannot be saved says "The work is done, but saving it failed". Stopping a task that has sent nothing no longer interrupts the conversation it was going to use. After a restart, a task whose instruction was already sent waits for you instead of starting again.
