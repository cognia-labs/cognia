# Evidence ledger: Host safe boot and pre-load plugin skipping (ADR-0260 M1)

- Status: building
- Lane: deep
- Created: 2026-11-23
- Updated: 2026-11-23
- Related: ADR-0260, `docs/plans/2026-11-23-host-plugin-agent-recovery-implementation.md`, commits 5d26a4a4f5 (ADR + plan), 377f1daf82 (S1)

<!--
Edit by hand; keep the table shapes, because `ledger.mjs check` parses them.
Status: exploring | building | verifying | closed
Lane:   standard | deep
IDs are unique across the whole file. Depends-on / Risk / From cells take
comma-separated IDs. Use "-" for an empty cell.
-->

## Original request

> 插件或 Agent 拖垮主服务后，管理员能从独立入口阻止故障插件加载、重启原 Host，并读回已持久化的对话。

## Knowledge

| ID  | Statement                                                                                                                                                                                            | State        | Basis                                                                                                  | Depends on |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------ | ---------- |
| O1  | Desktop enters the safe shell after two unhealthy starts of one build in 10 minutes; leaving the shell mounts the app and every plugin loads as before                                               | Observed     | code read 2026-11-23: `recovery.rs` HEALTH_WINDOW_MS, `recovery-boot-gate.tsx`, `use-recovery-gate.ts` | -          |
| O2  | Headless restarts never stop: systemd `Restart=always` without StartLimit, launchd `KeepAlive` without throttle, Brain backoff capped at 30 s with no count, missed pongs only mark the report stale | Observed     | code read 2026-11-23: `cognia-host-service/src/lib.rs`, `cognia-server/src/brain.rs`, `ws_bridge.rs`   | -          |
| O3  | Workflow resume, connector inbound, bot delivery, scheduler catch-up, work-submission outbox, squad recovery and background auto-resume replay at boot with no gate                                  | Observed     | code read 2026-11-23 (plan §2 table)                                                                   | -          |
| O5  | Desktop plugin enable intent lives only in Dexie (`lifecycle.intent`), unreachable without the WebView                                                                                               | Observed     | code read 2026-11-23: `manager.ts`, `lifecycle-state.ts`                                               | -          |
| O6  | Paired `plugin_set_enabled` falls back to writing `plugins.enabled` when the manager is unavailable, while restore reads `lifecycle.intent`                                                          | Observed     | code read 2026-11-23: `desktop-write-source.ts`                                                        | -          |
| O7  | One activation mark appended without fsync costs 40 µs p50, 56 µs p95, 312 µs max                                                                                                                    | Verified     | Node `appendFileSync`, 2000 runs, this Mac, 2026-11-23                                                 | -          |
| O8  | The generated `recovery-fault` manifest passes `validatePluginManifest` with no errors or warnings                                                                                                   | Verified     | `npx tsx` against `packages/plugin-contract` validator, 2026-11-23                                     | -          |
| H1  | A plugin that hangs during Brain start leaves `/readyz` at 503 indefinitely and nothing restarts the Brain                                                                                           | Hypothesized | code read: runtimes start after `hello` with no deadline                                               | O2, H3     |
| H2  | A plugin that exits the Brain makes the supervisor respawn it forever, re-running the plugin each time                                                                                               | Hypothesized | code read                                                                                              | O2, H3     |
| H3  | A frontend plugin on the headless Brain is evaluated in the Brain process with `process` reachable, so `process.exit` ends the Brain and a sync loop blocks its event loop                           | Hypothesized | code read 2026-11-23: `evaluate-plugin-bundle.ts`, `shared-modules.ts`; not run                        | -          |
| A1  | The plugin manager activates startup plugins one at a time, so a failed boot leaves one unfinished mark                                                                                              | Unknown      | to check in S3 (`restorePluginStates`)                                                                 | -          |
| Q1  | Does `ctx.fs.appendText` reach the plugin data directory on the headless Brain? The fixture's console marker covers the case where it does not                                                       | Open         | gateway path on headless not traced                                                                    | -          |
| Q2  | Which workflow makes the Brain exit reliably for R05 (`data.code@1` body calling `process.exit`)?                                                                                                    | Open         | `lib/workflow/nodes/data/flow.ts` runs bodies with `new Function` in the Brain                         | H3         |
| G1  | An admin can block a failing plugin before it loads, restart the same Host and read its persisted conversations, from an entry that works while the WebView or Brain is down                         | Agreed       | grill 2026-11-23, ADR-0260                                                                             | -          |

## Problem frame

When a plugin or an agent run takes the main service down, both hosts run the same code again on the next boot (O1, O2, O3), and on the desktop the only fault-free state is a diagnostics shell that loads everything again once left. M1 solves the critical chain only: hold the suspect plugin (or all user plugins) and every boot replay before they run, keep the Host serving and manageable while it is held, and give an admin entries that do not need the WebView or the Brain (G1). Task-level attribution, receipts, remote rescue, isolation and DR are out of frame (plan §8).

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                                             |
| ------------ | ------ | ------------------------------------------------------------------------------------------------------- |
| scale        | high   | two shells, nine slices, Rust + TS + i18n                                                               |
| technical    | medium | file policy and gates are simple; attribution across a hung WebView and a killed Brain is the hard part |
| coupling     | high   | every plugin start path and seven replay entries must call one gate                                     |
| requirement  | low    | 20 decisions settled in the grill                                                                       |
| verification | high   | only real crash loops prove it; packaged desktop and a real cognia-server build are needed              |
| risk         | high   | a gate that misses one path leaves the crash loop in place                                              |

