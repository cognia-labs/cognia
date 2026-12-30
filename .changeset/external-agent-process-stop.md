---
"cognia-next": patch
---

External agents: stopping one now works while it is still starting, does not wait for an agent that has stopped reading its input, and ends the processes the agent started as well. An agent's last output is delivered before its exit is reported, a start that fails reports its reason at once in the CLI, and output from a stopped agent can no longer appear in the one that replaced it.
