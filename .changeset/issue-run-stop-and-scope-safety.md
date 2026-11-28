---
"cognia-next": patch
---

Issue runs now respect a stop: marking an issue Done or Canceled while its engine is still accepting the run stops that engine, an issue or project with a running agent can no longer be deleted out from under it, a later wakeup no longer restarts work a person cancelled (its inputs wait for the next run you start), and a run whose engine keeps failing to report is stopped and marked failed instead of showing Running forever. Pull requests synced from one workspace's repository no longer link onto, or record PR and CI events on, another workspace's issues.
