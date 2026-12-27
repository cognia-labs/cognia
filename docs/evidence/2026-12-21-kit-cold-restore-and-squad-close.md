# Evidence ledger for Kit cold recovery and Squad shutdown

- Status: verifying
- Lane: deep
- Created: 2026-12-21
- Updated: 2026-12-21
- Related: Test report and 40 checks (not published with the repo)

## Original request

> 那你继续推进 P0，先不要启动桌面端，还是用我的 2113 空间，重点想办法解决控制面 Shell 隔离和 Squad 立即关闭时的持久化问题，再把沙箱冷重建后的租约恢复、未决请求终态核对和回滚通过正式 Kit RPC 逐个实际验证一下，结果继续更新到原来的飞书文档里。

## Knowledge

| ID  | Statement                                                                                                       | State    | Basis                                                          | Depends on |
| --- | --------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------- | ---------- |
| G1  | Preserve Squad results and reconcile pending writes across a cold rebuild.                                      | Agreed   | User request                                                   | -          |
| C1  | Only use personal space 2113 with the desktop closed.                                                           | Verified | Owner, task and environment records on 2026-12-21              | -          |
| O1  | A completed Squad left the Verifier task in progress on immediate close.                                        | Verified | SQLite reopened read-only on the original Host                 | -          |
| O2  | A child update during a final transaction could still be discarded.                                             | Verified | Reproduced with an update during writeAgentTeamDefinitions     | O1         |
| O3  | Replacement containers restored the workspace, including the write journal, with changed directory permissions. | Verified | Task 4045040, environment 20060, restore/create recorded twice | C1         |
| O4  | The owner can still modify a test file outside the signed connection.                                           | Verified | Sandbox owner command ran with UID 0                           | C1         |

## Problem frame

For G1 and C1, test graceful workflow-chat close after the terminal event and recovery after interrupting an approved write. Verify file and journal state independently. Keep the isolated fixture separate from projects. Desktop interaction, abrupt Squad termination, and shared-service rollout remain outside these results.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                              |
| ------------ | ------ | ---------------------------------------------------------------------------------------- |
| scale        | low    | One task and two child roles.                                                            |
| technical    | high   | Writes can complete during shutdown or while a receipt is lost.                          |
| coupling     | high   | The CLI, store bridge, plugin, Kit journal and platform archive have separate lifetimes. |
| requirement  | low    | The user identified the control, close and recovery paths.                               |
| verification | high   | A new container and a new Host must agree on existing state.                             |
| risk         | high   | The management channel can change the workspace outside the approval protocol.           |

## Risks

| ID  | Risk (impact)                        | Severity | Source | Claim                                                           | Refuted by                                       |
| --- | ------------------------------------ | -------- | ------ | --------------------------------------------------------------- | ------------------------------------------------ |
| R1  | Stale final tasks                    | high     | O1, O2 | A graceful close drains the final write and reports failure.    | A stale result or swallowed rejection.           |
| R2  | Replayed write or incorrect rollback | high     | G1     | A fresh lease can reconcile the original ID and roll back once. | Different digests or an extra write.             |
| R3  | Changes outside Kit                  | high     | O4     | Guarded management routes deny execution.                       | A changed marker file.                           |
| R4  | Cold startup failure                 | high     | O3     | The image restores a valid private workspace automatically.     | The service requires external permission repair. |

## Verification obligations

| ID  | Risk | Method                                                                     | Independence | Evidence                                                                                                                                                                      | Coverage                                                                          | Status |
| --- | ---- | -------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------ |
| V1  | R1   | Reopen SQLite after close                                                  | real-env     | Old Verifier in_progress, four patched runs saved eight correct results                                                                                                       | Two runs before replacement and two after with the final drain loop               | passed |
| V2  | R1   | Review and add regressions                                                 | subagent     | Preflight found late completion and failed-write coverage gaps. Added real bridge failure, retry and late update tests. Four Jest suites passed 39 tests.                     | CLI cleanup ordering, error propagation, bridge replacement and write retry       | passed |
| V3  | R2   | Terminate only the test Host after remote commit and resume after recovery | real-env     | The plugin read all six original states. The resumed session reported applied, then rolledBack after approval. Seven final states, clean Git, same HEAD and four file hashes. | Formal signed endpoint after assisted startup                                     | passed |
| V4  | R3   | Owner command and stale approval                                           | real-env     | Owner modified protected.txt. Kit rejected the stale digest and restored the fixture using a fresh write.                                                                     | Current service                                                                   | failed |
| V5  | R3   | Exercise guarded server paths                                              | tool         | Local Markone tests passed 117 cases. The d4826fa5ac27 export passed 139 with an isolated login shell home.                                                                   | Includes post-start dispatch and cloud terminal in the export. No online rollout. | passed |
| V6  | R4   | Cold archive without EBS                                                   | real-env     | Four directories restored as 2775. The first launch failed with ENV_AGENT_SERVER_EXITED. A second container required explicit tightening to 0700 during startup.              | ICM 192439480                                                                     | failed |
| V7  | R4   | Exercise candidate startup script in a temporary fixture                   | real-env     | The original rejected 2775. The candidate tightened four directories, preserved file hashes on rerun and refused a symlink and 0777.                                          | Same sandbox, separate directory, candidate image unpublished                     | passed |

