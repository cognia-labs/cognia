---
"cognia-next": patch
---

Three fixes for the local gateway when it translates between protocols:

- Parallel tool calls from an OpenAI-compatible model now reach Anthropic clients (Claude Code) as valid tool blocks, even when the calls' arguments arrive interleaved.
- `/v1/responses` sends a turn's parallel tool calls and their results to Chat providers as one turn.
- Adding a fallback that speaks a different protocol no longer stops the primary provider from serving requests it handles natively, such as Anthropic documents or Responses `background` mode.
