# Evidence ledger: Mobile first tap and desktop regressions

- Status: verifying
- Lane: standard
- Created: 2026-12-31
- Updated: 2026-12-31
- Related: b42fe6b4cb, ADR-0014, ADR-0270

## Original request

> 启动瞬间的点击会丢。通知链接不受影响。trace-drilldown.spec.ts:145 还在检查旧文案。shared-chat.spec.ts:143 不稳定，换回原来的测试辅助代码也一样。

## Knowledge

| ID  | Statement                                                                                                                            | State    | Basis                                                                                                                                                                            | Depends on |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| O1  | The route boundary allows an unknown target. The paired phone then publishes a connecting target.                                    | Verified | SurfaceAvailabilityBoundary and CompanionBootProvider on 2026-12-31                                                                                                              | -          |
| O2  | Both trace rows translate the operation and retain a raw title.                                                                      | Verified | TraceRow, WaterfallRow and useSpanLabels on 2026-12-31                                                                                                                           | -          |
| O3  | Shared Send fails intermittently.                                                                                                    | Observed | User report on 2026-12-31                                                                                                                                                        | -          |
| O4  | Concurrent suites can share the first process's port by mistake. After that process exits, the private turn fails before conversion. | Verified | Two Chromium traces on 2026-12-31 recorded connection refused at the mock messages endpoint. Three busy-port tests resolved instead of rejecting before the fix.                 | -          |
| O5  | Reading the phone's saved mode can fail before the pairing is known.                                                                 | Verified | The wiring review identified the failed mode read in companion-boot-provider.test.tsx. A new boundary test reproduced the misleading pairing action.                             | -          |
| O6  | The invitation test mistook an old conversation's reply for a new reply.                                                             | Verified | The guest's echo assertion passed at 97423 ms in the Chromium trace. The mock received that private prompt at 98081 ms. The sharing summary still belonged to the previous view. | -          |
| O7  | The shared mobile stage store imports only performance utilities.                                                                    | Verified | The first module audit traced the route boundary to the boot shell. The store's only import is lib/perf/app-timing.                                                              | -          |
| G1  | Preserve the first selection and the notification link, and check both desktop contracts without retries.                            | Agreed   | User findings on 2026-12-31                                                                                                                                                      | -          |

## Problem frame

A list tap belongs to the mounted route, while the notification names its session in the URL. Verify the first interactive render, both labels and the identity of the message sent to Request AI.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                       |
| ------------ | ------ | ----------------------------------------------------------------- |
| scale        | low    | One route boundary and focused browser journeys.                  |
| technical    | low    | Existing surface policy and boot signals.                         |
| coupling     | medium | The app frame serves three platforms.                             |
| requirement  | low    | No lost taps or repeated sends.                                   |
| verification | medium | Boot ordering and intermittent failures require browser evidence. |
| risk         | medium | Blocking the wrong route can hide recovery controls.              |

## Risks

| ID  | Risk (impact)                                          | Severity | Source            | Claim                                                          | Refuted by                                                              |
| --- | ------------------------------------------------------ | -------- | ----------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| R1  | A premature mount drops the selection.                 | medium   | O1                | The first row opens its detail.                                | Detail vanishes or the route mounts before the Host can serve it.       |
| R2  | A broad gate disables recovery.                        | medium   | Surface contracts | Local and cached screens remain usable.                        | Offline settings, standalone files or linked sessions are inaccessible. |
| R3  | An assertion hides a regression.                       | medium   | O2, O3            | Labels, message count and queue identity are checked.          | Stale labels, duplicate send or wrong message ID.                       |
| R4  | A test depends on the lifetime of a different process. | medium   | O4                | A busy port triggers the existing fallback in global-setup.ts. | A second mock reports the first mock's port or fails to start.          |

## Verification obligations

| ID  | Risk   | Method                                       | Independence | Evidence                                                                                                                                                                                                                                   | Coverage                                                                                                                 | Status |
| --- | ------ | -------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------ |
| V1  | R1, R2 | Mounted boundary and route tests             | tool         | pnpm test, 195 passed across the boundary, remote page, boot stages, companion provider and two test helpers. The boundary mounted the session controls early and exposed Files before the fix.                                            | Target transitions, link and recovery                                                                                    | passed |
| V2  | R1, R2 | Static mobile Playwright                     | tool         | Pixel 7 passed 7/7 including standalone files, Fleet, offline navigation, notifications and both session paths. iPhone 13 WebKit passed both session paths. A delayed feature manifest kept the controls out of the page until connection. | Injected Capacitor and mock Host. The session spec blocks service workers so WebKit sends Host calls through Playwright. | passed |
| V3  | R3     | Static Chromium Playwright and repeated Send | tool         | The trace list failed on the old label before the edit. Both desktop specs passed 5/5 after the fixes. Send passed 16/16 more runs with three workers and the invitation passed 3/3 with two workers. No retries.                          | Mock collaboration and model                                                                                             | passed |
| V4  | R4     | Busy ports and repeated Chromium Send        | tool         | mock-ports.test.ts passed 3/3. Setting E2E_V2_PORT, E2E_ANTHROPIC_PORT, E2E_LARK_PORT and E2E_VECTOR_DB_PORT to the same port passed 6/6 with one worker and no retries.                                                                   | Three listeners and the shared mock fleet                                                                                | passed |
| V5  | R1, R2 | Wiring, test coverage and locale review      | subagent     | Reviewers traced AppFrame to the boundary, verified the existing keys in both locales and identified the failed mode read and the need for a cold session link test. V1 and V2 cover both findings.                                        | Source paths and co-located tests                                                                                        | passed |

