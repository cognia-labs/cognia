# Evidence ledger: browser desktop control fixes

- Status: verifying
- Lane: deep
- Created: 2026-12-13
- Updated: 2026-12-13
- Related: ADR-0020, ADR-0085, ADR-0214, ADR-0234, ADR-0242

## Original request

> 修复这些问题

## Knowledge

| ID  | Statement                                                                         | State    | Basis                                                             | Depends on |
| --- | --------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------- | ---------- |
| O1  | Old page refs reach another tab and a pending click survives cancel               | Observed | 2026-12-13 Chromium 153 local and cloud synthetic pages, 6/6 each | -          |
| H1  | A session-wide ref prefix allows two page-local generation counters to collide    | Verified | browser-service.mjs snapshot and recorded ref lookup, 2026-12-13  | O1         |
| G1  | Resolve the 68 automation findings and identify device or distribution boundaries | Agreed   | Follow-up request on 2026-12-13                                   | -          |

## Problem frame

The same target and action must survive routing, asynchronous work and rendering. A page change, handoff or failed setup must never redirect an action to a different target. Check protocol compatibility, workflow targeting and frame delivery independently. Real tenants, personal browser profiles and release publication are outside local validation.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                         |
| ------------ | ------ | --------------------------------------------------- |
| scale        | high   | Host, client, plugin, runtime and desktop           |
| technical    | high   | In-flight cancellation and page identity            |
| coupling     | high   | Protocol and static web, desktop and phone clients  |
| requirement  | high   | Shared behavior with distinct provider capabilities |
| verification | high   | Device and cloud checks need real endpoints         |
| risk         | high   | An incorrect target can receive a user action       |

## Risks

| ID  | Risk (impact)                    | Severity | Source   | Claim                                      | Refuted by                       |
| --- | -------------------------------- | -------- | -------- | ------------------------------------------ | -------------------------------- |
| R1  | Incorrect page or stale action   | high     | O1       | Handoff and page changes preserve identity | Delayed click or cross-tab alias |
| R2  | Capability and delivery mismatch | high     | ADR-0085 | Supported actions round trip               | Contract rejection               |
| R3  | Wrong desktop or workflow        | high     | ADR-0234 | Inputs and events reach their owners       | Hidden session remains active    |

## Verification obligations

| ID  | Risk     | Method                                             | Independence | Evidence                                                                                          | Coverage                                         | Status  |
| --- | -------- | -------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------- |
| V1  | R1       | Re-run Chromium and renderer regressions           | real-env     | Chromium 153, 6/6 synthetic page probes, all 299 workspace tests passed                           | Local and cloud runtime modes on one Mac         | passed  |
| V2  | R2       | Compare manifests and both contracts, test routing | tool         | 1045 commands, 119 routes, gateway 20 default and 26 with runtime, extension candidate 276 inputs | Local Host and adapters with simulated endpoints | passed  |
| V3  | R3       | Run desktop and workflow regression suites         | tool         | 63 Jest suites, 2569 passing. 1390 Rust tests passed, 14 ignored                                  | Simulated providers and native libraries         | passed  |
| V4  | R1,R2,R3 | Run live provider and device matrix                | real-env     | No deployed Host, paired phone, live Docker, E2B or Lume available                                | Physical devices, installed builds and cloud     | blocked |

## Decisions

| ID  | Date       | Decision                                                           | Action    | Based on | Reversal trigger                           |
| --- | ---------- | ------------------------------------------------------------------ | --------- | -------- | ------------------------------------------ |
| D1  | 2026-12-13 | Isolate target lifetimes and verify operations at the owning layer | implement | O1,H1,G1 | A failing real or simulated counterexample |

## Residual risks

| ID  | Residual                                      | From | Why still open                                                                                                                           | Next action                                                                                | Status |
| --- | --------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------ |
| X1  | Device delivery, load and native OS behavior  | V4   | No live provider or device run                                                                                                           | Run approved physical device and provider checks, including AX and VNC                     | open   |
| X2  | Older installed extension and plugin versions | R2   | The extension vendor refresh and plugin patch are local. The pinned extension lacks recording and network rules                          | Verify final Host inventory and publish compatible external revisions before updating pins | open   |
| X3  | Cross-platform local operations               | R3   | Linux lacks app sessions and macOS lacks window operations. UI now displays these limits                                                 | Qualify native support separately if offered on those platforms                            | open   |
| X4  | Full application type checks remain red       | R2   | Root typecheck reports 47 diagnostics in chat, search and memory files. Separate sidecar typecheck reports 4 diagnostics in AI SDK tests | Rerun both checks after concurrent changes settle                                          | open   |

## Outcome

| ID  | Signal                                                                                   | How / when measured                                                     | Result                                                                                        | Status |
| --- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------ |
| M1  | A new foreground page cannot consume the old ref and a cancelled click never fires later | Repeat original Chromium probes                                         | Passed in all six local and cloud runs                                                        | met    |
| M2  | Delayed consumers receive fresh frames                                                   | Synthetic cloud mode with 150 ms ACK delay, median of 3 runs            | 6.36 to 13.62 FPS. At most two outstanding frames                                             | met    |
| M3  | Child frames respect the page budget and retain origin                                   | 12 frames with 1500 buttons, 20 samples per run, 3 rounds in cloud mode | Median p50 13.36 to 9.46 ms at 302110 bytes. Additional fixture capped the page at 2000 nodes | met    |

## Implementation and checks

- Browser snapshots and replay use a per-page namespace and a serialized writer. Frame reads overlap within a page, and action handoff awaits cancellation. Each diagnostics reader advances its own cursor.
- The Host binds browser and desktop control to the correct session and target. It confirms input delivery where negotiated, separates human control from agent calls and passes workspace identity through workflow checks.
- AX routes focus and text-selection signals to matching active subscriptions. The worker records one post-action observation and keeps the effect unverified. Lume dispatch tests use controlled free space at 10 GiB and one byte below it. Production still reads the volume through fs2.
- The initial Q01–Q03 failures were already corrected in the shared checkout when repairs started. All three regression files passed before additional assertions. The tree changed concurrently throughout verification.
- The external browser extension test checkout passed 1782 Jest and 81 Chromium tests. A subsequent change to one Host source hash was checked against the full inventory. No sibling repository was changed or published. Latencies above measure a local Chromium process with synthetic loads, excluding public network and client paint time.
