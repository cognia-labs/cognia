---
"cognia-next": patch
---

Harden logging privacy, desktop/CLI/mobile pipelines, and `/logs` diagnostics: fail-closed `maxDepth` redaction with whole-word secret-key matching (eliminating 12 over-redacted diagnostic fields and closing `web-search`/deep-link query leaks), unify desktop log directory and `tauri-plugin-log` wire/file parsing with bounded rotation and redaction for `cognia-structured.log`, remove duplicate `IndexedDBTransport` retention clobbering, fix CLI `--verbose` and `cognia logs` tail/export/doctor, align Android/iOS crash redaction (API 24+ safe), wire `@cognia/diagnostics` actions into `/logs` `LogDetailPanel`, migrate 250+ high-volume raw `console.*`/`eprintln!` sites onto structured loggers, and guard migrated modules with ESLint `no-console`.
