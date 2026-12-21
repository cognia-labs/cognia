---
"cognia-next": patch
---

Plugin sets: when switching sets cannot apply a plugin's settings, that plugin (and anything that requires it) is no longer started on the previous set's values, and switching away no longer overwrites the set's intended settings with them, so the next switch tries again.
