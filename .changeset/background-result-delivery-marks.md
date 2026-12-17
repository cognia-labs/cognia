---
"cognia-next": patch
---

Background subagent results now reach the conversation that started them. Each delivery turn used to stall for a minute and fail with "background_delivery_durable_acceptance_unavailable", so the result stayed undelivered until the conversation was reopened, and failed again then.
