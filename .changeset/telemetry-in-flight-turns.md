---
"cognia-next": patch
---

A Host's metrics now show turns that never finish: `cognia_turns_in_flight{phase}` counts the sends each phase holds and `cognia_turns_in_flight_oldest_seconds{phase}` shows how long the oldest one has waited, so a stuck turn appears as an age that keeps climbing. A browser or desktop client calling another Host now adds the `traceparent` trace header only when that Host says its CORS preflight allows it, so traces join across Hosts without older Hosts refusing the call.
