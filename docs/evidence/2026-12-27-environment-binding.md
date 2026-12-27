# Evidence ledger: environment binding

- Status: building
- Lane: deep
- Created: 2026-12-27
- Updated: 2026-12-27
- Related: ADR-0281, docs/plans/2026-12-27-environment-binding.md

## Original request

> 第二轮又深入查了一遍。这次重点追踪了环境从配置、保存、跨设备传输，到实际执行和停止的完整链路。当前最核心的缺口在于环境定义、会话选择和实际运行实例之间仍缺少一致的绑定关系，值得作为下一轮修复的第一优先级。不要防御性编程。

## Knowledge

| ID  | Statement                                                                                                                                                                       | State    | Basis                                                                                               | Depends on |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------- | ---------- |
| O1  | 19 of the 123 cited files changed after the review. The 14 items marked "rechecked" still hold in the new code.                                                                 | Verified | 2026-12-27, file hashes and source at 2175bd4663 plus the working tree.                             | -          |
| O2  | A desktop Host ignores environments sent with `project_mutate` and answers success, so a connected device shows an edit as saved that the Host never stored. Not in the review. | Verified | 2026-12-27, `storeEnvironments` in lib/workspace/project-transfer.ts returns early unless headless. | -          |
| O3  | `localContainer` has one effect: it refuses the run when no local Docker is reachable.                                                                                          | Verified | 2026-12-27, its only readers are run-environment.ts and environment-placement.ts.                   | -          |
| O4  | Without a default, the run location uses the environment edited last, while setup and variables use none.                                                                       | Verified | 2026-12-27, `pickProjectEnvironment` against `start-session.ts`.                                    | -          |
| C1  | A device never approves its own request, so one device paired with an always-on Host needs the console.                                                                         | Verified | 2026-12-27, crates/cognia-companion/src/host_consent.rs.                                            | -          |
| C2  | About 4.5 GB of disk is free and another session uses the Rust build cache. No desktop or full server build.                                                                    | Verified | 2026-12-27, local machine.                                                                          | -          |
| G1  | Definition, choice and running instance each have one owner, and every entry point uses it.                                                                                     | Agreed   | 2026-12-27, three rounds of questions with the owner.                                               | O1,O2,O4   |

## Problem frame

Give the environment one owner (G1) and pass one fixed target through each run. The work is done when a choice made on any device is the one the Host runs, a stop before the hand-over prevents the send, and a save cannot undo somebody else's. Field support of Dev Containers (G03) and account sync of environments are out of frame.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                               |
| ------------ | ------ | ------------------------------------------------------------------------- |
| scale        | high   | 71 items across TypeScript and Rust.                                      |
| technical    | medium | Existing resolvers, transactions and routes are reused.                   |
| coupling     | high   | Chat, scheduler, Squads, hand-off, terminal and pool read the same rows.  |
| requirement  | low    | Decided with the owner, see ADR-0281.                                     |
| verification | high   | Real devices, desktop builds and remote providers are not available (C2). |
| risk         | high   | Scripts run as the owner, and a wrong target changes the wrong folder.    |

## Risks

| ID  | Risk (impact)                                                 | Severity | Source              | Claim                                                      | Refuted by                                                    |
| --- | ------------------------------------------------------------- | -------- | ------------------- | ---------------------------------------------------------- | ------------------------------------------------------------- |
| R1  | A command runs in another folder or on another Host           | high     | review B07, E07     | Every run uses the target fixed at its start               | An action of a worktree chat resolving to the source checkout |
| R2  | A stopped turn is sent anyway                                 | high     | review I01, I02     | A stop before the hand-over always prevents the send       | One ordering of stop and hand-over that still sends           |
| R3  | The upgrade weakens isolation or changes where a project runs | high     | ADR-0281 decision 8 | Every old combination maps to the same or a stricter place | A row whose converted location is less isolated               |
| R4  | A device's edit runs a script the owner did not see           | high     | host_consent.rs     | An approval is valid for one exact change                  | A save that differs from the approved one going through       |
| R5  | Two edits lose each other                                     | medium   | review H05, C03     | A stale version is refused, never written                  | A newer field replaced by an older one                        |

