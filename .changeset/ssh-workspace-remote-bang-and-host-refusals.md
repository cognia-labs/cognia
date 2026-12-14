---
"cognia-next": patch
---

Lightweight SSH workspaces: a `!` command typed in an SSH workspace conversation now runs on the SSH host in the workspace folder, even when the folder is restricted, and its exit code and output land in the conversation. It can be moved to the background, but it cannot be stopped from the app, its output appears only when it finishes, and it stops after 5 minutes. Scheduled tasks aimed at an SSH workspace conversation are now refused when they are created or edited, not only when they run, and the scheduler offers to install Cognia Host on that machine. `/resume` from an IM chat refuses to continue an SSH workspace conversation. A run that has touched personal data can no longer list or read SSH workspace or team files.
