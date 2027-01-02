---
"cognia-next": patch
---

WASM plugins start again by themselves after a call that failed, timed out or was cancelled, and their editor providers work. `cognia plugin lint` and `build` refuse a WASM API version the app does not load.
