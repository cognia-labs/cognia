---
"cognia-next": patch
---

Importing a cogpack that carries a plugin you already run now stops it before replacing its files and starts the new version in the same state, instead of leaving the old instance running over the new files; if the new version cannot be registered, the import says a restart is needed rather than reporting success.
