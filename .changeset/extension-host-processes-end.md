---
"cognia-next": patch
---

Language servers and other helper processes that an extension or the built-in editor started now end when their host crashes or has to be stopped by force, and a crashed language server or its host starts again by itself. Stopping one also works after a permission has expired, and a stuck extension no longer makes Cognia use more and more memory.
