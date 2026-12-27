---
"cognia-next": minor
---

Plugins can now run long-lived local processes, such as a dev server, a database or a file watcher (experimental, desktop on macOS and Linux). Cognia asks before the first start, assigns the ports, checks that the process is up, and shows its state, output and page in a panel beside the conversation and in the Job Center. JavaScript and Python plugins start them from code, and can talk to a program that takes commands. The processes keep running when you close a panel, reload the window, or restart or update Cognia, and stop when you quit. A process that its plugin talks to also stops when Cognia restarts.
