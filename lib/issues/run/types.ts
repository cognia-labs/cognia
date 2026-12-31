/**
 * Issue run bridge — contracts (ADR-0132, slice ③).
 *
 * An `IssueRunAdapter` dispatches a local issue to one existing execution
 * engine and reports back when the engine reaches a terminal state. The bridge
 * NEVER executes anything itself: `agent` assignees run through
 * `lib/agent-tasks/runtime.ts`, `team` assignees through
 * `lib/ai/agent/agent-team.ts`, and GitHub-linked issues optionally through the
 * `github-delivery` plugin's `runIssueLoop`. Adding an engine is one adapter
 * file plus a `registerIssueRunAdapter` call in the tracker's initializer.
 *
 * Ownership rule (shared with `lib/issues/state-machine.ts`): a run owns
 * `in_progress`; when it ends the issue advances to `in_review` and STOPS.
 * `done` is the human's call — no adapter may promote past review.
 */

import type {
  Issue,
  IssueActor,
  IssueProject,
  IssueRun,
  IssueRunKind,
  IssueRunWakeup,
} from "@cognia/plugin-contract/types/issues/index"
import type { IssueRunDispatch, SettleIssueRunInput } from "@/lib/db/issue-runs"
import type { SteerTarget } from "@/lib/execution/steer"
import type { AgentTaskDispatcher } from "@/types/agent/agent-task"
export type { IssueRunDispatch } from "@/lib/db/issue-runs"

/**
 * Where a run was asked for; picks the team gate policy and whether a person
 * named it ({@link isNamedRunOrigin}).
 *
 *   `interactive`  a person pressed Run, or confirmed this very `issue_run`.
 *   `agent`        an agent's `issue_run` that ran on a remembered session
 *                  grant: a person may be at the desk to answer a gate, but
 *                  nobody looked at this start.
 *   `im`           an IM card or command.
 *   `wakeup`       an issue wakeup firing (`lib/issues/wakeups/`).
 *   `plugin`       `ctx.issues.startRun` (ADR-0264 §7).
 */
export type IssueRunOrigin = "interactive" | "agent" | "im" | "wakeup" | "plugin"

/**
 * Did a person name this run (pick the engine and the moment), as opposed to
 * a door deriving it from the issue? Only named runs may start on an issue in
 * triage. Derived is the default, so a new origin is strict until it says so.
 */
export function isNamedRunOrigin(origin: IssueRunOrigin): boolean {
  return origin === "interactive"
}

/** Everything an adapter needs to decide and to start. */
export interface IssueRunTarget {
  /** Host-only, transient credential admission; never stored on IssueRun. */
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  issue: Issue
  /** The delivery container, when it still exists. */
  project: IssueProject | undefined
}

/**
 * Why an adapter refuses to run an issue. Keyed for i18n at the UI layer
 * (`issues.run.refusal.*`); never a free-text string, so the Run button can
 * explain itself without string matching.
 */
export type IssueRunRefusalReason =
  /** The issue has no assignee, or the assignee kind is not this adapter's. */
  | "assignee-kind-mismatch"
  /** The assignee id resolves to nothing (deleted Character / AgentTeam, or an unknown namespace). */
  | "assignee-not-found"
  /** The AgentTeam is already executing / planning / paused; its task snapshot is fixed. */
  | "team-busy"
  /** GitHub loop needs a linked GitHub issue on the row. */
  | "no-github-ref"
  /** GitHub loop needs the delivery container to be bound to that repository. */
  | "no-github-repo"
  /** GitHub loop runs only on the desktop host (clone + git). */
  | "desktop-only"
  /** No enabled GitHub account to run the loop through. */
  | "no-github-account"
  /** Another run is already active for this issue. */
  | "run-active"
  /** The issue is done / canceled; runs only start on open issues. */
  | "issue-finished"
  /** An open blocker stands in the way (spec 2026-09-06 D5). `detail` lists them. */
  | "blocked"
  /**
   * The issue waits in triage (`Issue.triage`) and nobody named this run: a
   * run whose engine and moment were derived (`im`, `wakeup`) would act on a
   * proposal nobody accepted yet. An `interactive` run — a person picking
   * the engine in the Run dialog — proceeds. See {@link isNamedRunOrigin}.
   */
  | "issue-in-triage"
  /**
   * The issue's project is paused and nobody named this run: derived starts
   * wait until the project is resumed. See {@link isNamedRunOrigin}.
   */
  | "project-paused"
  /** The issue's project is completed or canceled and nobody named this run. */
  | "project-closed"
  /** No adapter is registered under the requested id. */
  | "adapter-missing"
  /**
   * The run was asked to join a run tree (a parent run, an isolated
   * workspace) and this engine cannot: it would run outside the tree.
   */
  | "run-tree-unsupported"
  /** The parent run the run was asked to join is gone or already settled. */
  | "parent-run-unavailable"
  /** The workspace the run was given is missing, has ended, or cannot take a turn. */
  | "workspace-unavailable"
  /**
   * The workspace has uncommitted changes, and this engine lands its work by
   * merging into the workspace's branch, which a dirty checkout refuses.
   */
  | "workspace-not-clean"
  /** The workspace is not on a branch, so this engine has nowhere to land its work. */
  | "workspace-detached"
  /**
   * A delivery works in one repository, and the engine or the workspace spans
   * several (an Agent Team writing to several repositories, a multi-root
   * workspace for a team).
   */
  | "multi-repository"
  /** The Agent Team names repositories but may write to none of them. */
  | "team-cannot-write"

