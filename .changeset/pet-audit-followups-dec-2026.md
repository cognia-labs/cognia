---
"cognia-next": patch
---

Desktop Pet follow-up fixes: a paired device's pet chat that is still waiting after the desktop's intent window lapses now ends as an error instead of starting a second reply; deleting a sprite, media or Live2D pack clears the character bindings that used it on a paired phone even after the desktop's clock went back; sprite import accepts Codex v1 pets whose pet.json leaves out `spriteVersionNumber` (as OpenAI's hatch-pet writes them) and refuses a manifest whose version does not match the atlas size.
