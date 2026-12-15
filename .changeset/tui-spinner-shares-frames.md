---
"cognia-next": patch
---

CLI: spinners and elapsed-time counters no longer draw frames of their own while a reply streams. Their ticks now ride along with the frames that draw the streamed text, keeping their usual pace, so streaming draws about a fifth fewer frames.
