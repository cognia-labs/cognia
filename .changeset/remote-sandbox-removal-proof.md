---
"cognia-next": patch
---

Remote sandboxes: a Kubernetes instance counts as removed only once its node confirms it stopped, an idle persistent instance is never removed while a new session is attaching to it, a resized size class or remapped RuntimeClass provisions a fresh instance instead of reusing one with the old resources, and E2B builds a new template when a size class's CPU or memory changes.
