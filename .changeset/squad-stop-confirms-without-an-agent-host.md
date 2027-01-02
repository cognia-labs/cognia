---
"cognia-next": patch
---

Stopping a Squad now ends it at once where no agent host runs, such as in the browser or on a phone. Stopping a member in the middle of an answer cut off its model call, but the Squad still said that the stop was not confirmed and kept asking for a recovery decision, even after a second stop. A member whose model call fails there is now tried again, instead of holding up the whole Squad with that same question.
