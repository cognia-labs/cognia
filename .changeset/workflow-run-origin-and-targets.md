---
"cognia-next": minor
---

Workflows: a run works in the conversation it was started from, so its files, commits and plugin tools land in that conversation's worktree instead of the project's main folder. Child runs, failure handlers, retries and scheduled tasks stay in their own project. When a plugin's step acts on something like a phone or an account, you are asked once per run, and scheduled or triggered runs may use it only after you allow it for the published version. The publish settings also list what older versions may still use, so that you can turn it off.
