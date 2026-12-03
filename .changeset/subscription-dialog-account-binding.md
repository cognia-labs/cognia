---
"cognia-next": patch
---

Adding or re-authenticating a Claude, Codex or API-key subscription account now saves into the Cognia account that was unlocked when the dialog opened. If another account is unlocked by the time the pasted code, the granted device code or the typed key arrives, nothing is saved and the dialog says why. A Codex device code whose save fails is no longer polled again.
