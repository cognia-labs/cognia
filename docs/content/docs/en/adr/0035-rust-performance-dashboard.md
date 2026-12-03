---
title: 0035 — Rust Performance Dashboard
description: A Task-Manager-style /performance panel backed by a Rust perf subsystem — live process-tree + Tokio runtime sampling plus an opt-in span hotspot registry — for finding backend performance hotspots.
---

## Status

Accepted (2026-05-26). Superseded in implementation on 2026-08-13 by the capability-driven lease and capture model below; the original local commands remain one-release compatibility adapters only.

## Context

The app already had rich observability for *adjacent* concerns — unified logging
(`lib/logging/` + `src-tauri/src/logging/`), crash reporting (`src-tauri/src/crash/`),
connector heartbeats, Anthropic usage tracking, **frontend** perf timing
(`lib/perf/` — W3C marks, PerfHud, React.Profiler), and a `dial9-tokio-telemetry`
flight-recorder writing binary async traces to `<data_dir>/cognia/traces/`.

What was missing was a *live, Rust-runtime* view: how much CPU/memory the Rust
process tree uses right now, how loaded the Tokio runtime is, and which backend
operations are the slow ones. This ADR adds that view.

## Decision

A new Rust subsystem `src-tauri/src/perf/` plus a dedicated, Task-Manager-style
`/performance` route (guild-rail entry).

### Three data layers

1. **Process tree** (`perf/process.rs`) — `sysinfo` (the already-present `0.33`
   dep, `system` feature) samples the current PID plus every descendant
   (parent-PID walk), classified as `main` / `sidecar` (Node `claude-host.mjs`) /
   `child`. CPU is reported both raw and normalized to a 0–100 scale; disk I/O is
   derived as bytes/sec from the sampling interval. Reuses the
   `crash::system_info::gather()` host snapshot.
2. **Async runtime** (`perf/runtime.rs`) — Tokio `RuntimeMetrics` off
   `Handle::current().metrics()` (full surface available because
   `.cargo/config.toml` sets `--cfg tokio_unstable` for dial9). Headline is
   **worker busy %**, computed by diffing the monotonic per-worker busy
   durations against the previous sample.
3. **Span hotspots** (`perf/registry.rs` + `perf/span.rs`) — an opt-in,
   process-global metrics registry. Each instrumented span name accumulates
   count / errors / total / min / max plus a fixed **log-bucket histogram** for
   approximate p50/p95 (dependency-free, fixed-size — memory bounded by the
   small curated name set). Instrumentation is `crate::perf::guard("name")`
   (RAII, records on drop) / `timed(name, fut)` / `record(name, elapsed, ok)`,
   seeded at curated boundaries (`claude.send`, `ocr.extract`, `vector.query`,
   `connector.ws_send`, …) since Tauri has no generic command middleware.

### Sampler & transport

`perf/sampler.rs` composes the three layers into a `PerfSample` and emits it on
`perf://sample` ~1 Hz. The loop is **ref-counted**: started by
`perf_start_sampling` on panel mount, stopped by `perf_stop_sampling` on unmount
— so there is no sampling overhead while the panel is closed (the same model
Windows Task Manager uses). A bounded ring (`RING_CAP = 120`) backfills a freshly
opened panel's rolling graphs. Commands: `perf_snapshot`, `perf_start_sampling`,
`perf_set_interval`, `perf_stop_sampling`, `perf_hotspots`, `perf_reset_hotspots`,
`perf_system_details`, `perf_list_traces`, `perf_open_trace_dir`.

### Frontend

- Data layer: `lib/perf/backend/{types,commands,format}.ts`; live hook
  `hooks/perf/use-perf-stream.ts` (start → backfill → subscribe → rolling
  window; pause freezes the UI without stopping the backend).
- UI: `components/performance/` — `performance-dashboard.tsx` (four tabs:
  Overview graphs · Processes · Hotspots · Async Runtime), `perf-graph-card`,
  `perf-metric-tile`, `perf-overview-tab`, `perf-process-table`,
  `perf-hotspots-table`, `perf-runtime-tab`, `perf-toolbar`. Recharts +
  `useThemeColors`, matching `components/logging/log-stats-dashboard.tsx`.
- Route `app/(app)/performance/page.tsx`; guild-rail auxiliary entry; i18n under
  `performance.*` (en + zh-CN). Desktop-only: web/mobile renders an inert
  explainer.

### Explicitly rejected

- **In-process CPU sampling profiler / flamegraph.** On Windows, signal-based
  samplers (`pprof-rs`) are unavailable and carry safety/overhead risk. Instead
  the panel surfaces the existing dial9 flight-recorder trace files (open-folder
  affordance) for offline analysis and relies on the span hotspot table for live
  attribution.

## Consequences

- New per-operation visibility makes backend hotspots findable without an
  external profiler; the span layer is opt-in, so coverage grows incrementally
  as more boundaries are instrumented.
