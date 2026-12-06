# Evidence ledger: file work convergence

- Status: exploring
- Lane: standard
- Created: 2026-12-06
- Updated: 2026-12-06
- Related: [ADR-0267](../content/docs/en/adr/0267-file-work-happens-beside-the-conversation-and-each-capability-has-one-home.md), [plan](../plans/2026-12-06-file-work-convergence.md), commits 8d08857aac and 0371e6804a

<!--
Edit by hand; keep the table shapes, because `ledger.mjs check` parses them.
Status: exploring | building | verifying | closed
Lane:   standard | deep
IDs are unique across the whole file. Depends-on / Risk / From cells take
comma-separated IDs. Use "-" for an empty cell.
-->

## Original request

> 开始 F0 基线走查

## Knowledge

<!--
Prefix → kind: O observation · H hypothesis · G goal/outcome · C constraint
· A assumption · Q open question.
State (O/H/A/C): Observed | Hypothesized | Verified | Contested | Unknown | Invalidated
State (G):       Proposed | Agreed | Revised
State (Q):       Open | Answered
Basis: where it comes from + scope + date, e.g. "sidecar log 2026-10-21, macOS only".
-->

| ID  | Statement                                                                                                                                                                                                                                                                                                                                                         | State        | Basis                                                                                                                                  | Depends on |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | Record the "before" state of journeys A1–A4 on the desktop (D) and in a browser paired to a Host (P), so F9 can compare against it                                                                                                                                                                                                                                | Agreed       | plan §F0 and §验收脚本; user chose to start F0, 2026-12-06                                                                             | -          |
| O1  | The dead-ends listed in "F0 baseline" below exist in code: snapshot review is read-only with no open-at-line; the turn card's Undo reverts the whole run; diff chips carry the whole hunk and no comment; `@` cannot pick library uploads; ⌘K Files skips `workspace-file`; "Open in VS Code" appears only when Pro IDE is unsupported and opens the project root | Observed     | code reading at 0371e6804a by a subagent, 2026-12-06; spot-checked `editor-engine-toggle.tsx:110-113`, `turn-changes-card.tsx:160-170` | -          |
| O2  | P differs from D at six gates (G1–G6 in "F0 baseline")                                                                                                                                                                                                                                                                                                            | Observed     | code reading at 0371e6804a, 2026-12-06; G6 is only partly observed, see H2                                                             | -          |
| H1  | The step counts derived from code match what a person does in the running app, within about one step per journey                                                                                                                                                                                                                                                  | Hypothesized | derived from code only; no run on either shell                                                                                         | O1, O2     |
| H2  | In a paired browser, saving a workspace file is refused with HTTP 428, because `lib/files/workspace-fs.ts` does not mint the interactive approval lease that `workspace.write` requires                                                                                                                                                                           | Hypothesized | code reading: `REMOTE_CONSENT_REQUIRED` → 428 at `crates/cognia-companion-rpc/src/rpc.rs:3771-3772`; not reproduced                    | -          |
| O3  | A real run is not possible on this machine today. 8.6 GB was free. There is no desktop build and no installed app. Under `next dev`, compiling `/` grew `.next/dev` from 2.2 GB to 9.8 GB, did not finish within 120 s, and dropped free space to 914 MB                                                                                                          | Observed     | `df`, `ls target/debug`, `/tmp/f0-next-dev.log`, 2026-12-06                                                                            | -          |
| O4  | The scripted model in `tmp/f0-fixture/` yields the scripted tool sequence and file edits when driven by the AI SDK v7 chat-completions provider with read/edit tools                                                                                                                                                                                              | Verified     | `node tmp/f0-fixture/verify.mjs` → `f0 scripted model: OK { fix: [read, read, edit, edit], review: [read, edit] }`, 2026-12-06         | -          |
| C1  | The "before" state can no longer be run in the shared tree once batch 1 lands. It can still be built from a worktree at 0371e6804a                                                                                                                                                                                                                                | Observed     | plan §执行顺序                                                                                                                         | -          |
| C2  | A real run needs roughly 30 GB free: about 8 GB for the web dev compile, plus a desktop and Host build                                                                                                                                                                                                                                                            | Hypothesized | O3, plus past builds recorded in memory (deps and incremental above 40 GB)                                                             | O3         |
| A1  | The scripted model drives Cognia's built-in agent unchanged: tool names are discovered from the request, and `read` happens before `edit` as `edit.ts` requires                                                                                                                                                                                                   | Hypothesized | `sidecar/src/tools/builtin/core-files/edit.ts`, `index.ts`; not run inside Cognia                                                      | O4         |

