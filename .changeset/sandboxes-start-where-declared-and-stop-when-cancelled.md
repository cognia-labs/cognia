---
"cognia-next": patch
---

Sandboxes follow the environment and the person who waits for them.

- A sandbox that stays between runs starts commands in the work folder its environment declares. Before, it always used the project's folder.
- Stopping a command while its sandbox waits for room or is being created leaves nothing behind. Before, the sandbox could still be created afterwards and hold its room until it had been idle long enough.
- When a remote provider is full, a sandbox nobody uses makes room for a person who waits. Before, the person's start could time out first. Automatic work still waits until the sandbox has been idle long enough.
- After a restart, the Host takes over its remote sandboxes correctly from the first moment on. One that ended in between no longer holds room, and work it had not delivered yet is delivered.
