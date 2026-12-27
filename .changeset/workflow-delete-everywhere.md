---
"cognia-next": patch
---

Deleting a workflow now takes it out of use everywhere: its staging version no longer goes on starting runs, its apps go offline, and runs in progress, queued, or placed on another Host are stopped. The dialog lists what is still in use before you confirm. A stored key stays until no version, app release or run can still send it. When only some of several workflows could be deleted, the dialog names those and tries just them again.