- The registry and process/runtime samplers are runtime-agnostic, so
  `cognia-server` (headless) can expose them later without rework; only the
  `app.emit` sampler is desktop-app-gated.
- Span recording is two `Instant::now()` calls plus a tiny mutex section —
  intended for coarse boundaries only, never inner loops.

## 2026-08-13 capability and evidence upgrade

`/performance` is no longer a desktop-only sampler view. It is a diagnostic
workspace with two deliberately separate source classes: the local Renderer
document and the selected execution host. Each source publishes a versioned
descriptor, capabilities, build/profile marker, independent clock origin and an
explicit connection state. Web and mobile therefore retain Renderer metrics and
encrypted captures offline; Rust/Tauri and Node/headless host sections appear
only when the selected host advertises them. Unsupported metrics are absent, not
zero.

Sampling ownership is a `PerfLease`. A visible live consumer or explicit capture
opens a lease and sends heartbeats. Normal hide/unmount closes it immediately. Only an
abnormally disconnected remote device may retain demand until the fixed 15-second
TTL. The host admits a minimum 500 ms cadence, one live and one capture lease per
device and 16 leases per host, runs one physical sampler at the fastest admitted
cadence, and down-samples per lease. Frames carry immutable target/routing,
source/session/sequence, requested and actual interval, monotonic time, missed
ticks and reset/discontinuity flags. Event subscription precedes open/snapshot.
Late target generations are rejected. Sequence loss becomes a persisted gap.

Captures are target-database evidence with account-wide quota coordination. The
target schema v160 stores structural rows, AES-GCM chunks, attachments and gaps;
the account registry v2 stores conservative quota reservations and encrypted,
immutable named budget profiles. The performance domain key is separate from
evaluation artifacts. AAD binds account, target database, capture, ordinal and
content type, and the account-security generation is checked after WebCrypto and
inside the destination transaction. Plaintext contains structural IDs, state,
timestamps, sizes, capability bits and digests only; source/build/environment,
numeric data, names and budget snapshots stay encrypted.

`.cognia-perf` v1 is the sole full-fidelity portable format. Import validates
paths, duplicates, entry count, MIME, sizes, hashes, schema and P-256 signature
before a second-pass invisible `importing` transaction becomes `ready`. Default
exports reuse crash redaction plus performance pseudonymization and exclude trace
bytes. Raw export requires an unlocked account and a second confirmation bound to
the capture digest and explicit attachment selection. Imported evidence gets a
new local ID and retains immutable origin digest/scope/trust provenance.

The information architecture is Overview, Diagnose, Resources and Captures;
existing process, managed, hotspot, runtime, system and `perf.panel` plugin
surfaces remain nested within it. Captures continue across navigation and are
controllable from the desktop status bar or mobile safe-area shell. Comparison
uses one value per valid interval and always reports median, type-7 p95, MAD,
absolute and percent delta. Budget verdicts additionally require 10 valid
intervals, 90% coverage, matching definition/unit/source/schema/cadence,
continuous incarnation, an immutable selected budget and matching environment
unless the environment mismatch is explicitly recorded.

Normal production retains lightweight Renderer instrumentation without React
profiling. `pnpm build:profile` runs `next build --profile`, marks and moves the
static artifact to `out-profile/`; Tauri always consumes `out/` and its packaging
preflight rejects a profiling marker.

## 2026-10-03 metric catalog, routing and the evidence UI

The workspace above was built, but three parts of it were not reachable or not
true:

- **The route was walled off.** The surface contract still said
  `standalone: "hidden"` and gated companions on the sidecar operation, and the
  rail entry was `desktopOnly`. Web, and a phone whose capture chip links here,
  got "needs a paired desktop" instead of their Renderer metrics. The contract
  is now `standalone: "full"`, `companion: "full"`, `offline: "local"`, and the
  rail entry shows on every shell.
- **Unsupported metrics were charted as zero.** The overview read five fixed
  process/Tokio fields from whichever history it had. On a Renderer or Node
  source those are structural zeros. `lib/perf/metric-catalog.ts` is now the
  one list of chartable metrics, each with its required capabilities, unit,
  direction and a versioned extractor that returns `null` (a gap, never a
  zero) for an unmeasured interval. The overview rail is grouped per source and
  built from the capabilities each source advertises. The Renderer collector
  advertises only what the engine measures and now measures frame rate, the
  share of each interval blocked by long tasks, and JS heap. It also seeds
  measures written before sampling began.
- **Comparison and budgets skipped their own rules.** Comparison read
  main-process CPU off any two captures without
  `assessCaptureComparisonEligibility`, and the budget service and
  `evaluateBudget` had no caller. `lib/perf/capture-analysis.ts` joins
  decrypted frames, the decrypted metadata envelope and the catalog to those
  rules. The Captures tab now offers a metric-choosable, baseline-explicit
  comparison that lists every ineligibility reason. It also adds immutable
  budget creation and a capture check that only returns pass/warn/fail when the
  rules allow.

