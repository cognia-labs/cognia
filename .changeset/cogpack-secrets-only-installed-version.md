---
"cognia-next": patch
---

Cogpack import: secrets typed into the import dialog are saved only to a plugin version the import actually left in place, and only for fields that version keeps as secrets. A failed upgrade no longer hands them to the previous version, and the result lists any secret that was not saved and why.
