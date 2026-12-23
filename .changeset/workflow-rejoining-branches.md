---
"cognia-next": patch
---

Workflows: a step that several paths lead to now runs whichever path was taken, instead of being skipped along with everything after it while the run still reported success. This covers an if-then that rejoins the main path, an error branch that rejoins it, several triggers wired to one step, and the same shapes inside a loop; "Run from here" and "Run this step" also work below a trigger that a manual run does not fire.
