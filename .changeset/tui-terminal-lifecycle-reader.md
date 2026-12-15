---
"cognia-next": patch
---

TUI robustness: the terminal is restored (screen, mouse, paste mode, cursor) when startup fails or a second interrupt arrives, the last database write is flushed even when the UI exits with an error, the find bar and backend fallback notice are translated, and the session list reuses saved summaries instead of rereading every transcript.
