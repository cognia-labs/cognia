---
"cognia-next": patch
---

Remote `!` commands in SSH workspaces now stream their output and can be stopped: they move to the background and appear in Job Center like local commands, and `!` completion in an SSH conversation offers files from the remote folder instead of this computer's files and commands. The agent's SSH workspace command is now cancellable too.
