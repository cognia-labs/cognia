---
"cognia-next": patch
---

Account: a new deletion request is only offered when the identity service confirms the cooling-off period it will apply; otherwise the request is paused while reading and cancelling stay available. Session and activity lists, passkey recovery and deletion now distinguish offline, unconfirmed and unsupported services instead of reporting a generic failure, and every account-service call has a deadline.
