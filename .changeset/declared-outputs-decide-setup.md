---
"cognia-next": patch
---

Bootstrap Agent decides in one way whether a workspace is set up: every check passes and every declared output exists. The native, Bash and PowerShell runtimes now agree on it before setup, after setup and after each step of the agent, with or without a state file. Before, some of them started the program although a declared output was missing, and others stopped with an error where the agent could still have repaired it.
