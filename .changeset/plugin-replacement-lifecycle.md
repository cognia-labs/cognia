---
"cognia-next": patch
---

Plugins: replacing several plugins that depend on each other now restarts all of them, a cancelled or failed GitHub install or data restore leaves nothing behind, updates, rollbacks and .vsix installs can be cancelled until the package is replaced, a backup holding another version is refused before it replaces anything, and a plugin whose replaced package could not start is shown as "Restart required" until it runs again.