export type IssueRunVerdict =
  { ok: true } | { ok: false; reason: IssueRunRefusalReason; detail?: string }

/**
 * The IM thread a Run gesture came from, when it came from one.
 *
 * `origin: "im"` alone puts a Squad run under the headless gate policy, whose
 * plan gate fails fast on the premise that nobody can answer. A card press in
 * a chat thread has a person on the other end, and the adapter proves it by
 * building the same plan-approval delegate the chat IM lane uses. Without
 * this the run is genuinely unattended, and the fail-fast stands.
 */
export interface IssueRunConversation {
  adapterId: string
  conversationKey: string
  /** remoteUserId of the person who pressed Run; only they (or an operator) may answer. */
  initiatorUserId?: string
}

export interface IssueRunStartContext {
  /**
   * The claimed `IssueRun.id`. The bridge claims the issue before it asks the
   * engine, so an engine-side idempotency key can name the run it serves.
   */
  runId: string
  by: IssueActor
  origin: IssueRunOrigin
  /** Present when the gesture came from an IM card. See {@link IssueRunConversation}. */
  conversation?: IssueRunConversation
  /**
   * Adapter-specific options from the Run dialog (e.g. `base` branch for the
   * GitHub loop). Adapters validate what they read and ignore the rest.
   */
  options?: Readonly<Record<string, unknown>>
  /**
   * Why this run exists beyond the issue itself: a wakeup's instruction and
   * the inputs that fired it. Every adapter appends it to the text its engine
   * receives (`withRunBrief`), after the issue.
   */
  brief?: string
  /**
   * The earlier run this one goes on from (ADR-0288 §4). An engine that keeps
   * its work item takes that item up again; the others start over, and `brief`
   * says what has to change.
   */
  continues?: IssueRun
  /** Lineage when an issue wakeup started the run. Adapters store it on the row. */
  wakeup?: IssueRunWakeup
  /**
   * The assistant that asked for the run. An engine whose work item an
   * assistant can supervise keeps it there (ADR-0288 §13).
   */
  dispatchedBy?: AgentTaskDispatcher
  /**
   * The execution run the engine work runs under as a child (ADR-0264 §5).
   * Only reaches an adapter whose `runTree.parent` is true.
   */
  parentRunId?: string
  /**
   * Where the engine works. Only reaches an adapter whose `runTree.workspace`
   * is true.
   */
  workspace?: IssueRunWorkspace
}

/**
 * An isolated workspace the engine works in (ADR-0264 §5): a workspace bundle
 * on the execution Host, shared by every run of a delivery so each one builds
 * on the last, and captured as a changeset once a run ends.
 */
export interface IssueRunWorkspace {
  bundleId: string
}

/**
 * Which parts of a run tree an engine joins (ADR-0264 §5). An adapter without
 * it joins none: `startIssueRun` refuses a run that asks for a parent or a
 * workspace (`run-tree-unsupported`) rather than start one outside the tree.
 */
export interface IssueRunTreeSupport {
  /** The engine work runs as a child of `IssueRunStartContext.parentRunId`. */
  parent: boolean
  /** The engine works in `IssueRunStartContext.workspace`. */
  workspace: boolean
}

