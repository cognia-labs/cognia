---
"cognia-next": patch
---

Reading a QQ (OneBot) conversation back no longer leaves out part of a page: when the limit falls inside a page, the messages left out are the oldest, and the next request goes on from there.
