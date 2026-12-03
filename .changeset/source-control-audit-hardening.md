---
"cognia-next": patch
---

Harden Source Control, Companion Git RPC, Unified Review, and Agentic Delivery across the 40 audited defects:

- Enforce Git CLI option/pathspec boundaries, `.git` metadata discard guards, POSIX backslash path preservation, linked worktree common-dir authorization and file watching, and structured `git:<kind>` error propagation over HTTP and WebRTC Companion transports.
- Bind destructive SCM confirmations (force push, discard, restore, branch force-delete, hard reset, worktree branch deletion) to immutable target snapshots and explicit force-with-lease OIDs; preserve quick-commit drafts and Git identity prompts; fix rename staging/unstaging/preview, binary and modify/delete conflict resolution, line-level 3-way conflict merging, immutable stash OIDs, atomic stack pushes, interactive rebase plan/reword/merge guards, repository-switch loader races, pinned timeline pagination, stale diff error banners, atomic server-side full diffs, and disambiguated/pinned ref comparisons.
- Harden Agentic Delivery and PR workflows: require matching receipt on `already-closed` obligation settlement, isolate P07 publish approvals from P08 merge acceptances, verify remote PR state before `pr-reviewed` completion, detect `pushUrl` repository mismatches, push actionable approval cards on outbound-held PR publishes, handle merged-receipt-pending recovery, classify GitHub merge-queue/branch-protection refusals, and lock Unified Review bundles to immutable loaded snapshots with safe multi-repo retries.
