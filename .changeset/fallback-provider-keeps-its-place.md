---
"cognia-next": patch
---

When a chat falls back to another AI provider mid-reply, it keeps its place and its hold on the working directory. Before, another chat could start in the same directory during the switch, so two agents could change the same files at once.
