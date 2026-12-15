---
"cognia-next": patch
---

CLI TUI composer: what you type is what the model receives. Indentation and runs of spaces in code and paths are kept as typed, an image label typed right after a word still attaches the image, history recall keeps a long draft's images, a literal `\n` survives a restart, and lines typed into a foreground `!command` stay out of chat history. The attachments panel opens with Ctrl+X Ctrl+F and `/images` keeps the draft. `/keybind` refuses Ctrl+C and chords that clash with or shadow another binding. Terminal focus reports now reach the TUI, so notifications and clipboard polling know when you are away. A click on a tool card no longer fights a drag selection.
