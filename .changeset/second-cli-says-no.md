---
"cognia-next": patch
---

CLI: when another Cognia process already owns your data, commands that would save something (`/remember`, `/goal`, self-paced `/loop`, and changes to memories, tasks, skills and workflows) now say so and do nothing. They used to report success and lose the change on exit.
