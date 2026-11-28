---
"cognia-next": minor
---

Add cloud-document comments, anchors, and write workflows across Feishu and Google Workspace:

- Add a dedicated **Comments** view in the right-hand cloud document panel with anchor badges (exact, embedded-parent, quote-only, stale/deleted), jump-to-snapshot context highlighting, inline replies, resolve/reopen, Google Docs `SUGGEST` mode edits, and dual-status receipts for partial-success updates (`commentUpdateState`).
- Replace Feishu legacy v1 document search with Search v2 (`POST /open-apis/search/v2/doc_wiki/search`) so search hits carry trusted Feishu URLs, add Drive v1 REST comment read/write support on `larkDocsProvider`, and register all 6 `lark-cli` comment skills (`list_comments`, `batch_query_comments`, `add_comment`, `add_reply`, `resolve_comment`, `restore_comment`) with HITL confirmations.
- Integrate Google Docs and Sheets structured comments and anchors REST APIs (GA 2026-09-30), Google Docs `writeMode: "SUGGEST"`, and 5 built-in `google.docs.*` agent skills while keeping legacy read-only Google connections working for read operations.
