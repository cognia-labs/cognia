---
"cognia-next": minor
---

The desktop app keeps a startup policy outside the WebView, so a broken plugin can be held back even while the window is frozen. The tray menu now always has "Restart in Safe Mode". It skips every non-built-in plugin on the next start and relaunches the whole app, and it still works when the window has stopped responding. If Cognia cannot record the skip, it stays open and explains how to skip plugins from a terminal. You can also hold plugins for one launch with `--disable-plugins` or `--disable-plugin <id>`. While the app is closed, `cognia recovery` shows and changes the policy: status, skip, quarantine, release, safe boot on or off, resume tasks, and reset for a policy file that cannot be trusted.
