---
"cognia-next": patch
---

Desktop pet sprite import accepts Codex v1 pets whose pet.json leaves out `spriteVersionNumber` (as OpenAI's hatch-pet writes them) and refuses a manifest whose version does not match the atlas size.
