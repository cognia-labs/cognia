---
"cognia-next": patch
---

When a provider's stream breaks off or reports an error mid-answer, the local gateway now ends the client's stream with that API's own error event, so the answer is no longer cut short while looking finished. Before, `/v1/messages` sent `end_turn` and `message_stop` first, and dropped Anthropic and OpenAI error events turned into a normal ending. The failure is also recorded against the provider instead of counted as a success.
