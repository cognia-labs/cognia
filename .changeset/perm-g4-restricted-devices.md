---
"cognia-next": patch
---

Restricted paired devices can no longer hold a Host-level grant, a workspace grant only covers the folder it was made on (the device console flags a moved workspace and offers to grant again), the desktop's own device console manages workspace grants over its IPC, a revoked device's signaling registration is cleaned up even after a failed or interrupted revocation, and re-saving a browser's unchanged permissions no longer drops its connection.