## Problem frame

F0 exists to measure where the four everyday file journeys break today, so that the overhaul can be judged by the same scripts afterwards (G1). The goal is not to fix anything. The frame for this round is narrowed by O3. The baseline below is derived from code (O1, O2) and is provisional (H1). Real runs on D and P remain open obligations, and must happen before batch 1 lands or from a 0371e6804a worktree (C1). The web-standalone shell (no Host) is out of frame for comparison, since parity is defined through a Host. Its dead-ends are listed for completeness.

## Complexity profile

<!-- Rating: low | medium | high | unknown. "unknown" is a valid answer; say what
would resolve it. Never sum these into a score. -->

| Dimension    | Rating | Why / what would resolve it                                                   |
| ------------ | ------ | ----------------------------------------------------------------------------- |
| scale        | medium | 4 journeys × 2 shells, about 70 steps in total                                |
| technical    | low    | Measurement only. The scripted model is verified (O4)                         |
| coupling     | low    | Reads code. Nothing changes                                                   |
| requirement  | low    | Journeys are fixed by the plan                                                |
| verification | high   | Needs a desktop build, a Host, a paired browser and about 30 GB free (O3, C2) |
| risk         | medium | Real runs can exhaust the shared disk (O3)                                    |

## Risks

<!-- ID prefix R. Severity: low | medium | high. Source: how the risk was found (catalog,
ADR-NNNN, git history, lens:STRIDE, reviewer, incident memory, …). Claim: the
property the design promises. Refuted by: the observation that would prove the
claim false. -->

| ID  | Risk (impact)                                                                                                             | Severity | Source                    | Claim                                                                             | Refuted by                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| R1  | A code-derived baseline differs from runtime behavior (hidden gates, timing, failed calls), so the F9 comparison misleads | medium   | O3 forced code derivation | Derived counts and dead-ends match a real run within one step per journey         | A real run with a different dead-end set, or a step count off by more than one |
| R2  | The "before" state becomes unmeasurable after batch 1                                                                     | medium   | C1                        | A real baseline is recorded before batch 1 merges, or from a 0371e6804a worktree  | Batch 1 merges with V1 and V2 still blocked and no worktree run planned        |
| R3  | A real run exhausts the shared disk and breaks other sessions                                                             | high     | O3, incident memory       | Runs start only with at least 30 GB free and stop below 5 GB                      | Free space below 5 GB during a run                                             |
| R4  | The scripted model fails inside Cognia (provider wiring, runtime tool names, read-before-edit), so A1–A3 cannot be driven | low      | A1                        | The fixture drives the built-in agent through a Cognia OpenAI-compatible provider | A real run where the agent errors on the scripted calls                        |

## Verification obligations

<!-- ID prefix V. Risk: the R id(s) this obligation discharges.
Independence: self | subagent | fresh-reviewer | tool | other-model | human | real-env
Status: planned | passed | failed | blocked | waived
Evidence: command + result excerpt, commit, or artifact path — not "should pass".
Coverage: which conditions the evidence covers (and which it does not). -->

| ID  | Risk   | Method                                                                                                                                                                      | Independence | Evidence                                                                                                                                                                                                 | Coverage                                                                                                          | Status  |
| --- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- |
| V1  | R1, R2 | Run A1–A4 on the desktop with a local Host, driven by the scripted model; record steps, surface switches, leaves-app and dead-ends                                          | real-env     | -                                                                                                                                                                                                        | -                                                                                                                 | blocked |
| V2  | R1, R2 | Run A1–A4 in a browser paired to that Host                                                                                                                                  | real-env     | -                                                                                                                                                                                                        | -                                                                                                                 | blocked |
| V3  | R1     | Reproduce the paired-browser save (H2)                                                                                                                                      | real-env     | -                                                                                                                                                                                                        | -                                                                                                                 | blocked |
| V4  | R4     | Drive the scripted model with AI SDK v7 streamText and real read/edit tools                                                                                                 | tool         | `node tmp/f0-fixture/verify.mjs` → OK, 2026-12-06                                                                                                                                                        | AI SDK chat-completions streaming and the tool loop; not Cognia's sidecar, provider settings or runtime selection | passed  |
| V5  | R1     | Spot-check the subagent's derived claims against the code                                                                                                                   | self         | `editor-engine-toggle.tsx:110-113` passes `projectRoot` only; `turn-changes-card.tsx:165` disables View/Undo without `run.origin`; `lib/codeserver/client.ts:658` accepts a line the caller never passes | 3 of the derivation's claims                                                                                      | passed  |
| V6  | R3     | Check free space before and during any real run, and stop below 5 GB                                                                                                        | self         | 2026-12-06: the web dev run was stopped at 914 MB free; `.next/dev` was removed, leaving 11 GB free                                                                                                      | this session's run only                                                                                           | passed  |
| V7  | R3     | During every real run, poll free space on `/System/Volumes/Data` every 30 s and stop the run below 5 GB. The poll runs as a separate monitor process, not as a manual check | tool         | -                                                                                                                                                                                                        | real runs X1 onward                                                                                               | planned |

