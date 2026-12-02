---
"cognia-next": minor
---

Visual Workflows operational capabilities (Gaps 1–6):

- **Isolated failure reproduction**: Select trigger inputs and completed step outputs from any historical run, review and confirm automatic sensitive-field redaction, inspect snapshot-vs-draft differences, and open the editor with pinned repro data and a provenance banner.
- **Staging & pre-promotion gates**: Publish drafts to an isolated `staging` deployment, evaluate graph, Eval, target Host readiness, and credential availability before promotion, configure blocking promotion gates per workflow, promote `staging → production`, and run `staging` directly from the library dialog.
- **Overflow queueing & run receipts**: Configure per-workflow full-capacity behavior (`reject` or bounded FIFO `queue` with configurable max depth), drain queued runs automatically on completion/cancellation/restart, cancel queued runs directly, and view unified admission/host/version receipts.
- **Tiered run history retention**: Prune detailed step events by outcome tier (default 30 days for succeeded runs, 90 days for failed/cancelled runs, with per-workflow overrides), protect active runs and pending waitpoints, preserve run summaries with explicit `prunedAt` metadata, and show pruned-log banners and export markers.
- **500-node dense graph benchmarks**: Add reproducible sparse/dense 500-node editor benchmark harnesses (headless CLI + Playwright Chromium CPU-4x spec) covering first open, Inspector, selection, drag, zoom, ELK auto-layout, and live run event updates.
- **Unified approvals operations view**: Add `/workflows/approvals` (linked from the Workflows library with live pending counts) for cross-workflow triage, filtering, urgency badges, inline approve/reject actions, and direct run links.
