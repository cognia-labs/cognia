---
"cognia-next": patch
---

CLI TUI (fullscreen): a long streaming reply no longer slows down as it grows. The reply is laid out as the transcript block it becomes and only its rows near the viewport are drawn, so an append to a 2,000-line reply costs what one to a 100-line reply does. While you are scrolled up, the "new" count in the hint grows as the reply streams in, appends never move what you are reading, and committing the reply no longer shifts the view.
