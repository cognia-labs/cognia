---
"cognia-next": patch
---

Plugin SDK: `ctx.backup.create` and `ctx.backup.validate` return an `OpaqueBackupPackage`, whose manifest is typed and whose payload is `unknown`. The SDK no longer ships the app's backup data model (the row shape of every table), which changed its published types with every database change. Passing a package to `serialize`, `restore` or a backup destination works as before; a plugin that read fields inside the payload now has to check them itself.