## Decisions

<!-- ID prefix D. Based on: only the IDs this decision ASSUMES still hold (if one is
later Invalidated, the decision reopens). Name ruled-out hypotheses in the
Decision text, not here.
Action: implement | spike | diagnose | experiment | harden | escalate | scope-down | stop | ship
Reversal trigger: the new evidence that would reopen this decision. -->

| ID  | Date       | Decision                                                                                                                                                                                                                                                             | Action     | Based on   | Reversal trigger                                          |
| --- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------- | --------------------------------------------------------- |
| D1  | 2026-12-06 | The user chose to do what is possible now and run the real walkthrough later, using a scripted model so both runs see identical changes. Ruled out: building the desktop here now (disk); a real model through the proxy (it was stopped, and runs would not repeat) | scope-down | O3, C1     | At least 30 GB free, or a desktop build becomes available |
| D2  | 2026-12-06 | Stopped the web-standalone dev run at 914 MB free and removed `.next/dev`, a regenerable cache that included 2.2 GB from before this session. No second attempt at the current free space                                                                            | stop       | O3         | At least 30 GB free                                       |
| D3  | 2026-12-06 | Record the code-derived baseline below as F0's provisional result. V1 and V2 must pass before batch 1 merges, or must be run from a 0371e6804a worktree                                                                                                              | scope-down | O1, O2, C1 | V1 or V2 contradicts the derived baseline (R1)            |

## Residual risks

<!-- ID prefix X. From: the R / V / H / M ids this residual comes from.
What is still not known or not verified after this round. No invented
percentages. Status: open | accepted | closed. "accepted" needs the user. -->

| ID  | Residual                                      | From       | Why still open              | Next action                                                                                                                        | Status |
| --- | --------------------------------------------- | ---------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------ |
| X1  | No real "before" run on D or P                | V1, V2, R2 | disk (O3); no desktop build | Free at least 30 GB, build desktop and Host (or a 0371e6804a worktree), and run A1–A4 with `tmp/f0-fixture/` before batch 1 merges | open   |
| X2  | The paired-browser save refusal is unverified | V3, H2     | needs a paired Host         | Plan F1 step 1, or during X1                                                                                                       | open   |
| X3  | The scripted model is unproven inside Cognia  | R4, A1     | needs a real run            | First real run (X1)                                                                                                                | open   |

## Outcome

<!-- ID prefix M. Signals that the ORIGINAL problem improved (validation, not verification).
Status: pending | met | not-met | not-measurable -->

| ID  | Signal                                                                                    | How / when measured                                       | Result | Status  |
| --- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------ | ------- |
| M1  | Steps, surface switches and leaves-app for A1–A4 drop from the F0 baseline on both shells | Rerun the same scripts with the same scripted model at F9 | -      | pending |
| M2  | No dead-ends remain in A1–A4 on D or P                                                    | F9 run                                                    | -      | pending |

## F0 baseline (derived from code at 0371e6804a)

Every count below is **derived from code, not measured** (H1). One step is one click, one key chord or one typed query. D is the desktop with a local Host. P is a browser paired to a Host.

### Where P differs from D

- **G1 `hasWorkspaceFsBackend`** (`lib/files/workspace-backend.ts:5-7`) reads only the credential book.
  - It gates the dock Workspace panel (`dock-workspace.tsx:144`), inline diff editing (`diff-pane.tsx:280`) and tool-card file links (`lib/files/edit-review-bridge.ts:78`).
  - A browser paired only through Settings → Remote hosts sees "Workspace is unavailable".
- **G2 `isWorkspaceSearchReachable`** (`lib/files/workspace-search.ts:131-133`) has the same blind spot. `detectHostProfile` reads both stores.
- **G3 `isTauri()`** gates three things:
  - "Open in VS Code" (`editor-engine-toggle.tsx:83-95`);
  - "Reveal in File Explorer" (`project-editor-workbench.tsx:1896-1907`);
  - the workspace-file index on `/files` (`lib/files-library/workspace-files-io.ts:60-62`).
