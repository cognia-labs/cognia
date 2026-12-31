---
"cognia-next": patch
---

Scheduled tasks: the list of events holds only events the app sends, and Workflow completed now arrives for every run instead of scheduled runs only. Plugins that wait for the app to be ready are told so even when they load later or run on a headless Host.