Interaction flow:
- Tab, Resources section and overview metric live in the URL
  (`lib/perf/dashboard-url.ts`, written with `replaceState`). The capture chip
  lands on Captures, and the status-bar tiles land on their metric.
- The source card moved from Overview to Diagnose. Overview keeps a one-line
  notice, shown only when a lease issue or gaps need attention.
- Host-only sections render an explanation (no host / connecting / contended /
  not reported by this runtime) instead of disabled tabs.
- Diagnose orders what this runtime can measure first: span hotspots plus
  Renderer timings (chat-turn and React-commit User Timing).
- The toolbar's "Reset hotspots" only ever cleared graph history. It is now
  "Clear graphs", and resetting the cumulative span registry is a confirmed
  action on the hotspot table.
- Capture deletion is confirmed. Status, stop reason, trust state and error
  codes are translated.

## 2026-11-23 recording semantics and comparable evidence

A performance and observability audit (`docs/evidence/2026-11-23-performance-observability-load-audit.md`, plan `docs/plans/2026-11-23-performance-evidence-correction.md`) found that captures lost the evidence they were taken for. The rules below replace the earlier ones.

- **One bucket table for every latency.** `protocol/perf-histogram-buckets.json` holds fixed exponential bounds (about 5% relative error, 1 µs to 4 h, then an overflow bucket). Hotspots (`crates/cognia-instrument`) and the Renderer (`lib/perf/histogram.ts`) both read it. Frames carry bucket counts (`distributions`) instead of a per-second p95. A quantile is read from the merged histogram of every interval, never as a p95 of p95s, and a quantile in the overflow bucket is shown as "at least" its lower bound. The old power-of-two table stopped at 33.55 s, so 20, 60 and 120 s samples all read 33.55 s.
- **Recording merges source frames; it does not sample them.** A capture at a 2 s interval merges the 1 s source frames of each interval: counts are summed, peaks kept, histograms merged, and the frame records `sourceFrameCount`. Keeping every n-th frame used to drop the frames that held the peaks. Sources deliver every frame to every lease. A sequence gap writes the partial window first.
- **Stop keeps what was accepted.** Stop stops accepting frames, flushes the partial window, drains the write queue, and only then closes the session. A quota failure in that last write leaves the capture `failed` with stop reason `quota-exceeded`, never `ready` with 0 frames.
- **Portable captures keep their denominator.** Exports carry the capture window and its expected intervals, and imports keep them. Rebuilding the window from the first and last frame turned 10 of 100 intervals into 10 of 10.
- **Environment identity excludes the build.** Two captures are comparable when shell, OS and version, architecture, CPU model, core count and total memory match. The app build is a label, not part of the identity. Used memory, navigation timings and errors no longer change it. Renderer runtime kinds name the shell (`browser`, `tauri-webview`, `capacitor-webview`).
- **One CPU convention.** The Node host follows the Rust sampler: raw CPU is a share of one core (two busy cores on eight read 200), and normalized CPU is a share of the machine (25). A process incarnation is its PID and start time, so clock drift no longer starts a new one. The Node host no longer declares system-memory utilization, which it never measured.
- **Chat turns are phases.** The Renderer collector drains the `workflow-ai:chat:*` measures it ingests and records each chat-turn phase as a per-frame distribution (ADR-0127, 2026-11-23 amendment). Re-subscribing reads only measures that ended after its cursor.
- **Schema 2.** `metricSchemaVersion` is 2. Older captures show coverage as unknown and are not compared with new ones; nothing is migrated.

The desktop Rust sampler's half of "every frame to every lease" landed separately in 4640585481, after `src-tauri` compiled again.

## 2026-11-27 measured without an event

A real browser run of the rules above (ledger V9, X12) showed that a capture with a long task in 6 of its 13 intervals read 6 valid intervals out of 13 on "Longest task". The other 7 intervals were measured; they had no long task. Every metric that has a value only when an event happens behaved the same way: the longest task, and the resource, interaction, operation and chat-phase latencies. Two quiet, healthy captures could never reach 90% coverage on them.

- **Not measured and no event are different.** Such a metric names, in the catalog (`measuredBy`), the observation every interval carries when it watched for those events: the long-task count, the resource, event and operation counts, and the user-timing count for chat phases. An interval with that observation and no event is a valid interval: it counts toward coverage and adds no sample. An interval without it was not measured.
- **Statistics rest on samples.** A sample is an event for a distribution metric, or an interval that had a value for a per-interval metric. Statistics are read over samples only; a quiet interval is never a zero. The longest task is the longest long task in the intervals that had one: how often long tasks happen is the long-task count.
- **A second floor: 10 samples.** Coverage alone no longer says there is enough data, so a comparison or budget also needs at least 10 samples in each capture (`minimum-samples`, in addition to `minimum-valid-intervals` and `minimum-coverage`). The compare table shows the samples of an event metric beside its valid intervals.

Metric definition versions do not change: what `extract` reads is the same, only which intervals count as measured.
