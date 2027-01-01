---
"cognia-next": patch
---

Source control writes exactly what it showed you. A commit, push, force push, reset, rebase, discard or branch deletion is tied to the repository, branch and commit it was confirmed for, and stops when that has changed. Restacking no longer touches branches other processes create, switching to a missing branch no longer overwrites a file of the same name, and accepting both sides of a large conflict no longer doubles the file. Stacks, pull requests, paired devices, workflows and the plugin Git API follow the same rule, and a large repository no longer stays on "loading".
