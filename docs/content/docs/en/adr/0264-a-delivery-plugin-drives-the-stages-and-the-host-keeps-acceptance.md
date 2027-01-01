---
title: "0264 — A delivery plugin drives the stages; the host keeps acceptance, completion and decisions"
description: "Agentic Delivery (Issue → clarification → plan approval → agent run → verification → pull request → human acceptance and merge) ships as an optional first-party plugin that uses only the public SDK. The plugin owns the stage table, the stage handler and its own records. The host owns the rules that must hold without the plugin: an Issue held for acceptance cannot be completed by an automated writer, a delegation root with a completion obligation does not settle because its children finished, a delivery decision becomes overdue instead of expiring, engine runs are children of the delivery's root, and a pull request is published and merged only for a verified changeset head. The six Issue columns stay fixed."
---

# ADR 0264 — A delivery plugin drives the stages; the host keeps acceptance, completion and decisions

**Status:** Accepted, implemented (2026-12-13): slice one, §1–§8 on desktop, web and mobile; the real-desktop end-to-end run (plan W11) is pending.
**Date:** 2026-11-30

**Related:**

- [ADR-0132](./0132-issue-tracker): the issue tracker and its 2026-11 state-flow revision (§8). §2 below adds an acceptance hold to the `done` move. The six columns and the run lock are unchanged.
- [ADR-0252](./0252-a-room-talks-a-squad-works-a-delegation-promises) and [ADR-0137](./0137-delegation-runtime): delegation roots and their settlement. §3 adds a completion obligation.
- [ADR-0174](./0174-the-bot-control-plane): Bot runs, durable steps and event waits carry the plugin's stage handler.
- [ADR-0227](./0227-agent-changes-integrate-through-one-host-queue) and [ADR-0255](./0255-runs-that-share-a-directory-keep-their-diffs-and-lose-undo): AgentChangeset capture, head-bound checks and approvals. §6 publishes a changeset head as a pull request.
- [ADR-0239](./0239-an-outbound-action-is-authorized-by-the-request): outbound authorization records the publication.
- [ADR-0243](./0243-a-run-acts-for-someone-and-says-who): run-tree authority and budget, which the engine runs inherit from the root.
- [ADR-0155](./0155-plugins-reach-the-host-through-one-door) and [ADR-0156](./0156-every-in-tree-plugin-is-a-third-party-plugin): the plugin reaches the host only through the public SDK.
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds): §9's host/UI plugin contract was still proposed when this ADR was written; this ADR uses the current contract.
- [ADR-0254](./0254-a-playbook-is-a-skill-that-compiles-to-a-workflow): the stage table borrows the playbook step vocabulary but is not compiled to a workflow.

**Evidence:** plan `docs/plans/2026-11-28-agentic-delivery-plugin.md` (decisions D01–D18 from the 2026-11-28 review) and the audit `docs/evidence/2026-11-09-issue-project-workbench-linkage-audit.md`. The code facts below were checked on `dev` at `e59fe49e12`.

## Context

The delivery flow needs pieces that exist separately but do not connect:

