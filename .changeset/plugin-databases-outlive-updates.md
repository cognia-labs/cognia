---
"cognia-next": patch
---

A plugin's own database and files now survive updating, rolling back and uninstalling the plugin. Before, they were stored inside the plugin's package, so an update started it with an empty database. Uninstall deletes them only when you choose to delete the plugin's data too. A database left inside the package by an earlier version is moved out the first time it is needed.

Plugin transactions no longer save part of their work after a failure or after the permission to write was taken away, `createTable` creates the declared indexes and defaults, binary values read back as `Uint8Array`, and a query stops at about 16 MiB or 30 seconds instead of blocking the app. Backups include everything a plugin has saved so far, and a computer backup reports a damaged plugin database instead of calling it verified.
