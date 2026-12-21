---
"cognia-next": patch
---

Python plugins: host calls a plugin makes while it starts (`on_startup`, including after an idle wake-up) or while it stops (`on_shutdown`) are answered instead of timing out, so a plugin such as RepoWiki loads and cleans up again. Stopping a plugin now finishes within its two-second grace even while a tool holds its only call slot, and a forced stop is written to the plugin's log.
