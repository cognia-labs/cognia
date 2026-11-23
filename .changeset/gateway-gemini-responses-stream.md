---
"cognia-next": patch
---

Streaming a Gemini model through the local gateway's `/v1/responses` endpoint now delivers the answer. Before, every such stream ended as `response.failed` with no text, even when Gemini had answered in full.
