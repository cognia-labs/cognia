---
"cognia-next": minor
---

Squads now work in a lightweight SSH workspace: each member gets its own Git worktree on the SSH host, reviews and integrations run in the host's repository through the same pipeline as a local run, readiness says what blocks the folder (trust first, then the host, Git and the repository, with a confirmed one-click `git init`), a run whose host goes away waits for it and resumes on its own once the host answers, and the conversation's footer opens the folder's agent changes.
