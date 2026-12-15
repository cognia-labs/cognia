# Evidence ledger: TUI session sidebar

- Status: verifying
- Lane: standard
- Created: 2026-12-12
- Updated: 2026-12-12
- Related: [CLI usage](../../cli/README.md#session-sidebar), [ADR-0052](../content/docs/en/adr/0052-cli-tui-fixed-region-layout.md)

## Original request

> 我想给现在的TUI界面加上类似这样的可以展开折叠的侧边列表可以吗
>
> 尝试完整实现，注意组件复用，不重复实现，注意不防御性编程
>
> 继续增加更多的功能
>
> 继续完善

## Knowledge

| ID  | Statement                                                                             | State    | Basis                                                                                      | Depends on |
| --- | ------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------ | ---------- |
| O1  | Resuming a transcript closes the existing runtime.                                    | Verified | useAgentSession.resume calls dropSession, 2026-12-12                                       | -          |
| O2  | The original chord left the draft visible with no sidebar.                            | Observed | Initial 132×32 PTY reproduction, 2026-12-12                                                | -          |
| O3  | The initial sidebar had no unread indicator, compact rows or end jump.                | Observed | Four failing assertions in SessionSidebar.test.tsx and App.test.tsx, 2026-12-12            | -          |
| O4  | The reducer creates a new completion signal per finished turn or activity.            | Verified | state/types.ts and state/reducer.ts, 2026-12-12                                            | -          |
| O5  | Grouped rows clipped long project names and required switching to identify a session. | Observed | Five failing checks for recent activity, inspection, copying and pending input, 2026-12-12 | -          |
| G1  | Switch local conversations without losing drafts or pending work.                     | Agreed   | User screenshot and implementation request, 2026-12-12                                     | -          |
| C1  | Alternate-screen layout owns the terminal.                                            | Verified | ADR-0052 and TuiViewportFrame, 2026-12-12                                                  | -          |

## Problem frame

Make sessions discoverable by project and preserve the live owner of every local turn. A writer in another terminal stays in control of its session.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                    |
| ------------ | ------ | ---------------------------------------------- |
| scale        | medium | Many transcripts, incremental summary cache    |
| technical    | high   | Simultaneous execution and approval focus      |
| coupling     | high   | Shared screen, input router, session lifecycle |
| requirement  | medium | Project grouping and live status               |
| verification | medium | Bundled CLI and scripted PTY scenarios         |
| risk         | high   | Cross-session input and cross-project trust    |

## Risks

| ID  | Risk (impact)                                       | Severity | Source | Claim                                                              | Refuted by                                     |
| --- | --------------------------------------------------- | -------- | ------ | ------------------------------------------------------------------ | ---------------------------------------------- |
| R1  | Misrouted answer or interrupted turn                | high     | O1     | Each live pane owns its runtime                                    | An answer appears in the wrong conversation    |
| R2  | Shortcut edits a draft or leaves an unusable layout | medium   | O2     | One consumer per key and a full-width narrow layout                | Stray bytes or missing draft                   |
| R3  | Misleading project or activity state                | high     | C1     | Workspace trust, live presence and historical replay stay distinct | Inherited permissions or a stale remote writer |

## Verification obligations

| ID  | Risk       | Method                                                                | Independence | Evidence                                                                                                                                                                                                          | Coverage                                                                                                              | Status |
| --- | ---------- | --------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------ |
| V1  | R1         | Deferred agents, approval, question routing and shutdown              | tool         | App.test.tsx, use-ask-user-overlay.test.tsx and conversation-sidebar.test.ts passed                                                                                                                               | Local agents, scripted turns                                                                                          | passed |
| V2  | R2         | Real Ink PTY and CLI smoke                                            | real-env     | 15 PTY cases passed across conversation-sidebar, conversation-basics and conversation-persistence. JavaScript CLI with zh-CN, 132×30, three history rows, focused then hidden, exit 0                             | Shortcuts, resizing, click, history, preference and cleanup                                                           | passed |
| V3  | R3         | Project settings and process presence                                 | tool         | use-session-workspace.test.tsx and sidebar-catalog.test.ts passed. Two Node processes observed status transitions and cleanup                                                                                     | Local host, project trust, stale PID, lease and edit persistence                                                      | passed |
| V4  | R1, R2, R3 | Deferred completion, catalog isolation, keyboard and mouse navigation | real-env     | 320 focused tests and 4 bundled PTY cases passed. The JavaScript CLI showed Chinese help and compact mode at 132×30 and exited with code 0. The terminal test waits for the compact header after switching views. | Local unread count, previous pane, paging, folds, compact clicks, filters and drafts                                  | passed |
| V5  | R1, R2, R3 | Session inspection during refresh and pending approval                | real-env     | 325 focused tests and 5 PTY scenarios passed. The built JavaScript CLI displayed Chinese details and recent activity at 132×30 and exited with code 0.                                                            | Clipboard writer and failures use injected results. Terminal tests exercise real input with scripted model responses. | passed |

## Decisions

| ID  | Date       | Decision                                                                                                                   | Action    | Based on   | Reversal trigger                                                          |
| --- | ---------- | -------------------------------------------------------------------------------------------------------------------------- | --------- | ---------- | ------------------------------------------------------------------------- |
| D1  | 2026-12-12 | Reuse the existing session hooks for each live pane and reserve replay for history.                                        | implement | O1, G1     | Cross-session replies or incompatible backend ownership                   |
| D2  | 2026-12-12 | Keep one terminal owner and reuse the chord router and measured viewport.                                                  | implement | O2, C1     | Lost input, overlapping regions or resize regression                      |
| D3  | 2026-12-12 | Track unread results locally using completion signals. Store the previous pane and compact layout on the shared workspace. | implement | O3, O4, G1 | Incorrect unread count, state leakage across terminals or lost drafts     |
| D4  | 2026-12-12 | Share the help pager and the clipboard writer. Resolve inspected sessions by ID on refresh.                                | implement | O5, G1     | Copied ID changes during inspection or viewing a session answers a prompt |

## Residual risks

| ID  | Residual                                                       | From | Why still open                                                          | Next action                                        | Status |
| --- | -------------------------------------------------------------- | ---- | ----------------------------------------------------------------------- | -------------------------------------------------- | ------ |
| X1  | External provider concurrency limits and many long-lived panes | V1   | PTY turns use scripted agents and local panes stay resident until exit  | Measure with provider-specific workloads           | open   |
| X2  | CLI-wide typecheck                                             | V3   | Concurrent changes temporarily produced diagnostics outside the sidebar | The final agent-cli typecheck passed on 2026-12-12 | closed |

## Outcome

| ID  | Signal                                                    | How / when measured     | Result                                                                                                                                            | Status |
| --- | --------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| M1  | Switch away from a pending decision and safely return     | 2026-12-12, bundled PTY | A second session completed a turn before the original approval was answered exactly once. The draft also survived a separate switch and resize.   | met    |
| M2  | Find background results and return to an unfinished draft | 2026-12-12, bundled PTY | The unread filter selected the completed session, its indicator cleared on visit and the previous pane retained compact mode and its exact draft. | met    |
| M3  | Inspect a session and return to a waiting request         | 2026-12-12, bundled PTY | The draft remained visible in details and the request was answered only after explicit confirmation.                                              | met    |
