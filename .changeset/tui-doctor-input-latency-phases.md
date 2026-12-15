---
"cognia-next": patch
---

CLI: `/doctor` now shows where input latency goes: how long a key waits from stdin to the frame that shows it, how many keys wait, the time spent in key handlers, Markdown tokenizing, synchronous disk reads and terminal writes (with frame sizes), and event-loop stalls over 50 ms charged to the phase that ran them. Only durations and counts are kept, never prompt or reply text or paths.
