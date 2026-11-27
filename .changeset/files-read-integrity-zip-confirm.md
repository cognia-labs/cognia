---
"cognia-next": patch
---

Files on a paired device: every slice of a read now comes from one snapshot the desktop takes of the whole file or document, and the device checks what it assembled against that snapshot's SHA-256, so a file changing mid-read can no longer arrive spliced from two versions. A workspace file that keeps changing is reported as changed instead of being returned torn. Downloading a selection as a zip now lists the items it cannot include (too large to move, gone, or unreadable) and asks before exporting the rest, instead of refusing the whole export or silently leaving them out.
