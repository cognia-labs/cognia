---
"cognia-next": patch
---

`cognia-agent handoff`, `resume` from a desktop handoff and external-agent turns read a session's messages without expanding every saved provider checkpoint, so memory grows with the session's size instead of with the square of its turn count.
