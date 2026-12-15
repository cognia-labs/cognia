---
"cognia-next": patch
---

CLI: while a reply streams with the typing reveal on, each batch of text now shows up in the frame that delivers it. Previously every batch drew a frame with nothing new, and the typing timer drew the text in a second frame. Streaming now draws about a sixth fewer frames, and the first words of a reply appear one tick sooner.
