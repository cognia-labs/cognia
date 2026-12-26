---
"cognia-next": patch
---

`memory_list` and `workflow_run_list` answer remote callers again instead of failing with an internal Host error, and `memory_list` can be read past its first page. A page size larger than a list allows no longer ends the list after one page.
