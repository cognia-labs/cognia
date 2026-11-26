---
"cognia-next": patch
---

Capture comparisons and budgets no longer treat a quiet interval as missing data. An interval with no long task, network request, interaction, app operation or chat turn was measured, so it now counts toward coverage instead of pushing two healthy captures below 90%. Because a covered capture can still hold only a few events, comparisons and budgets also ask for at least 10 samples per capture and say how many each capture has.
