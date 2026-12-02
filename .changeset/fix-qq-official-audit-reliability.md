---
"cognia-next": patch
---

Harden QQ Official Bot reliability, streaming lifecycle, and cross-adapter connector invariants:

- Extend QQ group passive reply window to 60 minutes (keeping channel/direct and `event_id` at 5 minutes), anchor receipt timestamps to provider timestamps, isolate passive reply quotas per bot, persist them across restarts, and reserve multipart slots per attempted part instead of upfront.
- Decouple Gateway heartbeats and control frames from slow business dispatch consumers (QQ Official and Discord), classify QQ Gateway close codes with fatal handling and durable session persistence, and eliminate async stop races on Webhook listeners (QQ Official and Discord).
- Deduplicate live inbound observer notifications after durable dedup in `ConnectorBus`, harden QQ interaction ACK retry/timeout/generation fencing, fence concurrent token cache invalidations (QQ Official, WeChat OA, DingTalk), and classify QQ message recall outcomes (`40064009` / `40064010` / `40064004` / `40062003` / `50065001`).
- Fix QQ C2C streaming pre-send failure rollback, stop-during-token-fetch fencing, cancel/closePending/cross-instance cancellation, expired preview capacity accounting, uncertain fallback `platformMessageId` preservation, post-5m passive final close/fallback, and per-adapter capacity scoping across streams, references, and delivery receipts.
- Enable inbound media enrichment on headless hosts via `hasConnectorCommandInvoker`, preserve host and non-volatile query parameters in QQ/OneBot CDN cache keys, prevent stalled/aborted room-member paging from reporting `tier: "full"`, and reject immutable `scope`/`audience` changes in QQ `commands.update`.
