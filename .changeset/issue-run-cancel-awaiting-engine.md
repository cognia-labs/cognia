---
"cognia-next": patch
---

Cancelling an issue run whose engine has not accepted it yet now keeps the issue's run lock until the engine stops what it accepts, instead of releasing it at once and leaving that work running if the stop fails. The run panel says the cancel is waiting for the engine, and a dispatch that never answers is released automatically.
