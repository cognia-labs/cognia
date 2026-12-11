---
"cognia-next": patch
---

Container shell commands with a memory limit no longer fail for lack of proof: the Host now checks the limit against the size class it started the project container with, refuses it only when that class allows more, and the command's receipt reports the container's real memory ceiling.
