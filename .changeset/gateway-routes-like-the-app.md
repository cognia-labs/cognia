---
"cognia-next": patch
---

The local gateway now picks models the way the app does: your Auto thresholds, tiers, model prices, limits and fallback setting apply there, and so do Local providers only and your excluded providers, unless a request names the provider itself. A request on a subscription never moves to a provider that bills by use; when the plan is used up, you get the plan's error. One failing model no longer blocks the other models of its provider. A provider set up with only an API key works, and one invalid setting no longer stops the gateway from picking up the rest; Settings names what it left out.
