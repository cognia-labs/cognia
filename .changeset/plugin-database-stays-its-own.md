---
"cognia-next": patch
---

A plugin can no longer use its database to open other SQLite files on the computer. Before, a plugin with permission to read its own database could attach any other one, including Cognia's, and read or change it, or write a copy of its data anywhere. Plugins also can no longer change SQLite settings that apply to the whole app.
