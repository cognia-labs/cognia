---
"cognia-next": patch
---

A project action that uses secrets, such as a test or a build, can now run for up to 30 minutes instead of 30 seconds.

- While it runs, a message shows its name with a Stop button. You can also stop it from the actions menu in the composer.
- If it runs longer than that, you are told that it took too long, with the last lines of its output.
