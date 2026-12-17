---
"cognia-next": minor
---

Redesign chat composer recovery, follow-up suggestions, live run strip, Run Context trace inspection, and interior composer plugin slots: unify interrupted-turn recovery onto the composer's fused upper deck and single `▷` resume control with non-blocking inline safety confirmation, add configurable follow-up presentation modes (`list`, `ghost`, `cards`) plus mobile 1+N fold and `Alt+]`/`Alt+[` cycling, make the live run strip flush with conditional TTFT and opt-in idle replay, route tool/trace inspection into a new `Trace` tab inside `RunContextPanel` with automatic inline fallback on non-dock hosts, and expose bounded interior composer plugin slots (`chat.input.deck`, `chat.input.draft.actions`, `chat.input.attach`, `chat.input.activity`).
