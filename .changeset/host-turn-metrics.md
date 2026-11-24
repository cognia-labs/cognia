---
"cognia-next": patch
---

A Host's `/metrics` now counts settled chat turns by runtime, outcome and failure class (`cognia_turns_total`) and records how long each phase took from the Host accepting the send (`cognia_turn_phase_seconds`), on headless and desktop Hosts alike.
