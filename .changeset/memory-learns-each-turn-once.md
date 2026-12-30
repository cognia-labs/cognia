---
"cognia-next": minor
---

When learning from chats is on, memory now also learns from conversations that are not open and from those answered by external agents such as Codex. Each part of a conversation is read once instead of again after every turn, so long conversations cost fewer model calls. A model call that fails is tried again from where it stopped and is no longer reported as finished. An attachment no longer keeps later, unrelated turns from being learned from. Deleting one message takes away only what rested on it, and a project fact confirmed in a second conversation keeps that support when the first one is deleted.
