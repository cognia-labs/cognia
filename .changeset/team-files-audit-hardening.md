---
"cognia-next": patch
---

Hardened Team Files reliability, authorization, transfer safety, and listing performance across the collaboration server, web/desktop UI, and CLI:

- **Safe deletion & Trash consistency**: Permanent delete now requires entries to be in Trash and checks `baseRevision`; PostgreSQL sweep locks candidate rows with `SKIP LOCKED` and re-verifies Trash/pin conditions; UI Empty Trash uses `DELETE /trash` atomically; batch actions surface partial results with Undo/Retry and refresh immediately.
- **Upload/download integrity & cancellation**: Retrying an upload preserves task identity (`uploadId`, original precondition, and digest) so lost completion receipts never overwrite newer versions; cancelling during finalization reconciles with server commit state and aborts server uploads cleanly; local sink write errors no longer double-hash or falsely reset downloads; concurrent CLI downloads to the same path use isolated per-transfer temp files, re-verify SHA-256 on disk, and publish atomically.
- **Authorization, scope, and rollout enforcement**: Upload completion re-checks membership, role, token validity, org policy, and quota atomically; emergency rollout stops block in-flight parts and assembly; scope/account/org/sign-out transitions immediately clear stale workspace caches and active Team Files views, and 403/401/404 denials clear stale directory metadata.
- **Performance & scale**: First-page immediate listing with on-demand paging, cursor rename reconciliation, `sinceSeq` idle refresh coalescing, `foldersOnly` folder-picker queries, single-request `?include=teamFiles` workspace discovery, inline local-storage assembly hashing, bounded-concurrency agent run-input staging, and O(N+M) linear folder merge with nested folder case canonicalization.
