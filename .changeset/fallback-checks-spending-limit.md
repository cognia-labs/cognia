---
"cognia-next": patch
---

When routing falls back to another provider, it now checks that provider's spending limit and plan usage first, skips the ones that are over, and asks once when all of them are.
