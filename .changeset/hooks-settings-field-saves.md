---
"cognia-next": patch
---

Settings → Hooks now saves only what you changed. The hooks editor and the built-in hook toggles no longer overwrite each other, and edits made elsewhere (Claude Code, another window, the Fleet monitor install) are kept. If something changed the same event or toggle since you opened the page, nothing is saved and the page offers a reload instead. The toggles and the editor stay locked until your settings have been read, so a failed read can no longer write a partial file or another scope's hooks. Saving also keeps the file's existing permissions, so a private `settings.json` stays private, and two saves at once can no longer publish each other's content.
