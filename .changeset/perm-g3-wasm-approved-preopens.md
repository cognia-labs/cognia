---
"cognia-next": patch
---

WASM plugins: every load now mounts only the folders you approved for the plugin. Restarts and normal activation used to mount every folder the manifest declared, including ones you had unticked at install and ones a newer version added.
