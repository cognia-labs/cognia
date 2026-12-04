---
"cognia-next": patch
---

Plugins: when a running WASM plugin's write permission is revoked, expires or is granted, the plugin is restarted with the new access before its next call, so the folders you approved for it are no longer left writable after a revocation.
