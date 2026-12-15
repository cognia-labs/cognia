---
"cognia-next": patch
---

TUI rewind: every turn gets its own checkpoint, `/rewind` with no argument lets you pick the turn and then the scope (conversation, files or both), a Claude-agent conversation is cut back without losing what the earlier turns said (the next reply forks from the kept turn), and a cut that cannot be made losslessly is refused with nothing changed instead of silently dropping history.
