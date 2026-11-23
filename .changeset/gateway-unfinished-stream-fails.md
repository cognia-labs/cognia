---
"cognia-next": patch
---

A provider stream that closes before saying the answer is finished (no finish reason, no `[DONE]` or `message_stop`) now ends in the API's own error event on every local gateway route, and the request counts as failed. Before, the gateway passed it to the client as a whole answer, with the stop reason filled in as `stop`. A stream that gives its finish reason but leaves out the terminal event still counts as finished, and `/v1/responses` now completes it instead of failing it.