## Verification obligations

| ID  | Risk     | Method                                                                            | Independence | Evidence | Coverage | Status  |
| --- | -------- | --------------------------------------------------------------------------------- | ------------ | -------- | -------- | ------- |
| V1  | R1       | Tests for action target, slot, placement and Host change that fail before the fix | self         | -        | -        | planned |
| V2  | R2       | Controlled ordering tests around setup, wait, start and hand-over                 | self         | -        | -        | planned |
| V3  | R3       | Table test over every old combination                                             | self         | -        | -        | planned |
| V4  | R4       | Host test that changes the content after the approval                             | self         | -        | -        | planned |
| V5  | R5       | Two clients against one store, in both orders                                     | self         | -        | -        | planned |
| V6  | R1,R2,R5 | Real server Host with a web page: continue, change, conflict, stop                | real-env     | -        | -        | planned |

## Decisions

| ID  | Date       | Decision                                                                                       | Action    | Based on       | Reversal trigger                                        |
| --- | ---------- | ---------------------------------------------------------------------------------------------- | --------- | -------------- | ------------------------------------------------------- |
| D1  | 2026-12-27 | ADR-0281, decisions 1 to 12                                                                    | implement | G1,O2,O3,O4,C1 | The owner changes one of them                           |
| D2  | 2026-12-27 | Independent errors first, then ownership, location and UI, performance, several Dev Containers | implement | G1             | A fix in step 1 turns out to need the new Host contract |
| D3  | 2026-12-27 | Clickable prototypes before the settings page changes                                          | spike     | G1             | -                                                       |

## Items

Letters follow the review. Step is the step of the plan.

