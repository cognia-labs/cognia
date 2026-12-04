---
"cognia-next": patch
---

Host updates: a Compose Host now prepares an update (catalog, config drift check, image pull) before it pauses writes, and the deploy agent switches only after the Host has received its answer, so a lost reply or a restart can no longer leave the old container running under a "new version installed" record. A rollback counts only once the old build is running and ready again; otherwise the update shows "rollback failed" and the Host keeps retrying. Trials that become ready after their deadline roll back, turning automatic updates off withdraws a queued automatic install, a Host whose brain is not connected waits for "Update now", a same-version repair no longer deletes the running version first, uninstall stops when the service is still loaded, and data restores work inside a mounted volume, keep the active release, resume after an interruption and keep the earlier rollback point.
