---
"cognia-next": patch
---

Thread handoff: when the receiving device already keeps a different copy of an attachment under the same media key, the verified copy is stored under a separate version key instead of being dropped, so the imported conversation shows exactly the bytes that were handed off while the device's existing conversations keep theirs. An import whose attachments cannot all be verified is refused.