/** The run-tree part of a start, as {@link IssueRunAdapter.checkRunTree} sees it. */
export interface IssueRunTreeRequest {
  parentRunId?: string
  workspace?: IssueRunWorkspace
}

/** The engine-facing text with a run brief appended, when there is one. */
export function withRunBrief(text: string, brief: string | undefined): string {
  const trimmed = brief?.trim()
  if (!trimmed) return text
  return text.trim() ? `${text}\n\n${trimmed}` : trimmed
}

/**
 * The engine created the work item but refused or lost its start, and could not
 * confirm that the item is stopped. The bridge binds the claim to `dispatch`
 * and keeps the issue locked until it is, so the same work is not started twice.
 */
export class IssueRunStopUnconfirmedError extends Error {
  constructor(
    readonly dispatch: IssueRunDispatch,
    readonly startError: unknown,
    stopError: unknown
  ) {
    const text = (error: unknown) => (error instanceof Error ? error.message : String(error))
    super(`${text(startError)}; stopping the engine failed: ${text(stopError)}`)
    this.name = "IssueRunStopUnconfirmedError"
  }
}

/**
 * `null` while the engine has nothing new to say; `{ status: "running" }`
 * once a `queued` run's engine has picked it up (the reconciler marks the row
 * running); a settlement once it is terminal. Adapters must be idempotent
 * here — the reconciler calls `poll` on every bound active run at boot and
 * whenever an engine table changes.
 */
export type IssueRunPollResult =
  | ((SettleIssueRunInput | { status: "running" }) & {
      /** The engine work's execution run, once known; recorded on the run. */
      executionRunId?: string
    })
  | null

export interface IssueRunAdapter {
  /** Stable id persisted on `IssueRun.adapterId`. */
  readonly id: string
  readonly kind: IssueRunKind
  /** Which parts of a run tree it joins. Absent: none. See {@link IssueRunTreeSupport}. */
  readonly runTree?: IssueRunTreeSupport
  /**
   * Whether this engine could run the target inside this run tree right now,
   * asked before the claim once the tree itself is valid: an unusable
   * workspace is refused with a reason instead of failing the dispatch.
   */
  checkRunTree?(target: IssueRunTarget, tree: IssueRunTreeRequest): Promise<IssueRunVerdict>
  /** Whether this adapter could run the target right now. Pure w.r.t. the tracker. */
  canRun(target: IssueRunTarget): Promise<IssueRunVerdict>
  /**
   * Whether the work of `run` is still the assignee's to take up again. An
   * engine that starts over leaves it out.
   */
  canContinue?(target: IssueRunTarget, run: IssueRun): Promise<boolean>
  /**
   * Dispatch to the engine and resolve once the engine ACCEPTED the work (not
   * when it finishes), with the engine item it created. The bridge has
   * already claimed the issue (`context.runId`) and binds the result onto
   * that row. Must throw when the engine refuses or the dispatch fails — the
   * bridge settles the claim as failed, leaves the issue where it was, and
   * rethrows; nothing turns a failed dispatch into a silent "queued" row.
   * When the item it created may still run, throw
   * {@link IssueRunStopUnconfirmedError} instead.
   */
  start(target: IssueRunTarget, context: IssueRunStartContext): Promise<IssueRunDispatch>
  /** Inspect engine state for an active run. See `IssueRunPollResult`. */
  poll(run: IssueRun): Promise<IssueRunPollResult>
  /**
   * Engine-side cancel for a bound run. Once this resolves the bridge settles
   * the run as `cancelled`, or as `succeeded` when `poll` says the work was
   * delivered first. A throw leaves the run active and reaches the caller.
   */
  cancel?(run: IssueRun): Promise<void>
  /**
   * Chat sessions the active run is executing in, newest first. Two callers:
   * a wakeup input joins the run by steering the newest one, and a check-in
   * is accepted only from one of them. An adapter that cannot name a session
   * omits this, which makes its runs unjoinable (inputs are held until the
   * run settles) and un-check-in-able, rather than guessed at.
   */
  sessionIds?(run: IssueRun): Promise<string[]>
  /**
   * Run-level steer target when the engine handles live guidance through its
   * execution run (e.g. a durable Squad run whose coordinator fans out to
   * live teammates and holds durable receipts between dispatches).
   */
  steerTarget?(run: IssueRun): Promise<SteerTarget | null>
}
