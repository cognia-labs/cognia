---
"cognia-next": patch
---

Harden Inbox draft approvals, cross-shell relay convergence, triage concurrency, unread counts, and collapsed notice focus (F01, F02, F04–F15): validate and attach delivery targets on workflow drafts, enforce draft TTL expiry and atomic outbound-queue/draft transitions, derive UUID idempotency keys for relayed draft decisions, restore pending drafts after deadlettered or unsent-withdrawn relays, accept id-less human takeover on the Host override validator, serialize label/status/snooze mutations and fence Undo preconditions, hold override sync cursors across deferred rows, scope the mobile Inbox unread dot to platform-bound conversations in the active workspace, report truthful queued vs delivered draft copy, bind draft editors to draft identity, and mark collapsed notices inert.
