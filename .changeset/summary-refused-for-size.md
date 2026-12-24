---
"cognia-next": patch
---

When a model provider refuses the request that summarizes a long conversation because it is too long, Cognia now splits it into smaller parts and tries again instead of giving up, and a "too many tokens" rate limit is retried instead of being taken for a full context window.