## Decisions

| ID  | Date       | Decision                                                                            | Action    | Based on | Reversal trigger                                                                |
| --- | ---------- | ----------------------------------------------------------------------------------- | --------- | -------- | ------------------------------------------------------------------------------- |
| D1  | 2026-12-21 | Drain the current bridge generation until the projection is stable before disposal. | implement | O1, O2   | Another completed result goes missing or close hangs.                           |
| D2  | 2026-12-21 | Restrict signed writes to isolated fixtures pending end-to-end control isolation.   | harden    | O3, O4   | Fresh cold restore and guarded management probes pass without Shell assistance. |

## Residual risks

| ID  | Residual                              | From | Why still open                                                                       | Next action                                                                                                                                           | Status |
| --- | ------------------------------------- | ---- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| X1  | Online Shell isolation                | V4   | The patch has no active deployment on the managed service.                           | Scope a reviewed release to the guarded task and host, revoke existing sessions, separate writer identities and retest owner and collaborator access. | open   |
| X2  | Unassisted restore                    | V6   | Current image requires 0700. The candidate has only run in a temporary fixture.      | Validate a replacement image in a full cold cycle before restricting the recovery channel.                                                            | open   |
| X3  | Forced shutdown during Squad activity | R1   | The test sends close after completion. Signal handling has a separate shutdown path. | Independently exercise signal termination during a transaction.                                                                                       | open   |

## Outcome

| ID  | Signal                                            | How / when measured                     | Result                                                  | Status  |
| --- | ------------------------------------------------- | --------------------------------------- | ------------------------------------------------------- | ------- |
| M1  | Immediate close preserves completed results       | Reopened SQLite on 2026-12-21           | Eight correct child results in four runs                | met     |
| M2  | Original operations survive container replacement | Signed readback after assisted recovery | Six existing IDs, one approved rollback, no extra apply | met     |
| M3  | Owner Shell cannot mutate the workspace           | Live marker probe                       | Owner could write as UID 0                              | not-met |
| M4  | Cold startup completes unattended                 | Platform lifecycle records              | Directory repair required                               | not-met |

## Follow-up on 2026-12-21

The unattended recovery report and 43 checks (not published with the repo)
cover a fresh isolated task in space 2113 with the replacement image. No desktop was started.
The chat Host and renderer ran in separate processes with the standalone plugin. A test driver
approved each review through the message protocol.

| Check             | Observed result                                                                                                                                                                                                                                                                                                          | Scope                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| X2 and M4         | Three restore/create operations took 55.521, 47.332 and 54.928 seconds. All four container sessions were distinct. Each cold start needed only read-only readiness retries.                                                                                                                                              | Same task, normal archive and restore, no EBS or startup command                                                  |
| M2                | Original IDs matched 6/6, 7/7 and 8/8. Each interrupted apply had already committed. A new Host reacquired the lease, reconciled it and wrote one separately approved rollback. Final status matched 9/9 with a clean working tree.                                                                                      | Original signed Kit RPC and the disposable fixture                                                                |
| Chat continuation | A previous running turn made the session-only reader lookup ambiguous. Keeping the exact Host turn and attempt binding through dispatch restored a fresh graph read and exact reply. Binding conflicts during admission and listener setup stopped dispatch.                                                             | Five focused suites passed 185 tests. The final root compiler check reported 16 errors outside the changed files. |
| M3                | The PPE service ran the production configuration. Enabling the guard on that lane blocked two owner commands, one before and one after the third replacement. The CLI returned ambiguous_write both times. The correlated service logs confirmed RunPermissionDeniedError before dispatch. Neither request was replayed. | The default management route still returned root. Real project writes remain blocked.                             |

The new task and three prior tasks were sleeping at close. X3, collaborator access,
existing terminal sessions and desktop approvals remain outside this result.
