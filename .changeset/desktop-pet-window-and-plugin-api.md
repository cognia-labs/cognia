---
"cognia-next": minor
---

Desktop pet fixes and a plugin API. The pet drags, throws and stays where you drop it on high-DPI and multi-monitor setups. The size slider applies live. The pet no longer steals focus or shows in Alt-Tab on Windows, and only one pet is on screen at a time. Closing its window with the OS shortcut, quitting, or switching the pet off cleans up its windows. Plugins with `pet:read` can ask whether the pet is available, read its public view and follow changes through `ctx.pet`.
