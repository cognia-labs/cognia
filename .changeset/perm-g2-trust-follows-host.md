---
"cognia-next": patch
---

Workspace trust: with a remote Host selected, folder trust is read from and changed on that Host instead of every folder reading as Restricted. A trust change made from the CLI, another device or another window now reaches the app within seconds (or as soon as the window is focused again), so the editor's language servers stop when their folder loses trust, and a language server that crashes no longer restarts in a folder that is no longer trusted. Restricted pairing invitations and workspace grants always target this desktop's own Host.
