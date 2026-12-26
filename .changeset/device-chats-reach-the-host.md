---
"cognia-next": patch
---

Fixed chats started from a phone or a web page on a connected Host:

- Replies appear while they are written, and a tool that needs your approval shows its approval card. Before, the card never appeared in the chat and the run waited forever.
- Tools that use the network were always refused as private content. They are now refused only when the run really holds private content.
