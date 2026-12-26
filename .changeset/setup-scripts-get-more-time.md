---
"cognia-next": patch
---

The setup script of a project environment can now run for up to 30 minutes instead of 30 seconds.

- An ordinary dependency install is no longer cut off, in a chat, a scheduled task or a Squad. The setup does not use up a scheduled task's own time limit.
- Stop now ends a setup that is still running, and the reply does not start.
- When a phone or web page is connected to your computer, the setup also runs before an external agent starts on the computer, and before a message that the computer takes from its queue.
