---
"cognia-next": patch
---

Close remaining QQ Official Bot audit edge cases and UI wiring gaps: keep pre-send upload 503s retryable in `deliverWithReceipt`, classify QQ HTTP-200 business errors cleanly during late C2C stream fallback, scope the native QQ upload `file_info` cache by credential with bounded per-part transient retries, preserve Gateway `selfId` and sequence ordering across RESUME, fail closed on unknown `im.reply_privately` message IDs, surface typed QQ recall outcomes through `ConnectorBus.deleteOutbound`, and wire QQ webhook readiness, 50-reply opt-in, group auto-speak filters, and cross-app group links into the Settings and Conversation Override UI.
