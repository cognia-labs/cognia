---
"cognia-next": patch
---

Issues and projects keep their work straight: a paused, completed or canceled project no longer lets wakeups, IM cards or plugins start agent runs (held wakeup input is sent once the project reopens); a project's milestone only plans that project's issues; a deleted project's key can be reused without old links like `MERC-1` opening another issue; deleting a project or a sub-issue unlinks surviving issues and rechecks their parent; blocker loops are refused; Lark tasklists and Bitable tables bind once and unbind; edits to different project fields made at once no longer overwrite each other.
