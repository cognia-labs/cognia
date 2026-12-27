---
"cognia-next": patch
---

A paired browser or phone signs in again by itself when its Host has restarted, instead of staying disconnected until the page is reloaded. It also reconnects in seconds: requests that arrive while the Host starts wait for it, the direct connection is tried again while a relay is being opened, and a Host that stops normally hands over at once.