- **Nothing stops an automated writer from completing an Issue.** `moveIssue` (`lib/db/issues.ts`) is the one guarded status write, and `canMoveIssue` (`lib/issues/state-machine.ts`) checks only federated rows and the runtime lock on `in_progress`. Its header says `done` is "the human's call", but nothing enforces it. Agent tools, plugins, workflows, the MCP bridge and sync all reach `moveIssue` with `by.kind === "agent"`. `acceptIssueDeliverable` (`lib/db/issue-runs.ts`) records a `deliverable_accepted` event, but nothing reads it.
- **A delegation root settles when its current children complete.** `maybeSettleDelegation` (`lib/execution/delegation-bridge.ts`) holds a root open only while an interrupt is pending. A long-lived promise that spans several short runs would be closed after the first one.
- **Long human decisions are expired.** Bot approvals are capped at seven days and count as a refusal when they run out. At boot, `recoverPendingRunInterrupts` (`lib/execution/run-control.ts`) expires every past-deadline interrupt except `human_handoff`, which is marked overdue with a `run.degraded` event.
- **Engine runs are not in the delivery's run tree.** `IssueRun` has no link to an `ExecutionRun`. The `agent-task` adapter creates no execution run, and the scheduled attempt records no finish reason, so a turn that hit its turn or budget cap can be recorded as completed. The `agent-team` adapter passes no parent to `startSquadRun`.
- **A verified changeset does not become a pull request.** AgentChangesets bind reviews, checks and approvals to a head SHA, but nothing pushes that head or opens a pull request from it. The Squad delivery adapter opens pull requests only for a Squad's stacked delivery graph. The lookup-before-create helper `openPullRequestOnce` (`lib/github/pull-request-create.ts`) is shared since `280ac7d8e4`.
- **Plugins cannot reach any of this.** In `packages/plugin-contract/contract/catalog.json`, `ctx.issues` has no run methods, and no namespace exposes execution roots, interrupts or changesets. `ctx.bots` and `ctx.issues` are not declared for headless hosts.

## Decision

### 1. The plugin owns the stages; the host owns the records

`plugins/agentic-delivery/` holds the stage table (stages, conditions, required decisions and checks, completion profile), a Bot handler that advances a delivery one stage at a time with durable steps, its own records in plugin tables, and its UI. It never imports host internals and never writes core tables.

Everything that must hold when the plugin is disabled, missing or wrong lives in the host owners below. No host code names the delivery plugin; each addition is a generic capability that another plugin could use.

**How the plugin advances (2026-11-30).** A Bot run is one pass over a delivery: it reads the root before every stage (paused holds, ended ends), takes stages until the delivery waits or ends, and returns. A person starts a delivery (`start`), which creates the root with its obligation and queues an `advance`; advances serialise on the delivery and a lease keeps a second live run off it. A decision is asked once under a key the record counts per kind, and a run waits on it in `waitForEvent` for at most six hours. An answer that finds no waiter starts a `decided` run that queues an `advance`. A `watch` poll wakes what nothing announces to the plugin: a settled engine run, a resumed root or project, a merge, a held publish, a run lost to a crash. So no run stays parked for days, and the 14-day Bot delivery retention never decides a delivery's fate. Planning is a text-only agent turn, so the worktree the engine starts in stays clean. Completion asks the Issues owner to accept the hold from the person's recorded acceptance (`ctx.issues.acceptCompletion`), moves the issue to `done` with no override, and then closes the obligation with the receipt.

**What completion and acceptance rest on (2026-12-01).** An acceptance is about one head. The acceptance question names the head it asks about, and once the changeset moves to another head an open or answered question about the old one counts for nothing: the plugin asks again at the new head, and the Host retires the older pending question so nobody can still answer it. Completion is the Host's confirmed state, step by step, in an order that keeps each step answerable: the hold is placed again if it went missing, the acceptance satisfies it, the issue moves to `done`, and only then does the receipt close the obligation, which settles the root. Permission to publish (`changeset-publish`) lets the work out for review and answers nothing else: it satisfies no hold, closes no obligation and authorizes no merge. A refused acceptance asks again; an issue that does not move asks a person while the root can still ask; a close that keeps racing waits for the next watch tick; a stop during settlement ends the delivery as stopped. The delivery reads Completed only once the obligation is closed. The watch queues a change only while no advance for the delivery is queued or running; an advance that dead-lettered without taking the change is followed by another in the next window of ten watch intervals, and the watch reports it as deferred, not woken.

**Where a delivery shows (2026-11-30).** The plugin's rail view lists deliveries, the ones a person owes something first, with each one's plan, timeline, pending decision and, under the `merged` profile, a merge button. The merge is the person's click: the Host merges only the head that person accepted. Two generic issue slots carry the stage marker: `issue.card.badges` on board cards and list rows, and `issue.detail.panel` under the triage row of the detail panel. Each receives the issue's ids and labels only (`IssueSlotContext`).

