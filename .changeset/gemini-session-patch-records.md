---
"cognia-next": patch
---

Gemini CLI session import now reads the `$patch` records Gemini CLI 0.72 and later write when a chat's history is edited, so masked prompts, updated tool results, removed turns and reordered turns import as Gemini shows them instead of being dropped or merged into session metadata.
