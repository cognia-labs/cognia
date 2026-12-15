---
"cognia-next": patch
---

Fix plugin API security guards, cross-plugin & cross-restart ownership isolation, native gateway defects (`window`, `fs` atomic append & base64 binary IPC, `db` isolated transactions, `network` timeout/responseType/AbortSignal, `clipboard` images, `shell` path containment & SIGTERM/SIGINT/AbortSignal, `python` default OS sandbox, `wasm` lock wait timeout), broken APIs (`export`, `notifications`, `ai`, `session`, `eval`, `permissions`, `shortcuts`, `contextMenu`, `capabilities`, `scheduler`, `ui`, `i18n`, `files`, `vector`, `logs`, `ocr`, `workspace`, `sandbox`), contract drift (`catalog.json` + baseline + generated mirrors), and active enforcement across 94/96 namespaces.
