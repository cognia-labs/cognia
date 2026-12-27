---
"cognia-next": patch
---

Workflow file and Git steps work only in the folder of the workspace they name, or of the run's own workspace. A step whose workspace is missing or has no folder stops with an error instead of using another repository. The Create branch step no longer reports success for a branch it did not create, and Append to file keeps every line when several steps write to the same file.