### 2. An Issue held for acceptance is completed by a receipt or by a person

An Issue can carry a **completion hold**: the execution root it belongs to, the delivery cycle and the required completion profile. The Issues owner sets it when a run starts with an acceptance requirement and clears it when that root settles.

While the hold is open, `canMoveIssue` refuses a move to `done` by any actor other than a person (`acceptance-required`), unless the current cycle has a matching `deliverable_accepted` receipt. A person can still move the Issue; the move appends a new `completion_overridden` event with the person's reason, and the board asks for that reason. The receipt is written by `acceptIssueDeliverable`, which takes the deciding actor instead of hard-coding one.

This amends ADR-0132 §8's "humans are permissive" rule only for held Issues: a person is never refused, only asked for a reason. The six columns, `statusCategory` and the runtime lock are unchanged. Reopening a completed Issue starts a new cycle; events from the previous cycle stay as history.

### 3. A delegation root can carry a completion obligation

`acceptDelegation` can create the root with a **completion obligation** (an unindexed field on the run, written in the same transaction as the row). While it is open, `maybeSettleDelegation` does not settle the root because its children completed; failed children still take the existing `run.recovery_required` path. The obligation closes only through `closeCompletionObligation(runId, receipt)`, which checks the root's revision and records which receipt closed it. A stop still cancels the root and cascades to its children.

Roots created without an obligation keep the ADR-0252 behaviour.

### 4. A delivery decision becomes overdue, never expired

A new interrupt type, `delivery_decision`, carries the decision kind (clarification, plan, acceptance, takeover, recovery), the subject it is about, and that subject's revision or digest. It follows the `human_handoff` pattern: at its due time it gets a `run.degraded` overdue event and stays pending. It is never expired at boot, has no seven-day cap and never resolves as approval or refusal by itself.

A decision is persisted before any card is shown and is claimed by the existing CAS (`claimExecutionRunInterrupt`). The outcome is approve, revise (with text) or reject. A decision whose subject revision has changed is refused as stale. When a decision is settled, the host emits a plugin-namespaced Bot event so a parked stage handler resumes through `waitForEvent` instead of `waitForApproval`.

**How a person answers (2026-11-30).** Every surface answers through the run control gate. `RunControlCommand.deliveryAnswer` carries the outcome: approve travels with `approve`, revise (with its text) and reject with `deny`, and a bare deny is a reject. The gate checks that the answer fits the interrupt (a revise says what should change, and the outcome agrees with the action) before it claims the interrupt. Authorization, the revision check, idempotency and the control journal therefore apply as to any approval, and the paired-device arm `execution_run_control` takes the same field. The run cockpit shows a typed form for a pending delivery decision. A plugin's view may not answer, but `ctx.deliveryDecisions.open(rootId, requestKey)` asks the main window to show that same form in a dialog the platform shell mounts. It reports `no_surface` where nothing can show it. The separate `decideDeliveryDecision` path, which bypassed the gate, was removed.

**An acceptance also binds to its scope (2026-12-23).** `subjectRevision` says which code a person accepted, not what they had been asked for. So an Issue carries an acceptance scope (`Issue.acceptanceScope.revision`), and an acceptance decision records the revision it was asked at (`DeliveryDecision.scope`). The scope moves, in the transaction that stores the opinion (`lib/db/issue-acceptance-scope.ts`), when a person comments on the Issue or rewrites its title or description while an acceptance is asked or given; a tracker's synced text counts as a person's, an agent's or a plugin's write does not. An approval given before it stops counting although the head is unchanged, and the host asks the person again with a new decision that `renews` the old one, which stays as history. A question still waiting moves to the new revision and its cards are reissued, so an older card is refused. An accepted deliverable and a satisfied hold are open again.

