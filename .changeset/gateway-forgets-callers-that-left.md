---
"cognia-next": patch
---

The model gateway no longer counts requests whose client disconnected while waiting for a free slot. Before, after enough of these, it refused new requests at once whenever its limit was reached, until it was restarted.
