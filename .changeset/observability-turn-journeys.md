---
"cognia-next": patch
---

The trace dashboard now measures turns, not spans: request rate, error rate and latency count each conversation turn once by how it ended, so a turn's tool and model calls no longer inflate them. A window with only running or unfinished turns shows no data with those turns listed instead of 0% errors and a healthy status, cancelled turns are kept apart from failures, and a turn that stopped at a step or token limit counts as failed. Long custom ranges no longer drop their most recent data, and the last, partial bucket of a chart shows its real rate.
