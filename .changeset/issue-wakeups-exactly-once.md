---
"cognia-next": patch
---

Issue wakeups no longer lose or misdeliver what they waited for: an input that arrives while another is delivered is kept, a trail entry written just before a restart is replayed, a rule that watches another issue is released when its own issue is free, a cancelled fire starts nothing, and a hand-off whose sub-issues were reopened is not sent.
