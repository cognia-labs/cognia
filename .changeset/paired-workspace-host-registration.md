---
"cognia-next": patch
---

Complete paired workspace creation by registering newly created Host directories via `project_mutate` (idempotent by root path) and gating paired creation on `project_mutate` capability before running `mkdir` so restricted devices and older Hosts never create orphan directories (C05).
