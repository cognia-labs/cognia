---
"cognia-next": minor
---

On the desktop, a plugin that the startup policy holds back no longer runs any of its code. It is not loaded at startup, from an activation event, or when you enable it by hand, until a later start lets it through. A plugin that was activating when an earlier start failed now activates by itself after the other plugins, so if it fails again it alone is blamed.