- **G4 `codeAdoptionTurns`** is written only by the client that ran the turn (`lib/code-adoption/turn-tracker.ts:337-399`, `remote-execute.ts:245-273`). No sync handler exists, so a turn started elsewhere has no card and blocks Restore to here.
- **G5 `run.origin`**: without it, View and Undo on the turn card are disabled (`turn-changes-card.tsx:165-166`).
- **G6** (H2): workspace saves go over companion RPC without an interactive lease.

### Summary

| Journey               | Shell | Steps                                                                   | Surface switches | Leaves app | Dead-ends                                                                                                                                                           |
| --------------------- | ----- | ----------------------------------------------------------------------- | ---------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1 review and revert  | D     | 17                                                                      | 2                | no         | No per-file ledger undo (only a git-discard workaround, which the card does not reflect); no "reverted" note to the agent                                           |
| A1                    | P     | 17 only if this browser ran every turn; otherwise stops at step 3 or 14 | 2                | no         | As D, plus no card or restore for turns started elsewhere (G4), and the dock is blocked by G1                                                                       |
| A2 take over editing  | D     | 8 in app + 4–7 outside (12–15)                                          | 3                | yes        | No open-at-line from the turn's diff; no external launch to a file and line; no Cursor launcher                                                                     |
| A2                    | P     | stops at step 8 (inferred)                                              | 2                | no         | Save likely refused (G6); local editors absent (G3); only the Host's code-server                                                                                    |
| A3 review feedback    | D     | 10                                                                      | 2                | no         | No line selection (whole hunk only); no comment on a chip; three notes typed by hand and matched by numbering                                                       |
| A3                    | P     | 10                                                                      | 2                | no         | As D, plus G4 and G1 on the way in                                                                                                                                  |
| A4 find and reference | D     | 12                                                                      | 4                | no         | `@` cannot pick the library PDF ("No files match"); ⌘K Files misses workspace files (only Messages hits); "Use in chat" attaches the file instead of referencing it |
| A4                    | P     | 12                                                                      | 4                | no         | As D, plus G2 for `@` and G1 for the file link ("That file is outside this conversation's workspace")                                                               |

### Step sequences

**A1 (D):**

1. Type the prompt and send (2).
2. "View changes" on the "Changed 2 files" card opens dock Review on "Last turn" (extra-hop).
3. File 1, then "Next file" (2).
4. Revert one file is impossible here: the snapshot is read-only and the card's Undo reverts the whole run.
5. Workaround: open the scope picker, choose "Uncommitted", "Discard Changes" on the row, then confirm (4). This is a git discard, and the card still says "Changed 2 files".
6. Type a message and send (2). No "reverted" tag exists.
7. "More message actions" on the earlier message, then "Restore to here…", then "Undo file changes", then confirm (4).
8. Conversation → "Delete", then confirm (2). This must come after the files, because deleting closes the dialog.

**A2 (D):**

1. "View changes", then a file (2). The turn diff cannot open the file.
2. Scope picker → "Uncommitted" → the file row → "Open the file at this change" (4).
3. Edit a line and press ⌘S (2).
4. An external editor needs one of these:
   - "Reveal in File Explorer", then Finder → Open With → Cursor, then Go to Line (5–7, leaves the app);
   - "Open in VS Code", shown only where Pro IDE is unsupported: it opens the project root, after which ⌘P, the name, ⌃G and the line follow (leaves the app).
   - The Pro IDE toggle opens embedded code-server at the line, which is not the person's own editor.

**A3 (D):**

1. "View changes", a file, "Next change", then "Add this change to chat". The chip holds the whole hunk with `comment:""`.
2. Repeat twice.
3. Type one message with three numbered notes and send.

Neither "Add comment" in "Review hunks" (stored only in `stores/git/diff-review-store.ts`) nor the Unified Review sheet (published to GitHub) reaches the agent.

**A4 (D):**

1. New chat. `@name` then pick it (3).
2. `@pdf` → "No files match" (dead-end).
3. Workaround: Files nav, search, row menu, "Use in chat" (4). This attaches the PDF to the active conversation as an attachment.
4. ⌘K and the file name (2). The Files group has no workspace file. A Messages hit opens the conversation (1), and its path link opens the file only if a file tool named the path (1).

**Web standalone (no Host, derived):**

- A1–A3 stop at the first workspace step: the dock Workspace panel is unavailable (G1), and no measured turn exists.
- In A4, `@` shows "File references need a paired device", and `/files` works for the local library only.
