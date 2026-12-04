---
"cognia-next": patch
---

Plugins: a permission you revoke, a tier you choose, and the capabilities you untick on the WASM review sheet are now saved, so a reload, restart or update keeps them instead of rebuilding the manifest's grants. A ticked dangerous WASM capability is allowed outright and reaches the native host. Revoked, forbidden and "ask" permissions are withdrawn from the native ledger.
