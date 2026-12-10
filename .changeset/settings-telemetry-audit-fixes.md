---
"cognia-next": patch
---

Harden settings telemetry consent, retention, local account isolation, diagnostics, and task funnels:

- Withdraw behavior telemetry immediately on Data/global resets and quick toggles without awaiting remote delivery, prevent stale Logs drafts from re-granting withdrawn consent, persist opt-in and destination switches before activating runtime collection, fail closed on transport storage write errors across restarts, and propagate destination/consent withdrawals across windows (F01, A01, A02, A03, SC01).
- Exclude telemetry consent from Settings Profile exports/imports and preserve device-local telemetry consent during full backup restore (F02).
- Enforce local behavior-event retention on read/export and in the central storage retention sweeper even when collection is disabled or idle (F03).
- Isolate global search recents per local account across sign-out/switch/purge and avoid persisting raw chat message snippets in `localStorage` (A07).
- Fix compact `/me` telemetry discoverability and mobile/PostHog privacy copy, add per-destination PostHog probe diagnostics (with merged-project and post-save edit handling) plus a recent local behavior events preview, fix `?focus=telemetry` anchor routing and mobile focus/open tracking, tighten reportable route allowlisting, and add allowlisted settings section/search/save/provider/maintenance telemetry funnels (F04–F10, A05, A06, A08).
