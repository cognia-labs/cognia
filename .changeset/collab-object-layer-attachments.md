---
"cognia-next": patch
---

Shared chats: a message and its attachments now publish together, so readers never see a message whose files are still missing. Older messages whose attachment never arrived, or was deleted, show an "attachment unavailable" placeholder instead of stopping the conversation from syncing. The collaboration server streams attachments into a new object layer, verifies them on write, serves byte ranges, cleans up abandoned uploads in the background, and gains `COLLAB_OBJECT_MAX_BYTES` / `COLLAB_ATTACHMENT_MAX_BYTES` size caps.
