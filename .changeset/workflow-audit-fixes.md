---
"cognia-next": patch
---

Visual Workflows reliability, history, concurrency, and diagnostics fixes:

- Fence workflow run leases atomically on terminal commits so a superseded executor cannot overwrite a newer owner's run status, preserve pending approvals and human inputs during lease handoff, commit cron catch-up watermarks only after dispatch succeeds, and guard Twin/Skill node writes against cancellation signals.
- Prevent deleting active runs during single or bulk history clears, record sync tombstones for bulk run deletions, bind clear-history confirmations to the workflow they opened on, use indexed queries for concurrency admission, run history pagination, child run lookups, and editor last-run metrics, and isolate last-run duration/error tracking across concurrent runs.
- Block deleting child workflow versions still pinned by another Workflow App release, remap child workflow references when importing bundles, detect concurrent editor saves with an option to reload the latest revision, keep dirty state accurate across undo/redo, require confirmation and preserve undo when restoring historical versions, and protect desktop/mobile auto-layout from overwriting concurrent graph edits.
- Report waiting runs as info instead of errors and open retried runs directly, distinguish draft test runs ("Test draft") from published runs in the editor and library, and surface authoritative host-missing, offline-cached, and partial-log indicators on paired run details.
