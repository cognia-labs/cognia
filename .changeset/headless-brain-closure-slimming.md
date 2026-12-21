---
"cognia-next": patch
---

Reduce headless Brain cold-start memory and startup time by severing static UI/React/hook leaks, lazy-loading headless runtimes and split i18n catalogs, code-splitting `cli.mjs` in binary/host layouts, and enforcing the closure with `audit:brain-bundle`.