Every step that acts on an acceptance asks one verdict, `standingAcceptance` (`lib/execution/acceptance-scope.ts`): recording the changeset approval, the merge, closing the obligation, satisfying the hold and automated completion. A caller that still names the voided decision is answered by its renewal once the person approved it. Right before a merge the host also reads the pull request's comments and reviews; one written after the acceptance by the repository's own people voids it, and comments that cannot be read stop the merge. An opinion that arrives after the Issue is done undoes nothing, and an acceptance still authorizes no release.

### 5. Engine runs are children of the delivery's root

`startIssueRun` accepts a parent run and an isolated workspace. The resulting `IssueRun` records the execution run it started (an unindexed `executionRunId`). The `agent-task` path launches its attempt as a child execution run of that parent, inside a Git-worktree task workspace, and records a finish reason. A turn that ended on its turn or budget cap, or with an error, is not a success. The `agent-team` path passes the parent as `authorityParentRunId`, forces teammates to co-locate with the delivery's Host, and turns the Squad's own stacked delivery off for that run. Run-tree authority and budget then apply as in ADR-0243.

**The workspace is a bundle, and a Squad merges into it (2026-11-30).** The isolated workspace is a workspace bundle on the delivery's Host (`{ bundleId }`). Its primary root is a Git worktree the delivery acquires on a named branch, since a managed worktree is otherwise detached. An adapter declares which parts of a run tree it joins (`runTree`) and may refuse a workspace before the claim (`checkRunTree`). Every `agent-task` attempt runs in the bundle's execution context (`bundleExecutionContext`). A Squad run works from the delivery worktree (`lib/squads/squad/delivery-run.ts`). Its frozen config moves the Squad's one writable repository, or its working directory, to that worktree, and forces `merge-all` isolation: each teammate gets a worktree from the delivery worktree's `HEAD`, and the host queue integrates the teammates' changesets into the branch it is on (`target: "base"`). Ultracode is off, because an ultracode run never integrates unattended. Every teammate stays on the Squad's Host (`colocateTeammates`). The delivery then captures its worktree as one changeset, since capture reads `HEAD` and the working tree. A changeset a reviewer holds stays queued and does not land. The run is refused before its claim when the worktree is gone (`workspace-unavailable`), has uncommitted changes (`workspace-not-clean`; the host queue refuses to land into a dirty checkout), or is detached (`workspace-detached`). It is also refused when the Squad writes to several repositories or the bundle has several roots (`multi-repository`), or when the Squad may write to none (`team-cannot-write`). One delivery works in one repository: one changeset, one pull request.

### 6. A pull request is published and merged for a verified changeset head

The SCM owner adds two operations over AgentChangesets:

- **Publish** requires the changeset to be eligible at its head (required checks passed at that SHA). It pushes the head to a branch with the Host's credentials, opens the pull request through `openPullRequestOnce`, confirms the pull request's head equals the changeset head, and records the pull request on the changeset as an operation receipt. A lost response is resolved by lookup before any retry. The request is recorded through the ADR-0239 planner. A pull request already on the changeset is read back before it is reused: one that was closed gets a successor, and one whose head or base somebody else changed refuses the publish, because the Host never overwrites another person's commit. An answer to a held publish covers the head, repository and target it was asked about and nothing later.
- **Merge** requires an approved `delivery_decision` of kind acceptance bound to the same head. It re-reads the pull request, refuses if its head or base moved, merges, reads the pull request again to confirm where it landed, and records the merge receipt.

The Squad delivery adapter keeps its stacked-delivery role. Converging the other pull request paths (`lib/stack/forge`, `lib/review`, `lib/squads/pr-feedback`) is separate work.

### 7. The plugin reaches these through host-owned namespaces

`ctx.issues` gains run start, read and cancel, and the completion hold. New host-owned namespaces expose execution roots (create with an obligation, close it, read control state, stop), delivery decisions (request, read) and changesets (capture, check, read, publish, merge). Like `ctx.bots`, they are built by the plugin host because their owners have no module manifest. Names and schemas are frozen in the first work item that adds them; requests carry an idempotency key and an expected revision, not a schema version.

