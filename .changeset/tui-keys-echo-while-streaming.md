---
"cognia-next": patch
---

CLI: keystrokes typed while a reply streams show up right away instead of waiting about 40 ms for the next frame. Streamed text now reaches the screen at most 30 times a second while key echoes can draw at up to 120 frames a second, and while the fullscreen transcript follows the tail, each streamed delta is drawn in one frame instead of two.
