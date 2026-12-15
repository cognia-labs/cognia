---
"cognia-next": patch
---

CLI TUI: long sessions stay responsive. A streaming answer re-tokenizes only its open tail block, a resize lays out the rows around the reading position first and the rest in short background slices, and find counts matches per cell and builds hits only for the page it shows (`/search` lists the first 500 and says how many more there are). Find now opens a folded tool result or diff on the line it jumped to, submitting no longer moves a reader who scrolled up, and resizing alone no longer reports new lines. The legacy fullscreen renderer and its `COGNIA_TUI_RENDERER=legacy` switch are removed.
