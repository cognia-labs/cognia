---
"cognia-next": patch
---

Imported agent conversations: a session is marked as deleted by its agent only when its file is really gone, including when that happened while Cognia was closed, and no longer when a file is locked or a drive is offline. Live Sync also follows Pi's own session directory setting, tries a session again that was still empty, and starts over for another workspace. Resuming an imported conversation in its original agent is saved as a whole, so a device handoff in between leaves it ready to try again. Continuing an agent's session as a conversation no longer takes over one that moved to a fork, and leaves no empty conversation behind when the agent refuses.
