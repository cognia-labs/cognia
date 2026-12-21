---
"cognia-next": patch
---

Plugins: saving a plugin's settings now notifies it once instead of twice, and a disabled or suspended plugin is no longer called with the new settings (clipboard history could restart its polling while off). Suspending a plugin whose cleanup did not finish now marks it as needing recovery instead of reporting it stopped.
