---
"cognia-next": patch
---

Harden Desktop Pet data isolation, sync, remote care, event semantics, native window lifecycle, and sprite imports:

- Fence queued pet shop purchases, renames, cosmetic writes, and gated interactions to the originating account database and lifecycle scope so switching accounts cannot leak writes across partitions (F41).
- Read live pet rows and sync tombstones in a single IndexedDB transaction and advance host write timestamps monotonically across clock rollbacks so paired sync never drops resets or stalls cursors (F42, F43).
- Preserve unresolved remote purchase/care idempotency keys across ambiguous transport failures, require exact-key settlement for remote pet chat (removing legacy text-matching collision), and allow refresh/retry when memory-off replies arrive late (F44, F45, F46).
- Stop celebrating interrupted chats, non-zero terminal exits, or interrupted background subagents as successes; project mid-run work when enabling the pet; refresh multi-approval bubble targets and route Fleet bubbles to `/agent-runs?fleet=...`; clear active bubbles immediately on mute; and guard post-unmount TTS dispatch after async voice lookup (F32, F33, F34, F47, F48, F49).
- Replay fast overlay drags that finish before window geometry resolves, cancel stale popup opens after suspend/hide on both renderer and Rust sides, route popup hide persistence through main-window desktop settings sync, fix cold-start close and hide-before-first-paint reopen reveal, tear down and reconcile native pet windows across account lock/switch, add bindable keyboard move commands with locomotion sync, and update stale `/pet` E2E routes (F50, F51, F52, F53, F54, F55, F56).
- Support ChatGPT web `1536×1872` (9-row) sprite sheets alongside `1536×2288` (11-row) v2 atlases across import validation, persistence, cross-window mirroring, and rendering without out-of-bounds gaze indexing (F36).
- Stabilize pet slash-command, plugin API, and event-bus Jest harnesses and remove dead `activity-source` code (F40).
