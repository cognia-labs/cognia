# Evidence ledger: workflow dispatch identity

- Status: verifying
- Lane: standard
- Created: 2026-12-20
- Updated: 2026-12-20
- Related: ADR-0198, ADR-0243, P0 verification notes (an external document, not published with the repo)

## Original request

> 那你继续推进 P0，先不要启动桌面端，还是用我的 2113 空间，重点把工作流插件权限分离和父子执行身份绑定接入 Cognia 正式代码，解决这 61 秒的等待问题，再通过正式 Kit RPC 逐个实际验证一下，结果继续更新到原来的飞书文档里。

## Knowledge

| ID  | Statement                                                                                                       | State    | Basis                                                                                                                          | Depends on |
| --- | --------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| O1  | An unrelated connector decision prevented graph reads. A dispatch job belonged to the parent session.           | Verified | 2026-12-20 focused failing tests in invoke-plugin-tool, agent-chat-send and agent-executor                                     | -          |
| O2  | Three earlier slow traces logged a persist timeout between close and send.                                      | Observed | P0 previous round wf3 and wf4 debugger, wf5 designer                                                                           | -          |
| H1  | A streaming writer holding sessions waits for a separate executionRuns read blocked by a writer of both stores. | Verified | Controlled IndexedDB interleaving in messages.test.ts reproduced TimeoutError in 60023 ms. Historical traces lack lock timing. | O2         |
| G1  | Give each workflow agent a scoped read with a verifiable parent and child chain, without blocking streaming.    | Agreed   | User P0 scope, space 2113 only, Desktop closed                                                                                 | -          |

## Problem frame

Separate the Host consent decision for each bundled workflow operation and bind the fresh local turn and temporary worker to their admitted executions (O1, G1). Commit message ancestry in the writing transaction (H1). Keep paired and replay paths, the connector approval boundary, and the plugin mirror unchanged.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                   |
| ------------ | ------ | ------------------------------------------------------------- |
| scale        | medium | Four production files and four co-located suites              |
| technical    | high   | Nested IndexedDB transactions and attempt-scoped authority    |
| coupling     | high   | Chat, plugins, delegation and persistence                     |
| requirement  | low    | Four built-in roles and no Desktop                            |
| verification | high   | Live Kit RPC plus a deterministic scheduling test             |
| risk         | high   | A false grant or an unmarked message crosses a trust boundary |

## Risks

| ID  | Risk (impact)                                                | Severity | Source          | Claim                                               | Refuted by                                                |
| --- | ------------------------------------------------------------ | -------- | --------------- | --------------------------------------------------- | --------------------------------------------------------- |
| R1  | Unintended permission escalation                             | high     | Host invocation | Only audited built-in operations narrow permissions | Spoofed owner, revoked grant or approval bypass succeeds  |
| R2  | Incorrect dispatch parent                                    | high     | ADR-0243        | Session, job, attempt and root remain correlated    | A mismatched job or replay can borrow a run               |
| R3  | A streaming flush stalls or drops personal marks             | high     | P0 logs         | Top-level writes read ancestry atomically           | Timeout, missing mark or lost reply                       |
| R4  | A local fixture or an injected binding produces a false pass | high     | P0 harness      | The child and parent return the remote nonce        | Missing Kit receipt, local decoy or missing journal chain |

## Verification obligations

| ID  | Risk     | Method                                              | Independence | Evidence                                                                                                                                 | Coverage                                                                                                                                               | Status |
| --- | -------- | --------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| V1  | R1,R2    | Focused Jest regression                             | tool         | pnpm test with the three Host suites, 192 passed before additional cases                                                                 | Scope, requestor, replay, job mismatch and failure cleanup                                                                                             | passed |
| V2  | R3       | Queue a second writer at the persistence boundary   | tool         | pnpm test -- lib/db/messages.test.ts -t "persists a bound stream" failed after 60023 ms before and passed in 29 ms after                 | Same transaction and personal mark on the saved message                                                                                                | passed |
| V3  | R2,R3,R4 | Four real app-controller dispatches with contention | real-env     | Run 3962644 in 2113, wf11, four matching parent and child graph markers, 20 overlapping writes                                           | AI SDK, Kit resource reads, isolated IndexedDB, Host plugin registration                                                                               | passed |
| V4  | R1,R2,R4 | Four unforced dispatches and three editor turns     | real-env     | Run 3962644 wf12 and sk21–23, 4/4 role checks and 3/3 staged then discarded proposals                                                    | Built-in owner with connector sending forbidden. Seven separate Host denial controls returned permission-denied.                                       | passed |
| V5  | R1,R2,R3 | Co-located and adjacent Jest regressions            | tool         | pnpm test -- --runInBand --runTestsByPath in two batches, 926 and 86 passed. DB_QUERY_BENCHMARK=1 passed separately.                     | Isolated the bridge suite after its late telemetry log failed a combined invocation. Includes wrong job, session, root, interruption and cancellation. | passed |
| V6  | R1,R2,R3 | Preflight                                           | subagent     | test-gap and pii-gate auditors found no material issues. pnpm typecheck, lint, lint:i18n, i18n:sort:check, audit:colocated-tests passed. | Shared workspace, after rebuilding local plugin-contract declarations. No desktop build or coverage run.                                               | passed |
| V7  | R4       | Independent Kit connection                          | real-env     | workspaceGitInfo and file hash checks on all five graphs before removing the synthetic repository. Run and instance report sleeping.     | Same owner only, original nine artifact paths retained.                                                                                                | passed |

## Decisions

| ID  | Date       | Decision                                                                                                     | Action    | Based on | Reversal trigger                                 |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------ | --------- | -------- | ------------------------------------------------ |
| D1  | 2026-12-20 | Scope the bundled owner at invocation and use the admitted parent job for a session-owned child.             | implement | O1,G1    | Contract or ownership changes                    |
| D2  | 2026-12-20 | Include executionRuns in top-level transcript write transactions. Keep the existing timeout and mark checks. | implement | H1       | Lock contention elsewhere or nested scope errors |

## Residual risks

| ID  | Residual                                                                            | From | Why still open                                                                  | Next action                                              | Status |
| --- | ----------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------- | -------------------------------------------------------- | ------ |
| X1  | The workspace binding and headless plugin startup still use a verification adapter. | R4   | Desktop was excluded and the production Kit workspace adapter is separate work. | Repeat in the packaged client when authorized.           | open   |
| X2  | Prior logs lack per-transaction spans.                                              | R3   | The controlled reproduction isolates one mechanism.                             | Check any new slow trace against the same stage timings. | open   |

## Outcome

| ID  | Signal                                                                                | How / when measured                                 | Result                                                                  | Status |
| --- | ------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------- | ------ |
| M1  | Each role autonomously reads a distinct remote graph with connector sending forbidden | 2026-12-20, live Kit reads during contention        | 4 of 4, lease to graph request 1064–1349 ms                             | met    |
| M2  | Each role returns the remote node to the stored parent reply after the fix            | 2026-12-20, wf11 and wf12, two checks for each role | 8 of 8, dispatch to first read request 1092–1740 ms, file read 61–73 ms | met    |
