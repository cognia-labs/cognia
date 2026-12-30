---
"cognia-next": patch
---

Plan usage and the plan-usage guard now use only readings taken for the same account, so another account's usage no longer blocks a turn or lets one through. Reading Claude plan usage never sends a model request unless active probing is on.