## Decisions

| ID  | Date       | Decision                                                                                                                                             | Action    | Based on   | Reversal trigger                                                               |
| --- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------- | ------------------------------------------------------------------------------ |
| D1  | 2026-12-31 | Reproduce the first interaction and inspect failed desktop traces.                                                                                   | diagnose  | O1, O2, O3 | A failure earlier in setup.                                                    |
| D2  | 2026-12-31 | Hold only blocked mobile routes while the target is unknown. Show pairing only for a confirmed unpaired device.                                      | implement | O1, O5     | A local or cached route waits, or a failed mode read offers pairing.           |
| D3  | 2026-12-31 | Verify the localized trace label and raw title in both views. Propagate listen errors to the existing fallback.                                      | implement | O2, O4     | Independent listeners still interfere or a different error appears in a trace. |
| D4  | 2026-12-31 | Give the second private conversation a different prompt. Require an exact echo in the conversation log and wait for Send before opening the summary. | implement | O6         | A previous conversation can still satisfy the assertion.                       |
| D5  | 2026-12-31 | Assign the mobile stage store to runtime alongside the boot capability registry. Keep startup orchestration in the shell.                            | implement | O7         | The store starts importing shell code.                                         |

## Residual risks

| ID  | Residual                                                       | From   | Why still open                                                                                                               | Next action                                                                        | Status |
| --- | -------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------ |
| X1  | The original intermittent Send failure may have another cause. | R3, R4 | The reported run has no trace here. Before the fix 14 isolated runs passed and two concurrent runs lost the mock connection. | Compare the first failed assertion and the model request in any new failure trace. | open   |
| X2  | Native launch and notification delivery remain unverified.     | V2     | Playwright exercised browser engines, injected device APIs and a mock Host.                                                  | Check a cold launch and a real notification on a paired device with a slow Host.   | open   |

## Outcome

| ID  | Signal                                        | How / when measured               | Result                                                                                                                                                                  | Status |
| --- | --------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| M1  | The first tap and both desktop flows succeed. | Focused static runs on 2026-12-31 | 9 mobile and 5 desktop checks passed. Both session links and manual selections reached the detail. Send emitted one new message and Request AI referenced that message. | met    |

## Checks in the shared checkout

- The static E2E build generated 138/138 routes. Scoped ESLint and Prettier, changeset validation, locale generation, key checks and sorting passed.
- The latest root typecheck reported 18 errors in agent tasks, issues, memory and plugin tests. None named a file in this change.
- The separate surface contract inventory test failed at `lib/runtime/surface-contract.test.ts:78` because `/share/import` lacks a classification. The other 35 passed.
- The co-located test audit flagged `use-access-requests.ts`, `continuation.ts` and `upsert-message.ts`. The E2E audit flagged `safe-area.spec.ts`, `twin-sources.spec.ts` and `pwa-script-cache.spec.ts`. Neither reported a finding in the changed paths.
- After D5 the module audit no longer flagged the boundary. It still reported two browser ownership errors, two dependency direction errors in artifacts and scheduler, and four public API violations in artifacts and issues.

## Reproduction

Build with `pnpm test:e2e:build` and run from the root. To exercise fallback, give the four mock port variables in V4 the same free port. Set them all to zero to allocate separate ports.

```sh
export PLAYWRIGHT_STATIC=1 PLAYWRIGHT_REUSE_SERVER=0
pnpm exec playwright test --retries=0 --workers=1 --project=mobile-pixel-7 tests/e2e/mobile/{remote-session-control,fleet-control,offline-host-surfaces,files-library,local-notifications}.spec.ts
PLAYWRIGHT_MOBILE_IOS=1 pnpm exec playwright test --retries=0 --workers=1 --project=mobile-iphone-13 tests/e2e/mobile/remote-session-control.spec.ts
pnpm exec playwright test --retries=0 --workers=1 --project=chromium tests/e2e/web/shared-chat.spec.ts tests/e2e/observability/trace-drilldown.spec.ts
pnpm exec playwright test --retries=0 --workers=3 --project=chromium --repeat-each=16 tests/e2e/web/shared-chat.spec.ts:143
```