They are declared for desktop, web and mobile first. Headless support is declared only after it has been run on an always-on Host, together with `ctx.bots`, which the plan's second slice needs.

**What the namespaces are (2026-11-30).** `ctx.executionRoots` creates a root under a key of the plugin's own (`plugin:<pluginId>:<key>`), as the child of the run the plugin was invoked under when there is one, so it acts with that run's identity and a stop of that run reaches it. It closes the obligation with a receipt against the root's revision, stops the root's tree, and acquires the root's one workspace bundle on a branch the plugin names. `ctx.issues.startRun` starts `agent-task` or `agent-team` work as the plugin, under a `requestKey` stored on the run: a repeat answers the run the key started, whatever state it reached. Its origin is `plugin`, which counts as derived, so an issue in triage refuses it. The parent it joins must be one of the plugin's going roots or its invocation run, and a workspace must be that root's. `holdCompletion` and `releaseCompletion` act only for the plugin's own roots. `acceptCompletion` satisfies the root's hold with an acceptance a person approved on that root: the recorded decision is the receipt, the trail names the person, and nothing the plugin asserts can stand in for it. `getProject` reads an issue's project, so a delivery can see that its project is paused. `ctx.deliveryDecisions` asks on the plugin's roots and announces the answer only to one of the plugin's own Bot installations, with an event type in its namespace. `ctx.changesets` captures a root's workspace. The changeset's owner is the root, so every later call proves ownership through it, and the view carries no local paths. Review is the Host's gate without the review agent: the person turns that on for the reviews they start. Approval is recorded only as the person whose acceptance decision approved that head (`approveChangesetFromAcceptance`). Publish is planned as plugin code, and merge needs the acceptance again. Unlike the others, `ctx.changesets` is the `scm` module's `pluginApi` contribution. `scm` gained a manifest (`lib/scm/module.ts`) because the kernel may not import a module. The GitHub repository and credential resolvers it shares with issue sync and the Squads moved from `lib/squads/pr-feedback/resolvers.ts` to `lib/github/repository-access.ts`, which removed a `scm → squads` cycle.

### 8. One execution Host per delivery

A delivery is bound to one execution Host when it is created. That Host is also the authority for the delivery's data. There is no hand-over between Hosts and no automatic switch when a client disconnects. On an always-on Host, desktop and phone read the existing companion-sync mirror and write through Host commands that carry an expected revision.

## Consequences

- Automated paths that today move an Issue to `done` (agent tools, plugins, workflow nodes, the MCP bridge, sync) are refused for held Issues and must handle `acceptance-required`. Unheld Issues behave as before.
- A delivery's root can stay open for days across many short runs; the UI must show why it is still open.
- Decisions no longer disappear on restart; overdue decisions need a visible place in the attention view.
- AgentTask attempts gain a finish reason, so capped turns stop being reported as successes everywhere, not only in deliveries.
- The plugin authoring kit must be rebuilt and repinned after each contract change.
- Nothing here requires a Dexie version bump: the new fields are unindexed and the new event and interrupt types are values of existing fields. A later index would follow the `dexie-migration` process.

## Alternatives considered

- **Custom Issue statuses with a transition engine for every writer.** Rejected: it reverses ADR-0132's fixed columns, touches every board, sync and IM path, and the delivery only needs one rule about `done`.
- **Playbook compiled to a workflow as the stage carrier.** Rejected for now: when this ADR was written ADR-0254 was still proposed, its `squad:` step is dormant and plugins cannot publish workflows. Bot runs already have durable steps, pinned configuration and child runs.
- **The Squad's own approval and delivery pipeline.** Rejected: AgentTask and Squad would follow two contracts, and the Squad adapter cannot open a pull request outside a Squad run.
- **Keeping Bot approvals for human decisions.** Rejected: the seven-day cap and expiry-as-refusal contradict a decision that may wait for days.
- **Host hand-over, data migration and an adversarial caller model.** Out of scope for this phase (plan D03, D04, D17).
