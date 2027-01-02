---
"cognia-next": patch
---

Installing, updating or rolling back a plugin now checks that the new version can read the plugin's data and was saved, and puts the previous version back when it cannot. Uninstalling removes the whole plugin and can be repeated after a failure, and a plugin installed from another place no longer looks for updates at its old repository.