| Item | Priority | Finding                                                                                         | Evidence                  | Step | State      | Note                                                                                                       |
| ---- | -------- | ----------------------------------------------------------------------------------------------- | ------------------------- | ---- | ---------- | ---------------------------------------------------------------------------------------------------------- |
| A01  | P1       | "None" is refused by a desktop Host and collides between projects on an always-on Host          | reproduced, rechecked     | 2    | open       | -                                                                                                          |
| A02  | P1       | A project that requires a sandbox but names no place is placed differently by chat and by tasks | reproduced                | 3    | open       | -                                                                                                          |
| A03  | P1       | "Local container" can still choose a remote provider                                            | reproduced, rechecked     | 3    | open       | -                                                                                                          |
| A04  | P1       | Two folders of one agent mix up their placement results                                         | reproduced                | 1    | open       | -                                                                                                          |
| A05  | P1       | A changed remote base still looks like the same process                                         | reproduced                | 1    | open       | -                                                                                                          |
| A06  | P1       | The execution slot serializes separate worktrees and misses two SSH chats in one folder         | reproduced, rechecked     | 1    | open       | Wider than reported: every two worktree chats with one environment wait for each other.                    |
| A07  | P2       | Running one environment changes which one a project without a default uses                      | reproduced                | 2    | open       | -                                                                                                          |
| A08  | P2       | After the Host refuses an edit, the session's choice is not put back                            | read in source            | 2    | open       | -                                                                                                          |
| A09  | P2       | A disabled environment means something different at each entry point                            | unproven                  | 2    | open       | Meaning decided in ADR-0281, decision 6.                                                                   |
| B01  | P1       | The first approval does not show the script that the target system runs                         | read in source            | 1    | open       | -                                                                                                          |
| B02  | P1       | A refused approval record can still apply the workspace declaration                             | read in source            | 1    | open       | -                                                                                                          |
| B03  | P2       | A restricted repository's file is read to see whether it exists                                 | read in source            | 1    | open       | -                                                                                                          |
| B04  | P2       | A changed dependency can give an empty approval diff                                            | read in source            | 1    | open       | -                                                                                                          |
| B05  | P2       | A hidden folder becomes an ordinary one                                                         | reproduced                | 1    | open       | -                                                                                                          |
| B06  | P1       | Manual setup, actions and chats use different configurations                                    | read in source            | 1    | open       | -                                                                                                          |
| B07  | P1       | A worktree's action runs in the source checkout, and project and Host can drift                 | reproduced, rechecked     | 1    | open       | -                                                                                                          |
| B08  | P2       | The action menu can run a deleted or changed action                                             | read in source            | 1    | open       | -                                                                                                          |
| B09  | P2       | An opened terminal counts as a sent action                                                      | read in source            | 1    | open       | -                                                                                                          |
| C01  | P1       | A Squad's frozen version is overwritten by later edits                                          | read in source, rechecked | 1    | open       | -                                                                                                          |
| C02  | P2       | A version made from a proposal loses `bootstrapAgent`                                           | read in source            | 1    | open       | -                                                                                                          |
| C03  | P1       | Saving an old draft erases the latest setup result                                              | reproduced                | 2    | open       | -                                                                                                          |
| C04  | P2       | Status labels and setup reuse use different scopes                                              | read in source            | 3    | open       | -                                                                                                          |
| C06  | P2       | An unconfirmed cancel hides a real failure or timeout                                           | reproduced                | 1    | open       | -                                                                                                          |
| C07  | P2       | Two windows can install twice or interleave                                                     | unproven                  | 1    | open       | -                                                                                                          |
| C08  | P2       | The client decides the default setup policy                                                     | read in source, rechecked | 1    | open       | Wider than reported: no setting writes the policy, so nearly every environment is affected.                |
| C09  | P2       | The bootstrap implementations disagree about required outputs                                   | read in source            | 4    | open       | -                                                                                                          |
| C10  | P2       | A bootstrap path can be saved but not run                                                       | read in source            | 1    | open       | -                                                                                                          |
| C11  | P3       | Reuse paths cannot be typed line by line                                                        | read in source            | 3    | open       | -                                                                                                          |
| C12  | P2       | The reason a mise step was skipped can disappear                                                | read in source            | 3    | open       | -                                                                                                          |
| C13  | P2       | Changing the Host can leave the manager's buttons disabled                                      | read in source            | 1    | open       | -                                                                                                          |
| C14  | P3       | The derived secret name stops at the first letter                                               | read in source            | 3    | open       | -                                                                                                          |
| D01  | P1       | Persistent Docker overrides the declared work folder                                            | read in source            | 4    | open       | -                                                                                                          |
| D02  | P1       | Organization images do not match what can run                                                   | read in source            | 4    | open       | -                                                                                                          |
| D03  | P2       | A locally built image is previewed on a remote provider                                         | reproduced                | 3    | open       | -                                                                                                          |
| D04  | P2       | A cancelled task shell can still create an instance                                             | read in source            | 4    | open       | -                                                                                                          |
| D05  | P2       | Old instance keys can hold capacity after an upgrade                                            | unproven                  | 4    | open       | -                                                                                                          |
| D06  | P2       | An existing remote instance can count as gone before the first sweep                            | unproven                  | 4    | open       | -                                                                                                          |
| E01  | P2       | Finding a known project reads every other project's sessions                                    | measured                  | 4    | open       | -                                                                                                          |
| E02  | P2       | One placement reads the catalog and driver status several times                                 | measured                  | 4    | open       | -                                                                                                          |
| E03  | P2       | Provider checks run one after another, the primary twice                                        | read in source            | 4    | open       | -                                                                                                          |
| E04  | P2       | Shared Hosts probe one image serially and read a cache they cannot use                          | read in source            | 4    | open       | -                                                                                                          |
| E05  | P2       | File checks run under a global write lock                                                       | unproven                  | 4    | open       | -                                                                                                          |
| E06  | P2       | Old pool mappings stay readable                                                                 | reproduced                | 1    | open       | -                                                                                                          |
| E07  | P1       | An old request registers its placement after the Host changed                                   | reproduced                | 1    | open       | -                                                                                                          |
| F01  | P2       | The run preview uses other default rules than a run                                             | read in source            | 3    | open       | -                                                                                                          |
| F02  | P2       | Session details can show a paired device as this machine                                        | read in source            | 3    | open       | -                                                                                                          |
| F03  | P2       | Refreshing devices does not refresh granted workspaces                                          | read in source            | 3    | open       | -                                                                                                          |
| F04  | P3       | A discovery refresh starts every automatic read at once                                         | unproven                  | 4    | open       | -                                                                                                          |
| F05  | P3       | The new-environment test depends on timing                                                      | reproduced                | 3    | open       | -                                                                                                          |
| G01  | P2       | Several Dev Containers in one repository cannot be listed or chosen                             | product choice            | 5    | open       | -                                                                                                          |
| G02  | P2       | External agents and container tools support different providers                                 | product choice            | 3    | open       | -                                                                                                          |
| G03  | P3       | Dev Container lifecycle and services are supported in part                                      | product choice            | -    | not chosen | Not chosen. Recorded for later.                                                                            |
| G04  | P2       | A finished setup does not mean the instance is ready                                            | product choice            | 3    | open       | -                                                                                                          |
| H01  | P1       | Continuing on a Host loses the chosen environment                                               | reproduced, rechecked     | 2    | open       | -                                                                                                          |
| H02  | P1       | Changing the environment of a paired session changes only the device                            | read in source            | 2    | open       | -                                                                                                          |
| H03  | P1       | The same folder under another project id splits environment and session                         | reproduced, rechecked     | 2    | open       | Narrower than reported: the target refuses the conversation, but only after the other project was changed. |
| H04  | P1       | A failed project transfer leaves part of its changes                                            | reproduced, rechecked     | 2    | open       | -                                                                                                          |
| H05  | P1       | An old device's edit to B overwrites a newer A                                                  | reproduced, rechecked     | 2    | open       | -                                                                                                          |
| H06  | P2       | The former single-environment format reads as no environment                                    | reproduced                | -    | closed     | Closed. The format existed for about three hours on `dev` and was never released.                          |
| H07  | P2       | The sender can produce a list the receiver must refuse                                          | reproduced                | 2    | open       | -                                                                                                          |
| H08  | P2       | Changing one environment rewrites every row                                                     | measured                  | 2    | open       | -                                                                                                          |
| I01  | P1       | A stop while the start is stored leaves an admitted turn nobody owns                            | reproduced, rechecked     | 1    | open       | -                                                                                                          |
| I02  | P1       | A stop between setup and send is missed                                                         | reproduced, rechecked     | 1    | open       | -                                                                                                          |
| I03  | P1       | A Host without its lease still starts setup                                                     | reproduced                | 1    | open       | -                                                                                                          |
| I04  | P1       | A long setup can use up the remote context                                                      | read in source            | 1    | open       | -                                                                                                          |
| I05  | P2       | Waiting for another script can use up the request's time limit                                  | unproven                  | 1    | open       | -                                                                                                          |
| J01  | P1       | Local desktop actions ignore the script for the operating system                                | reproduced, rechecked     | 1    | open       | -                                                                                                          |
| J02  | P2       | After a Host change the same action counts as running                                           | reproduced, rechecked     | 1    | open       | -                                                                                                          |
| J03  | P2       | The stop entry cannot be reached during a reply                                                 | read in source            | 1    | open       | -                                                                                                          |
| J04  | P2       | A failed action is reported as setup and loses its output                                       | reproduced                | 1    | open       | -                                                                                                          |
| J05  | P2       | A shared Host forces a container while the device shows no sandbox                              | reproduced                | 3    | open       | -                                                                                                          |

## Residual risks

| ID  | Residual                                                                                      | From | Why still open                                       | Next action                    | Status |
| --- | --------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------- | ------------------------------ | ------ |
| X1  | Real phones, the desktop app, remote sandbox providers and organization Hosts are not checked | V6   | No device, build space or account in this round (C2) | List per step what was not run | open   |

## Outcome

| ID  | Signal                                                                               | How / when measured                           | Result | Status  |
| --- | ------------------------------------------------------------------------------------ | --------------------------------------------- | ------ | ------- |
| M1  | An environment chosen on one device is the one the Host runs, also after a reconnect | Real server Host and a web page, after step 2 | -      | pending |
