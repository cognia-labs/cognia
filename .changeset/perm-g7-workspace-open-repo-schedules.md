---
"cognia-next": patch
---

Workspaces: opening a folder from a link that launches the app no longer creates a second workspace for a folder that already has one; a workspace whose last folder is removed no longer keeps its old repository, and a slow read of a previous folder can no longer overwrite the current one. A scheduled task or goal whose workspace was deleted now stops with a message to rebind it, instead of running with no workspace and no workspace trust check.
