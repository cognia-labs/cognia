---
"cognia-next": patch
---

Chat response time now starts when you send a message, including any wait in the queue, and the first response is the first frame that can show the reply's text: a tool call or reasoning arriving first no longer counts. The response stream no longer includes the final save, and performance captures record each turn phase (admission wait, dispatch, first text, first visible text, stream, final save, whole turn) as a distribution you can compare and budget.
