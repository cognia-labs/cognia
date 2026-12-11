---
"cognia-next": patch
---

A container shell command's CPU-time budget now holds on multi-core containers: the Host turns it into a wall-clock deadline based on the container's CPU quota, so the command can no longer use several times its budget, and the receipt reports the budget it was held to.
