---
"cognia-next": patch
---

Quitting Cognia now takes 15 seconds at the most, even when a helper process does not answer. All helper processes stop at the same time, and one that could not be stopped is listed in the Job Center at the next start, where you can stop it. When the agent process has an internal error, the other conversations finish their turns first, and background commands keep running and return to their conversation.