## Risks

| ID  | Risk (impact)                                                              | Severity | Source      | Claim                                                                  | Refuted by                                                              |
| --- | -------------------------------------------------------------------------- | -------- | ----------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| R1  | A plugin start path bypasses admission and runs a skipped plugin           | high     | ADR-0260 §2 | every path that runs plugin code calls one admission check             | the fixture's marker appears in a boot that skipped it                  |
| R2  | Attribution blames an innocent plugin                                      | medium   | ADR-0260 §3 | the cost of a wrong blame is one skipped boot unless it repeats        | an innocent plugin reaches pendingQuarantine                            |
| R3  | A corrupt or foreign-owned policy file blocks boot or is silently replaced | high     | ADR-0260 §1 | an untrusted file yields the minimal decision and is never overwritten | a boot crash, or the file content changing without a person's set-aside |
| R4  | A policy written by root is refused by the service account                 | medium   | ADR-0260 §7 | new files are chowned to the directory owner                           | the service reports WrongOwner after `sudo cognia-server recovery`      |
| R5  | A boot replay re-crashes the Host after safe boot                          | high     | ADR-0260 §4 | every replay entry waits on one gate                                   | a replay runs while `replaysHeld`                                       |
| R6  | Safe boot reads as not ready and pulls the Host from routing               | medium   | ADR-0260 §6 | `/readyz` is 200 with `mode: "safe"`                                   | a 503 in safe boot                                                      |
| R7  | Activation marks slow the desktop boot                                     | low      | plan §4.2   | two awaited writes per plugin are negligible                           | desktop cold-start P95 rises measurably                                 |
| R8  | The 120 s runtime deadline kills a slow but healthy Brain                  | medium   | ADR-0260 §5 | real start times sit well under the deadline                           | baseline hello-to-ready time near 120 s                                 |

## Verification obligations

| ID  | Risk   | Method                                                                                          | Independence | Evidence                                                                                    | Coverage                                               | Status  |
| --- | ------ | ----------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------- |
| V1  | R3, R4 | Rust unit tests of the store: corrupt, group-writable, lock wait, concurrent writers, set-aside | tool         | `cargo test --locked -p cognia-observability --lib startup_policy` → 32 passed (377f1daf82) | single account; chown to another account not exercised | passed  |
| V2  | R2     | Rust unit tests of the transitions: window, escalation, release, one-shot claim and consume     | tool         | same run as V1                                                                              | pure logic only                                        | passed  |
| V3  | R1     | S3 enumeration test over every plugin start path                                                | tool         | -                                                                                           | -                                                      | planned |
| V4  | R1, R5 | Real-env scenarios R01–R05 with the fault fixture                                               | real-env     | -                                                                                           | -                                                      | planned |
| V5  | R5     | S5 enumeration test over every replay entry                                                     | tool         | -                                                                                           | -                                                      | planned |
| V6  | R7     | Measure the desktop mark IPC round trip and cold-start P95 with and without marks               | real-env     | Node append half measured: O7                                                               | IPC half not measured                                  | planned |
| V7  | R4     | `sudo cognia-server recovery quarantine` on a service-account data dir, then a service boot     | real-env     | -                                                                                           | -                                                      | planned |
| V8  | R6     | `/readyz` handler test in safe mode                                                             | tool         | -                                                                                           | -                                                      | planned |
| V9  | R8     | Baseline Brain hello-to-runtimes-ready time on a real build                                     | real-env     | -                                                                                           | -                                                      | planned |
| V10 | R1     | Fault fixture generator tests and real manifest validation                                      | tool         | `node --test tests/e2e/fixtures/recovery/make-fault-plugin.test.mjs` → 4 passed; O8         | generator only                                         | passed  |

## Decisions

| ID  | Date       | Decision                                                                                                                                                                                                                  | Action     | Based on           | Reversal trigger                                        |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------ | ------------------------------------------------------- |
| D1  | 2026-11-23 | Implement M1 as ADR-0260 decides, slice by slice                                                                                                                                                                          | implement  | O1, O2, O3, O5, G1 | a real repro shows a fault path the policy cannot reach |
| D2  | 2026-11-23 | S0 ships the fault fixture and the measurements that need no build; the crash-loop repro of each environment moves to the first slice that builds it (desktop in S2, headless in S6), before that slice's gate is written | scope-down | O7, O8             | a repro contradicts H3, H1 or H2                        |
| D3  | 2026-11-23 | Activation marks are appended without fsync: they must survive the process, not the machine                                                                                                                               | implement  | O7                 | a power-loss attribution requirement                    |

## Residual risks

| ID  | Residual                                                        | From       | Why still open                           | Next action              | Status |
| --- | --------------------------------------------------------------- | ---------- | ---------------------------------------- | ------------------------ | ------ |
| X1  | The headless fault behaviour (H3, H1, H2) is inferred from code | H3, H1, H2 | no local cognia-server build yet         | repro at the start of S6 | open   |
| X2  | Desktop mark IPC cost and cold-start impact are unmeasured      | V6         | needs a desktop build                    | measure in S2            | open   |
| X3  | Linux systemd unattended cold boot is not covered by M1         | V4         | user decision D16: deferred to before M2 | cloud host run before M2 | open   |

## Outcome

| ID  | Signal                                                                                                                                        | How / when measured | Result | Status  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------ | ------- |
| M1  | In each M1 environment, a fault-plugin crash loop ends with the Host serving the conversation from before the crash and completing a new task | S8 acceptance run   | -      | pending |
