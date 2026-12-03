---
"cognia-next": patch
---

The phone's pairing status now shows which route reaches the Host (local network, tunnel, WebRTC or relay). When this build cannot verify a local Host's self-signed certificate, it says that the Host is reached through the relay even on the same Wi-Fi. A pairing without a relay that leaves no route now gets recovery steps and a Pair again action instead of a raw transport error. A Host reached through its own custom-domain tunnel is no longer sent to the relay, or refused, because the pairing also carries a local fingerprint, and the `/me` transport row follows the Host a new pairing switched to.
