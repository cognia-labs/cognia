---
"cognia-next": patch
---

A plugin installed from GitHub on a paired Host is confirmed before it restarts, so an install the device was told succeeded, or kept but stopped, is still there after the Host restarts; one that cannot be confirmed is rolled back and reported instead of being silently restored later.
