/**
 * IssueRunRegistry — the run adapters and the orchestration around them.
 *
 * Shape follows `lib/scheduler/task-scheduler.ts:registerTaskExecutor`
 * (last-write-wins registration + registration-wait listeners, because
 * adapters register from deferred boot chunks). It deliberately does NOT
 * follow `lib/issues/sources/registry.ts`'s swallow-and-report `subscribeAll`: a
 * dispatch that fails must fail loudly, never turn into a silent queued row.
 *
 * The orchestrations live here because every entry point (detail panel Run
 * button, IM card, wakeups, reconciler) must apply the same ownership rules:
 *   - `startIssueRun`   — refuse, claim the issue (`claimIssueRun`, the start
 *                          lock), dispatch, then bind what the engine accepted
 *                          and take `in_progress` in one transaction. A
 *                          dispatch that throws settles the claim as failed,
 *                          leaves the issue where it was, and rethrows.
 *   - `settleIssueRunAndIssue` — settle the row, link the PRs it produced and
 *                          advance the issue to `in_review` (or hand it back to
 *                          `statusBefore` on cancel) in one transaction.
 *                          NEVER to `done`.
 *   - `reconcileIssueRuns` — poll every bound active run through its adapter;
 *                          the recovery path after a reload, and the fan-in for
 *                          the engine-table watchers in `install.ts`.
 *   - `repairStrandedIssues` — once at boot, finish the issue half of a settle
 *                          that a crash interrupted before settles were atomic.
 */

import type {
  IssueActor,
  IssueRun,
  IssueRunKind,
  IssueRunWakeup,
  IssueStatus,
} from "@cognia/plugin-contract/types/issues/index"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import {
  applyRuntimeIssueStatus,
  getIssue,
  handBackRuntimeIssueStatus,
  linkIssueExternal,
  listIssues,
} from "@/lib/db/issues"
import { listIssueEvents } from "@/lib/db/issue-events"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { wakeupTrailActor } from "@/lib/issues/wakeups/actor"
import { openBlockers } from "@/lib/issues/planning-hints"
import { linkRunPullRequests, type LinkRunPullRequestsDeps } from "@/lib/issues/pull-requests"
import { getIssueProject, isIssueProjectOpen } from "@/lib/db/issue-projects"
import {
  bindIssueRunDispatch,
  claimIssueRun,
  clearIssueRunStopUnconfirmed,
  findIssueRunByRequestKey,
  getIssueRun,
  hasActiveIssueRun,
  isUnboundIssueRun,
  issueRunStopKey,
  IssueRunActiveError,
  IssueRunRequestKeyError,
  ISSUE_RUN_DISPATCH_STALE_MS,
  listIssueRuns,
  markIssueRunRunning,
  markIssueRunStopUnconfirmed,
  recordIssueRunExecution,
  settleIssueRun,
  type IssueRunDispatch,
  type IssueRunStopRequest,
  type SettleIssueRunInput,
} from "@/lib/db/issue-runs"
import type {
  IssueRunAdapter,
  IssueRunConversation,
  IssueRunOrigin,
  IssueRunPollResult,
  IssueRunRefusalReason,
  IssueRunTarget,
  IssueRunVerdict,
  IssueRunWorkspace,
} from "./types"
import { IssueRunStopUnconfirmedError, isNamedRunOrigin } from "./types"
import type { AgentTaskDispatcher } from "@/types/agent/agent-task"
import { admitIssueContinuation, IssueWorkDeniedError, type IssueContinuation } from "../verdict"
import type { ExecutionOrigin } from "@/types/execution/origin"
import type { SteerTarget } from "@/lib/execution/steer"

/** Raised by `startIssueRun` for a policy refusal — machine-readable, i18n at the UI. */
export class IssueRunRefusedError extends Error {
  readonly reason: IssueRunRefusalReason
  readonly detail?: string

  constructor(reason: IssueRunRefusalReason, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason)
    this.name = "IssueRunRefusedError"
    this.reason = reason
    if (detail) this.detail = detail
    Object.setPrototypeOf(this, IssueRunRefusedError.prototype)
  }
}

/** A run's unbroken streak of failed polls (`reconcileIssueRuns`). */
export interface IssueRunPollFailureStreak {
  count: number
  /** When the first failure of the streak happened. */
  since: number
}

export class IssueRunRegistry {
  private readonly adapters = new Map<string, IssueRunAdapter>()
  private readonly waiters = new Set<() => void>()
  /**
   * Per process, like the adapters: the reconciler that polls is the one
   * counting. A reload starts every streak over, which only delays giving up.
   */
  private readonly pollFailures = new Map<string, IssueRunPollFailureStreak>()
  private pollingEpoch?: number

  /** Count one more failed poll for `runId` and return the streak. */
  notePollFailure(runId: string, now: number): IssueRunPollFailureStreak {
    const prior = this.pollFailures.get(runId)
    const streak = prior ? { count: prior.count + 1, since: prior.since } : { count: 1, since: now }
    this.pollFailures.set(runId, streak)
    return streak
  }

  /** End `runId`'s streak (a poll answered, or the run was settled). */
  clearPollFailure(runId: string): void {
    this.pollFailures.delete(runId)
  }

  /** Forget streaks of runs that are no longer active. */
  retainPollFailures(activeRunIds: ReadonlySet<string>, epoch: number): void {
    if (this.pollingEpoch !== epoch) {
      this.pollFailures.clear()
      this.pollingEpoch = epoch
    }
    for (const runId of this.pollFailures.keys()) {
      if (!activeRunIds.has(runId)) this.pollFailures.delete(runId)
    }
  }

  register(adapter: IssueRunAdapter): void {
    this.adapters.set(adapter.id, adapter)
    for (const waiter of this.waiters) waiter()
  }

  unregister(id: string): void {
    this.adapters.delete(id)
  }

  get(id: string): IssueRunAdapter | undefined {
    return this.adapters.get(id)
  }

  has(id: string): boolean {
    return this.adapters.has(id)
  }

  list(): ReadonlyArray<IssueRunAdapter> {
    return Array.from(this.adapters.values())
  }

  listByKind(kind: IssueRunKind): ReadonlyArray<IssueRunAdapter> {
    return this.list().filter((adapter) => adapter.kind === kind)
  }

  clear(): void {
    this.adapters.clear()
  }

  /**
   * Resolve when `id` is registered, or after `timeoutMs`. Mirrors
   * `waitForTaskExecutor`: an IM callback that lands before the deferred boot
   * chunk registered the adapters waits briefly instead of failing.
   */
  waitFor(id: string, timeoutMs: number): Promise<boolean> {
    if (this.adapters.has(id)) return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      const finish = (value: boolean) => {
        if (settled) return
        settled = true
        this.waiters.delete(check)
        clearTimeout(timer)
        resolve(value)
      }
      const check = () => {
        if (this.adapters.has(id)) finish(true)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.waiters.add(check)
    })
  }
}

// Only the engine routing IDs may wait for a locked account. The claim on disk
// retains the lock even if this process exits before the account is available.
const LATE_DISPATCH_LIMIT = 256
const LATE_DISPATCH_TTL_MS = 24 * 60 * 60_000
const lateDispatches = new Map<
  string,
  {
    databaseName: string
    runId: string
    dispatch: IssueRunDispatch
    expiry: ReturnType<typeof setTimeout>
  }
>()

function forgetLateDispatch(id: string) {
  const receipt = lateDispatches.get(id)
  if (receipt) clearTimeout(receipt.expiry)
  lateDispatches.delete(id)
}

function rememberLateDispatch(databaseName: string, claim: IssueRun, dispatch: IssueRunDispatch) {
  const id = claim.pendingDispatchId
  if (!id) return
  const oldest = lateDispatches.keys().next()
  if (lateDispatches.size >= LATE_DISPATCH_LIMIT && !oldest.done) forgetLateDispatch(oldest.value)
  const { taskId, squadRunId } = dispatch.targetRef ?? {}
  const routing =
    claim.kind === "agent-team"
      ? {
          ...(taskId && { taskId }),
          ...(squadRunId && { squadRunId }),
        }
      : undefined
  lateDispatches.set(id, {
    databaseName,
    runId: claim.id,
    dispatch: {
      status: dispatch.status,
      targetId: dispatch.targetId,
      ...(routing && { targetRef: routing }),
    },
    expiry: setTimeout(() => forgetLateDispatch(id), LATE_DISPATCH_TTL_MS),
  })
}

let singleton: IssueRunRegistry | null = null

export function getIssueRunRegistry(): IssueRunRegistry {
  if (!singleton) singleton = new IssueRunRegistry()
  return singleton
}

/** Test-only. */
export function resetIssueRunRegistry(): void {
  for (const id of lateDispatches.keys()) forgetLateDispatch(id)
  singleton = null
}

export function registerIssueRunAdapter(
  adapter: IssueRunAdapter,
  registry: IssueRunRegistry = getIssueRunRegistry()
): void {
  registry.register(adapter)
}

/** Load the target an adapter decides on. */
export async function loadIssueRunTarget(
  issueId: string,
  credentialContext?: IssueRunTarget["credentialContext"]
): Promise<IssueRunTarget | undefined> {
  const issue = await getIssue(issueId)
  if (!issue) return undefined
  const project = await getIssueProject(issue.issueProjectId)
  return { issue, project, ...(credentialContext ? { credentialContext } : {}) }
}

export interface IssueRunOption {
  adapter: IssueRunAdapter
  verdict: IssueRunVerdict
}

/**
 * Every registered adapter's verdict for an issue — what the Run dialog lists.
 * Tracker-level refusals (`issue-finished`, `run-active`) apply to all
 * adapters and are returned as such so the dialog can explain itself once.
 */
export async function listIssueRunOptions(
  issueId: string,
  registry: IssueRunRegistry = getIssueRunRegistry(),
  origin: IssueRunOrigin = "interactive",
  credentialContext?: IssueRunTarget["credentialContext"]
): Promise<IssueRunOption[]> {
  const target = await loadIssueRunTarget(issueId, credentialContext)
  if (!target) return []
  const blanket = await trackerVerdict(target, origin)
  const adapters = registry.list()
  return Promise.all(
    adapters.map(async (adapter) => ({
      adapter,
      verdict: blanket.ok ? await adapter.canRun(target) : blanket,
    }))
  )
}

async function trackerVerdict(
  target: IssueRunTarget,
  origin: IssueRunOrigin,
  /** A person opens a completed issue again with this start. */
  reopens = false
): Promise<IssueRunVerdict> {
  const { issue } = target
  if ((issue.statusCategory === "completed" && !reopens) || issue.statusCategory === "canceled") {
    return { ok: false, reason: "issue-finished" }
  }
  if (issue.triage === "pending" && !isNamedRunOrigin(origin)) {
    return { ok: false, reason: "issue-in-triage" }
  }
  // A paused, completed or canceled project starts nothing on its own: a
  // wakeup, an IM card or a plugin would otherwise keep dispatching agents
  // under a project a person stopped. A named run still proceeds.
  const project = target.project
  if (project && !isIssueProjectOpen(project.status) && !isNamedRunOrigin(origin)) {
    return { ok: false, reason: project.status === "paused" ? "project-paused" : "project-closed" }
  }
  if (await hasActiveIssueRun(issue.id)) return { ok: false, reason: "run-active" }
  // A human may still drag a blocked issue anywhere (the tracker does not
  // argue), but dispatching an agent onto work that waits on other work is
  // wasted effort, so the engines refuse it and say which issues stand in
  // the way.
  if (issue.blockedBy?.length) {
    const rows = await listIssues({ projectId: issue.projectId })
    const blockers = openBlockers(issue, new Map(rows.map((row) => [row.id, row])))
    if (blockers.length > 0) {
      return {
        ok: false,
        reason: "blocked",
        detail: blockers.map((blocker) => blocker.identifier).join(", "),
      }
    }
  }
  return { ok: true }
}

export interface StartIssueRunInput {
  credentialContext?: IssueRunTarget["credentialContext"]
  issueId: string
  adapterId: string
  by: IssueActor
  origin: IssueRunOrigin
  /** The IM thread behind an `im` origin, so an engine can ask there. */
  conversation?: IssueRunConversation
  options?: Readonly<Record<string, unknown>>
  /** Text appended to what the engine receives. See `IssueRunStartContext.brief`. */
  brief?: string
  /**
   * The earlier run to go on from (ADR-0288 §4). What a person decided about
   * it is written with the claim. Use `continueIssueWork`, which says why not.
   */
  continues?: IssueContinuation
  /** Lineage when an issue wakeup is the caller. */
  wakeup?: IssueRunWakeup
  /** The assistant that is the caller. See `IssueRunStartContext.dispatchedBy`. */
  dispatchedBy?: AgentTaskDispatcher
  /**
   * The execution run the engine work runs under as a child (ADR-0264 §5): a
   * delivery's root. Refused unless the adapter joins run trees and the run
   * exists and has not settled.
   */
  parentRunId?: string
  /** The isolated workspace the engine works in. Refused unless the adapter can. */
  workspace?: IssueRunWorkspace
  /**
   * The caller's idempotency key, stored on the run. Use `startIssueRunOnce`,
   * which answers a repeated key with the run it started.
   */
  requestKey?: string
  /**
   * What the caller read (and had approved) when it decided to run
   * ({@link issueRunInputDigest}). Compared inside the claim: an issue edited
   * or handed to someone else since then is refused with
   * {@link IssueRunInputChangedError} instead of taking a brief written for it.
   */
  inputDigest?: string
}

/** The parts of an issue and its project an engine is started on. */
export function issueRunInputDigest(target: Pick<IssueRunTarget, "issue" | "project">): string {
  const { issue, project } = target
  return JSON.stringify([
    issue.title.trim(),
    issue.description?.trim() ?? "",
    issue.assignee?.kind ?? null,
    issue.assignee?.id ?? null,
    issue.issueProjectId,
    project?.description?.trim() ?? "",
  ])
}

/**
 * The issue changed between the caller reading it and the claim. Not a policy
 * refusal: the caller re-reads the issue, decides again and starts again.
 */
export class IssueRunInputChangedError extends Error {
  readonly reason = "input-changed"

  constructor(readonly issueId: string) {
    super(`input-changed: issue ${issueId} changed after this run was prepared`)
    this.name = "IssueRunInputChangedError"
  }
}

/**
 * Refuse a run that asks for more of a run tree than its engine joins, or for
 * a parent that is gone or settled (ADR-0264 §5).
 */
async function runTreeVerdict(
  adapter: IssueRunAdapter,
  target: IssueRunTarget,
  input: Pick<StartIssueRunInput, "parentRunId" | "workspace">,
  scope: DatabaseScopeSnapshot
): Promise<IssueRunVerdict> {
  const parentRunId = input.parentRunId?.trim()
  if (
    (parentRunId && !adapter.runTree?.parent) ||
    (input.workspace && !adapter.runTree?.workspace)
  ) {
    return { ok: false, reason: "run-tree-unsupported", detail: adapter.id }
  }
  if (input.workspace && !input.workspace.bundleId?.trim()) {
    throw new Error("An issue run workspace needs a bundle id")
  }
  if (parentRunId) {
    const [{ getExecutionRun }, { isTerminalRunStatus }] = await Promise.all([
      import("@/lib/db/execution-runs"),
      import("@cognia/plugin-contract/types/execution/run"),
    ])
    scope.assertActive()
    const parent = await getExecutionRun(parentRunId)
    if (!parent || isTerminalRunStatus(parent.status)) {
      return { ok: false, reason: "parent-run-unavailable", detail: parentRunId }
    }
  }
  if ((!parentRunId && !input.workspace) || !adapter.checkRunTree) return { ok: true }
  scope.assertActive()
  return adapter.checkRunTree(target, {
    ...(parentRunId ? { parentRunId } : {}),
    ...(input.workspace ? { workspace: { bundleId: input.workspace.bundleId.trim() } } : {}),
  })
}

/**
 * Refuse-or-dispatch. Throws `IssueRunRefusedError` for a policy refusal
 * (including `run-active` when another dispatch won the claim) and rethrows
 * engine failures untouched after settling the claim as failed. On success
 * the engine accepted the work, the issue is `in_progress`, and the returned
 * run row is active and bound to the engine item.
 *
 * When a cancel lands while the engine is accepting, the bind finds the claim
 * already settled: the engine item that was just created is cancelled too,
 * and the settled (cancelled) row is returned.
 */
export async function startIssueRun(
  input: StartIssueRunInput,
  registry: IssueRunRegistry = getIssueRunRegistry(),
  canDispatch?: () => Promise<boolean>
): Promise<IssueRun> {
  const scope = captureDatabaseScope()
  const adapter = registry.get(input.adapterId)
  if (!adapter) throw new IssueRunRefusedError("adapter-missing", input.adapterId)

  const target = await loadIssueRunTarget(input.issueId, input.credentialContext)
  if (!target) throw new Error(`Issue not found: ${input.issueId}`)

  scope.assertActive()
  const { continues } = input
  const blanket = await trackerVerdict(
    target,
    input.origin,
    Boolean(continues && continues.kind !== "continue")
  )
  if (!blanket.ok) throw new IssueRunRefusedError(blanket.reason, blanket.detail)
  scope.assertActive()
  const earlier = continues && (await getIssueRun(continues.runId))
  const verdict = await adapter.canRun(target)
  if (!verdict.ok) throw new IssueRunRefusedError(verdict.reason, verdict.detail)
  if (earlier && (await adapter.canContinue?.(target, earlier)) === false) {
    throw new IssueWorkDeniedError("assignee-changed")
  }
  const tree = await runTreeVerdict(adapter, target, input, scope)
  scope.assertActive()
  if (!tree.ok) throw new IssueRunRefusedError(tree.reason, tree.detail)
  const parentRunId = input.parentRunId?.trim()
  if (canDispatch && !(await canDispatch())) throw new IssueRunInputChangedError(input.issueId)
  scope.assertActive()

  // Re-check tracker policy (project pause/close, triage, finished, blockers)
  // atomically with the claim so a pause or edit that landed while the engine
  // checked eligibility cannot race past the refusal.
  const db = getDb()
  let claim: IssueRun
  let claimedTarget: IssueRunTarget
  try {
    const claimed = await db.transaction(
      "rw",
      [
        db.issueRuns,
        db.issues,
        db.issueProjects,
        db.issueEvents,
        ...(continues ? [db.agentTasks, db.agentTaskAttempts] : []),
      ],
      async () => {
        // Preserve idempotency for a racing duplicate key before re-applying
        // policy checks: if the winning call already claimed (and even settled)
        // this key, `startIssueRunOnce` must answer with that run.
        if (input.requestKey) {
          const prior = await findIssueRunByRequestKey(input.issueId, input.requestKey)
          if (prior) throw new IssueRunRequestKeyError(input.issueId, prior.id)
        }
        const admitted = continues && (await admitIssueContinuation(input.issueId, continues))
        const freshIssue = await db.issues.get(input.issueId)
        if (!freshIssue) throw new Error(`Issue not found: ${input.issueId}`)
        const freshProject = await db.issueProjects.get(freshIssue.issueProjectId)
        const freshTarget: IssueRunTarget = {
          issue: freshIssue,
          project: freshProject,
          ...(input.credentialContext ? { credentialContext: input.credentialContext } : {}),
        }
        if (
          input.inputDigest !== undefined &&
          input.inputDigest !== issueRunInputDigest(freshTarget)
        ) {
          throw new IssueRunInputChangedError(freshIssue.id)
        }
        const freshVerdict = await trackerVerdict(freshTarget, input.origin)
        if (!freshVerdict.ok) {
          throw new IssueRunRefusedError(freshVerdict.reason, freshVerdict.detail)
        }
        scope.assertActive()
        const row = await claimIssueRun({
          pendingDispatchId: crypto.randomUUID(),
          issueId: freshIssue.id,
          projectId: freshIssue.projectId,
          adapterId: adapter.id,
          kind: adapter.kind,
          by: input.by,
          ...(input.wakeup ? { wakeup: input.wakeup } : {}),
          ...(parentRunId ? { parentRunId } : {}),
          ...admitted,
          ...(input.requestKey ? { requestKey: input.requestKey } : {}),
        })
        scope.assertActive()
        return { claim: row, target: freshTarget }
      }
    )
    claim = claimed.claim
    claimedTarget = claimed.target
  } catch (error) {
    if (error instanceof IssueRunActiveError) throw new IssueRunRefusedError("run-active")
    throw error
  }

  let dispatch: IssueRunDispatch
  try {
    scope.assertActive()
    if (canDispatch && !(await canDispatch())) throw new IssueRunInputChangedError(input.issueId)
    scope.assertActive()
    dispatch = await adapter.start(claimedTarget, {
      runId: claim.id,
      by: input.by,
      origin: input.origin,
      ...(input.conversation ? { conversation: input.conversation } : {}),
      ...(input.options ? { options: input.options } : {}),
      ...(input.brief ? { brief: input.brief } : {}),
      ...(earlier ? { continues: earlier } : {}),
      ...(input.wakeup ? { wakeup: input.wakeup } : {}),
      ...(input.dispatchedBy ? { dispatchedBy: input.dispatchedBy } : {}),
      ...(parentRunId ? { parentRunId } : {}),
      ...(input.workspace ? { workspace: { bundleId: input.workspace.bundleId.trim() } } : {}),
    })
  } catch (error) {
    // The issue never left its column (it moves only once the engine
    // accepted), so settling the claim is the whole cleanup.
    scope.assertActive()
    if (error instanceof IssueRunStopUnconfirmedError) {
      // The engine may still start what it created. Keep the claim, name its
      // item, and let reconcile retry the stop before the lock is released.
      const db = getDb()
      await db.transaction("rw", [db.issueRuns, db.issues], async () => {
        const held = await db.issues.get(claim.issueId)
        await bindIssueRunDispatch(claim.id, error.dispatch, held?.status)
        await markIssueRunStopUnconfirmed(claim.id, {
          at: Date.now(),
          reason: error.message,
          stopRequested: { reason: dispatchErrorText(error.startError), dispatchRefused: true },
        })
      })
      throw error
    }
    await settleIssueRun(claim.id, { status: "failed", error: dispatchErrorText(error) })
    throw error
  }

  let accepted: AcceptDispatchOutcome
  try {
    scope.assertActive()
    const withdrawn = canDispatch && !(await canDispatch())
    scope.assertActive()
    accepted = await acceptIssueRunDispatch(
      claim,
      dispatch,
      withdrawn
        ? null
        : {
            by: input.wakeup ? wakeupTrailActor(input.wakeup.taskId) : input.by,
            origin: input.origin,
          }
    )
  } catch (error) {
    rememberLateDispatch(scope.databaseName, claim, dispatch)
    throw error
  }
  scope.assertActive()
  if (accepted.outcome === "bound") return accepted.run
  if (accepted.outcome === "stop") {
    // The claim still holds the lock: it is released only once the engine
    // confirms the stop, so a retry cannot overlap work that kept running.
    const stopped = await retryRequestedStop(accepted.run, adapter, accepted.stop, Date.now())
    scope.assertActive()
    if (accepted.refusal) {
      throw new IssueRunRefusedError(accepted.refusal.reason, accepted.refusal.detail)
    }
    return stopped ?? (await getIssueRun(claim.id)) ?? accepted.run
  }
  // A human took over or the row disappeared while the engine accepted.
  const settled = await getIssueRun(claim.id)
  scope.assertActive()
  if (adapter.cancel) {
    await adapter.cancel({
      ...(settled ?? claim),
      targetId: dispatch.targetId,
      ...targetRefOf(dispatch),
    })
  }
  if (!settled) throw new Error(`Issue run ${claim.id} vanished during dispatch`)
  return settled
}

/**
 * Settle a run whose requested stop the engine confirmed: cancelled, with the
 * request's reason. A refused dispatch never moved its issue, so only the row
 * settles; any other run hands its issue back like a cancel.
 */
function settleRequestedStop(
  runId: string,
  stop: IssueRunStopRequest,
  now: number,
  extra: Pick<
    Extract<SettleIssueRunInput, { status: "cancelled" }>,
    "by" | "takeover" | "expectedStopKey"
  > = {}
): Promise<IssueRun | undefined> {
  const settlement: SettleIssueRunInput = {
    status: "cancelled",
    ...(stop.reason ? { reason: stop.reason } : {}),
    ...(stop.releaseRequestKey ? { releaseRequestKey: true } : {}),
    ...extra,
  }
  return stop.dispatchRefused
    ? settleIssueRun(runId, settlement, now)
    : settleIssueRunAndIssue(runId, settlement, now)
}

export interface StartIssueRunOnceResult {
  run: IssueRun
  /** False when the key already named a run, which is answered instead. */
  created: boolean
}

/**
 * Start a run at most once per request key and issue: a repeat (a retried
 * bot step, a redelivered event) gets the run the first start claimed,
 * whatever state it reached, and never a refusal or a second run. Two starts
 * racing with one key leave one run: the loser is refused `run-active` by the
 * winner's claim (or, once that settled, by the key check in the claim's
 * transaction) and then finds the winner's run.
 */
export async function startIssueRunOnce(
  input: StartIssueRunInput & { requestKey: string },
  registry: IssueRunRegistry = getIssueRunRegistry()
): Promise<StartIssueRunOnceResult> {
  const requestKey = input.requestKey.trim()
  if (!requestKey) throw new Error("A request key must not be blank")
  const prior = await findIssueRunByRequestKey(input.issueId, requestKey)
  if (prior) return { run: prior, created: false }
  try {
    return { run: await startIssueRun({ ...input, requestKey }, registry), created: true }
  } catch (error) {
    const raced =
      error instanceof IssueRunRequestKeyError ||
      (error instanceof IssueRunRefusedError && error.reason === "run-active")
    if (raced) {
      const winner = await findIssueRunByRequestKey(input.issueId, requestKey)
      if (winner) return { run: winner, created: false }
    }
    throw error
  }
}

/** Why a claim cancelled before its engine answered still holds the run lock. */
export const CANCEL_AWAITING_ENGINE = "cancel requested while its engine was accepting the run"

/** The cancel reason a dispatch accepted after its issue was finished records. */
export const ISSUE_FINISHED_DURING_DISPATCH =
  "issue finished while its engine was accepting the run"

/** Cancel reasons recorded when a dispatch is aborted by a policy change during `adapter.start`. */
const DERIVED_DISPATCH_REFUSAL_REASONS: Readonly<
  Record<"project-paused" | "project-closed" | "issue-in-triage" | "blocked", string>
> = {
  "project-paused": "project paused while its engine was accepting the run",
  "project-closed": "project closed while its engine was accepting the run",
  "issue-in-triage": "issue entered triage while its engine was accepting the run",
  blocked: "issue became blocked while its engine was accepting the run",
}

const DERIVED_DISPATCH_REFUSAL_TEXTS = new Set(Object.values(DERIVED_DISPATCH_REFUSAL_REASONS))

/** True when a run was cancelled only because a dispatch raced a project pause/close, triage, or new blocker. */
export function isDerivedDispatchRefusalCancelReason(reason: string | undefined): boolean {
  return reason !== undefined && DERIVED_DISPATCH_REFUSAL_TEXTS.has(reason)
}

function targetRefOf(dispatch: IssueRunDispatch): Pick<IssueRun, "targetRef"> {
  return dispatch.targetRef ? { targetRef: dispatch.targetRef } : {}
}

/** The text a failed dispatch leaves on its run row. */
function dispatchErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.trim() || "dispatch failed"
}

type DispatchRefusalReason = "project-paused" | "project-closed" | "issue-in-triage" | "blocked"

type AcceptDispatchOutcome =
  | { outcome: "bound"; run: IssueRun }
  /** The claim was settled (a person cancelled it) or deleted before the engine answered. */
  | { outcome: "gone" }
  /**
   * The engine accepted work that must not go on (the issue finished, or a
   * policy now refuses it). The claim is bound to the engine item and stays
   * active, holding the issue's run lock, until that item is confirmed stopped.
   */
  | {
      outcome: "stop"
      run: IssueRun
      stop: IssueRunStopRequest
      refusal?: { reason: DispatchRefusalReason; detail?: string }
    }

/**
 * Bind what the engine accepted onto the claim and give the runtime the
 * column, in one transaction. `statusBefore` is read from the issue here,
 * just before it moves: a person may have moved it between the claim and
 * the engine's answer (any column but `in_progress`, which the claim holds).
 *
 * The issue, its blockers, and its project are re-checked here, in the same
 * transaction: a person may have marked the issue Done or Canceled, added an
 * open blocker, moved it into triage, or paused/closed the project while the
 * engine was accepting. Running on would leave an engine working on finished,
 * blocked, or paused work, so the claim is bound to the engine item without
 * moving the issue and the caller requests a stop (`retryRequestedStop`). The
 * claim is not settled here: it holds the run lock until the stop is
 * confirmed.
 */
async function acceptIssueRunDispatch(
  selected: IssueRun,
  dispatch: IssueRunDispatch,
  admission: { by: IssueActor; origin: IssueRunOrigin } | null
): Promise<AcceptDispatchOutcome> {
  const runId = selected.id
  const scope = captureDatabaseScope()
  const db = getDb()
  return db.transaction(
    "rw",
    db.issueRuns,
    db.issues,
    db.issueProjects,
    db.issueEvents,
    async (): Promise<AcceptDispatchOutcome> => {
      const claim = await db.issueRuns.get(runId)
      if (
        !claim ||
        !isActiveIssueRunStatus(claim.status) ||
        !isUnboundIssueRun(claim) ||
        claim.pendingDispatchId !== selected.pendingDispatchId
      )
        return { outcome: "gone" }
      const issue = await db.issues.get(claim.issueId)
      const requested = claim.stopUnconfirmed?.stopRequested
      const hold = async (
        stop: Omit<IssueRunStopRequest, "dispatchRefused">,
        refusal?: { reason: DispatchRefusalReason; detail?: string }
      ): Promise<AcceptDispatchOutcome> => {
        scope.assertActive()
        if (!(await bindIssueRunDispatch(runId, dispatch, issue?.status))) {
          return { outcome: "gone" }
        }
        // Recorded with the bind: a reconcile pass that polls while the engine
        // is still stopping, or after a crash, must not take this for an
        // admitted run and settle it by the engine's outcome.
        const refusedStop: IssueRunStopRequest = { ...stop, dispatchRefused: true }
        scope.assertActive()
        const held = await markIssueRunStopUnconfirmed(runId, {
          at: Date.now(),
          reason: stop.reason ?? "run stopped",
          stopRequested: refusedStop,
        })
        scope.assertActive()
        if (!held) return { outcome: "gone" }
        return {
          outcome: "stop",
          run: held,
          stop: refusedStop,
          ...(refusal ? { refusal } : {}),
        }
      }
      // A person cancelled the claim while the engine was accepting it
      // (`cancelIssueRun`): stop what the engine accepted, issue unmoved.
      if (requested) return hold(requested)
      if (!admission) return hold({ reason: "Dispatch ownership changed before acceptance" })
      const { by, origin } = admission
      if (!issue || issue.statusCategory === "completed" || issue.statusCategory === "canceled") {
        return hold({ reason: ISSUE_FINISHED_DURING_DISPATCH })
      }
      if (issue.blockedBy?.length) {
        const blockerRows = await db.issues.bulkGet(issue.blockedBy)
        const blockerMap = new Map(
          blockerRows.flatMap((row) => (row ? [[row.id, row] as const] : []))
        )
        const blockers = openBlockers(issue, blockerMap)
        if (blockers.length > 0) {
          return hold(
            { reason: DERIVED_DISPATCH_REFUSAL_REASONS.blocked, releaseRequestKey: true },
            { reason: "blocked", detail: blockers.map((blocker) => blocker.identifier).join(", ") }
          )
        }
      }
      if (!isNamedRunOrigin(origin)) {
        const project = await db.issueProjects.get(issue.issueProjectId)
        const refusal =
          issue.triage === "pending"
            ? ("issue-in-triage" as const)
            : project && !isIssueProjectOpen(project.status)
              ? project.status === "paused"
                ? ("project-paused" as const)
                : ("project-closed" as const)
              : null
        if (refusal) {
          return hold(
            { reason: DERIVED_DISPATCH_REFUSAL_REASONS[refusal], releaseRequestKey: true },
            { reason: refusal }
          )
        }
      }
      scope.assertActive()
      const bound = await bindIssueRunDispatch(runId, dispatch, issue.status)
      if (!bound) return { outcome: "gone" }
      scope.assertActive()
      await applyRuntimeIssueStatus(claim.issueId, "in_progress", by)
      scope.assertActive()
      return { outcome: "bound", run: bound }
    }
  )
}

/** The runtime actor stamped on status changes the bridge makes on an engine's behalf. */
export function runtimeActorFor(run: IssueRun): IssueActor {
  return {
    kind: run.kind === "agent-team" ? "team" : "agent",
    id: run.targetId,
    label: run.adapterId,
  }
}

/** The column a run took its issue from, for a hand-back. */
export function runStatusBefore(run: IssueRun): IssueStatus | undefined {
  return run.statusBefore ?? run.wakeup?.statusBefore
}

const LINK_PULL_REQUEST_DEPS: LinkRunPullRequestsDeps = {
  getIssue,
  link: linkIssueExternal,
}

/**
 * Settle a run and move its issue on, in ONE transaction: the row, the PRs
 * among its artifacts (`linkRunPullRequests`, so an until-pr wakeup sees a PR
 * the run opened even when its text never names the issue), and the issue's
 * column. Success and failure both advance to `in_review` — either way a
 * human has to look; a cancel hands the issue back to the column the run
 * took it from (`handBackRuntimeIssueStatus`). A crash can no longer leave a
 * terminal run beside an issue stuck in `in_progress`.
 *
 * Idempotent: an already-settled run returns `undefined` and touches nothing.
 */
export async function settleIssueRunAndIssue(
  runId: string,
  settlement: SettleIssueRunInput,
  now = Date.now()
): Promise<IssueRun | undefined> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const run = await db.transaction("rw", db.issueRuns, db.issues, db.issueEvents, async () => {
    scope.assertActive()
    const settled = await settleIssueRun(runId, settlement, now)
    if (!settled) return undefined
    scope.assertActive()
    const actor = runtimeActorFor(settled)
    await linkRunPullRequests(settled.issueId, settled.artifacts, actor, LINK_PULL_REQUEST_DEPS)
    scope.assertActive()
    if ("mode" in settlement || settled.status === "cancelled") {
      await handBackRuntimeIssueStatus(settled.issueId, runStatusBefore(settled), actor)
    } else {
      await applyRuntimeIssueStatus(settled.issueId, "in_review", actor)
    }
    scope.assertActive()
    return settled
  })
  if (run) await announceSquadRunOf(run)
  return run
}

/** A Squad run an issue waits for is told as ended once the issue knows what became of it. */
export async function announceSquadRunOf(run: Pick<IssueRun, "kind" | "targetRef">): Promise<void> {
  const squadRunId = run.kind === "agent-team" ? run.targetRef?.squadRunId : undefined
  if (!squadRunId) return
  const { announceSquadRunEnd } = await import("@/lib/squads/squad/squad-run-end")
  await announceSquadRunEnd(squadRunId)
}

export interface ReconcileIssueRunsResult {
  polled: number
  settled: string[]
  /**
   * Runs whose adapter was unavailable or threw during `poll`. They stay
   * active until the engine confirms a terminal state or a person takes over.
   */
  errored: Array<{ runId: string; error: unknown }>
}

/** Consecutive failed polls before a run is given up on… */
export const ISSUE_RUN_POLL_FAILURE_LIMIT = 3
/** …provided the polls have been failing for at least this long. */
export const ISSUE_RUN_POLL_FAILURE_WINDOW_MS = 5 * 60_000

/**
 * How long a stop that failed waits before it is sent again. A pass also runs
 * whenever any engine row changes, so without this a busy Squad elsewhere would
 * have every pass stop a run whose engine cannot answer.
 */
export const ISSUE_RUN_STOP_RETRY_MS = 30_000

function stopRetryDue(run: IssueRun, now: number): boolean {
  return now - (run.stopUnconfirmed?.at ?? Number.NEGATIVE_INFINITY) >= ISSUE_RUN_STOP_RETRY_MS
}

function pollFailureExhausted(streak: IssueRunPollFailureStreak, now: number): boolean {
  return (
    streak.count >= ISSUE_RUN_POLL_FAILURE_LIMIT &&
    now - streak.since >= ISSUE_RUN_POLL_FAILURE_WINDOW_MS
  )
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.trim() || "unknown error"
}

/**
 * Give up on a run whose engine has not answered a poll for the whole
 * failure window: stop the engine and settle the run failed ONLY once the
 * stop is confirmed.
 *
 * If stopping the engine fails, the engine may still be executing work on this
 * issue — settling as terminal would release the run lock and permit a second
 * overlapping dispatch. Instead, record `stopUnconfirmed` on the active row so
 * the lock stays held until polling recovers, a later cancel succeeds, or a
 * person explicitly takes over (`takeOverUnconfirmedIssueRun`).
 */
async function settleUnobservableRun(
  run: IssueRun,
  adapter: IssueRunAdapter,
  streak: IssueRunPollFailureStreak,
  error: unknown,
  now: number
): Promise<IssueRun | undefined> {
  const failedPolls = Math.max(streak.count, run.stopUnconfirmed?.failedPolls ?? 0)
  let detail = `engine status unavailable after ${failedPolls} failed polls: ${errorText(error)}`
  const scope = captureDatabaseScope()
  if (!adapter.cancel) {
    await markIssueRunStopUnconfirmed(run.id, { at: now, reason: detail, failedPolls }, now)
    return undefined
  }
  try {
    await adapter.cancel(run)
  } catch (cancelError) {
    if (!scope.isActive()) return undefined
    detail += `; stopping the engine also failed: ${errorText(cancelError)}`
    await markIssueRunStopUnconfirmed(run.id, { at: now, reason: detail, failedPolls }, now)
    return undefined
  }
  if (!scope.isActive()) return undefined
  return settleIssueRunAndIssue(run.id, { status: "failed", error: detail }, now)
}

/** A late receipt is admitted only for stopping, never as a fresh start. */
async function recoverDispatch(run: IssueRun, registry: IssueRunRegistry, now: number) {
  const scope = captureDatabaseScope()
  const id = run.pendingDispatchId
  const receipt = id && lateDispatches.get(id)
  if (id && receipt && receipt.databaseName === scope.databaseName && receipt.runId === run.id) {
    const accepted = await acceptIssueRunDispatch(run, receipt.dispatch, null)
    forgetLateDispatch(id)
    if (!scope.isActive() || accepted.outcome !== "stop") return false
    const adapter = registry.get(run.adapterId)
    if (!adapter) return false
    return !!(await retryRequestedStop(accepted.run, adapter, accepted.stop, now))
  }
  if (!run.stopUnconfirmed && now - run.startedAt > ISSUE_RUN_DISPATCH_STALE_MS) {
    await markIssueRunStopUnconfirmed(
      run.id,
      {
        at: now,
        reason: "Engine acceptance is unknown. Check the engine before taking over this run.",
        stopRequested: { dispatchRefused: true },
        requireUnbound: true,
      },
      now
    )
  }
  return false
}

/** Unconfirmed work retains its issue lock until a stop, terminal poll, or human takeover. */
export async function reconcileIssueRuns(
  registry: IssueRunRegistry = getIssueRunRegistry(),
  now = Date.now()
): Promise<ReconcileIssueRunsResult> {
  const scope = captureDatabaseScope()
  const active = await listIssueRuns({ activeOnly: true })
  const result: ReconcileIssueRunsResult = { polled: 0, settled: [], errored: [] }
  if (!scope.isActive()) return result
  registry.retainPollFailures(new Set(active.map((run) => run.id)), scope.databaseEpoch)
  for (const run of active) {
    if (!scope.isActive()) break
    if (isUnboundIssueRun(run)) {
      if (await recoverDispatch(run, registry, now)) result.settled.push(run.id)
      continue
    }
    result.polled += 1
    const adapter = registry.get(run.adapterId)
    if (!adapter) {
      const reason = `run adapter "${run.adapterId}" is not registered`
      result.errored.push({ runId: run.id, error: new Error(reason) })
      if (!run.stopUnconfirmed) await markIssueRunStopUnconfirmed(run.id, { at: now, reason }, now)
      continue
    }
    const stopRequested = run.stopUnconfirmed?.stopRequested
    if (
      stopRequested &&
      stopRetryDue(run, now) &&
      (await retryRequestedStop(run, adapter, stopRequested, now))
    ) {
      registry.clearPollFailure(run.id)
      result.settled.push(run.id)
      continue
    }
    if (!scope.isActive()) break
    let outcome: IssueRunPollResult
    try {
      outcome = await adapter.poll(run)
    } catch (error) {
      if (!scope.isActive()) break
      result.errored.push({ runId: run.id, error })
      const streak = registry.notePollFailure(run.id, now)
      // A requested stop has its own retry above; it is not a give-up.
      if (stopRequested) continue
      if (run.stopUnconfirmed ? !stopRetryDue(run, now) : !pollFailureExhausted(streak, now)) {
        continue
      }
      const settled = await settleUnobservableRun(run, adapter, streak, error, now)
      if (settled) {
        registry.clearPollFailure(run.id)
        result.settled.push(run.id)
      }
      continue
    }
    if (!scope.isActive()) break
    registry.clearPollFailure(run.id)
    // An engine answering again ends a give-up; a requested stop stays until
    // the engine confirms it (or finishes on its own, settled below).
    if (run.stopUnconfirmed && !stopRequested) {
      await clearIssueRunStopUnconfirmed(run.id, now)
      if (!scope.isActive()) break
    }
    if (!outcome) continue
    try {
      if (outcome.executionRunId && outcome.executionRunId !== run.executionRunId) {
        await recordIssueRunExecution(run.id, outcome.executionRunId, now)
        if (!scope.isActive()) break
      }
      if (outcome.status === "running") {
        if (run.status === "queued") await markIssueRunRunning(run.id, now)
        continue
      }
      const { executionRunId: _executionRunId, ...settlement } = outcome
      // A refused dispatch was never admitted: its engine ending only proves
      // the stop. Whatever it reports is no outcome of this issue, so the claim
      // settles as the refusal (issue unmoved, request key released).
      const settled = stopRequested?.dispatchRefused
        ? await settleRequestedStop(run.id, stopRequested, now)
        : await settleIssueRunAndIssue(run.id, settlement, now)
      if (settled) result.settled.push(run.id)
    } catch (error) {
      // The engine answered; recording its answer failed. Retried next pass.
      result.errored.push({ runId: run.id, error })
    }
  }
  return result
}

/**
 * Retry a stop someone asked for (`stopUnconfirmed.stopRequested`). Resolves
 * the settled run once the engine confirms it; otherwise records the latest
 * failure and resolves `undefined`, keeping the run (and its lock) active.
 */
async function retryRequestedStop(
  run: IssueRun,
  adapter: IssueRunAdapter,
  stop: IssueRunStopRequest,
  now: number
): Promise<IssueRun | undefined> {
  if (!adapter.cancel) return undefined
  const scope = captureDatabaseScope()
  try {
    await adapter.cancel(run)
  } catch (error) {
    if (!scope.isActive()) return undefined
    const reason = `${stop.reason ?? "stop requested"}; stopping the engine failed: ${errorText(error)}`
    await markIssueRunStopUnconfirmed(run.id, { at: now, reason, stopRequested: stop }, now)
    return undefined
  }
  if (!scope.isActive()) return undefined
  return settleStoppedRun(run, adapter, stop, now)
}

/**
 * Settle a run whose engine took the stop. Work can finish while the stop is
 * on its way: what it handed over stands, and the run is not called cancelled.
 */
async function settleStoppedRun(
  run: IssueRun,
  adapter: IssueRunAdapter,
  stop: IssueRunStopRequest,
  now: number
): Promise<IssueRun | undefined> {
  if (stop.dispatchRefused) return settleRequestedStop(run.id, stop, now)
  const scope = captureDatabaseScope()
  // The stop is confirmed. A poll that fails has nothing to say against it.
  const outcome = await adapter.poll(run).catch(() => null)
  if (!scope.isActive()) return undefined
  if (outcome?.status !== "succeeded") return settleRequestedStop(run.id, stop, now)
  const { executionRunId: _executionRunId, ...settlement } = outcome
  return settleIssueRunAndIssue(run.id, settlement, now)
}

/**
 * User-initiated cancel: engine cancel, then settle as cancelled (which hands
 * the issue back to the column the run took it from).
 *
 * A claim whose engine has not accepted yet has nothing to cancel engine-side.
 * It stays active with the stop recorded (`stopUnconfirmed.stopRequested`,
 * reason `CANCEL_AWAITING_ENGINE`): `startIssueRun` binds what the engine
 * accepts without moving the issue, stops it, and settles the claim once the
 * stop is confirmed. A dispatch without a known target stays locked for recovery.
 *
 * When the engine does not confirm the cancel, the run stays active with the
 * stop recorded and the error is rethrown: reconcile retries the stop on every
 * pass, so the request is not lost when the engine answers polls again.
 *
 * A run that finished before the stop reached it settles with what it
 * delivered.
 *
 * Returns the settled run, the still-active run whose stop is awaiting the
 * engine, or `undefined` if it was already terminal/missing.
 */
export async function cancelIssueRun(
  runId: string,
  registry: IssueRunRegistry = getIssueRunRegistry(),
  now = Date.now()
): Promise<IssueRun | undefined> {
  const scope = captureDatabaseScope()
  const run = await getIssueRun(runId)
  scope.assertActive()
  if (!run || !isActiveIssueRunStatus(run.status)) return undefined
  // A stop already requested (a refused dispatch) keeps its own settlement.
  const stop: IssueRunStopRequest = run.stopUnconfirmed?.stopRequested ?? {}
  if (isUnboundIssueRun(run)) {
    // The engine is still accepting the dispatch: there is nothing to stop
    // yet, and settling now would free the lock for work that may start. The
    // request is recorded on the claim; the dispatcher binds the engine's
    // answer without moving the issue and stops it (`acceptIssueRunDispatch`).
    const held = await markIssueRunStopUnconfirmed(
      run.id,
      {
        at: now,
        reason: CANCEL_AWAITING_ENGINE,
        stopRequested: { ...stop, dispatchRefused: true },
        requireUnbound: true,
      },
      now
    )
    if (held) return held
    // The engine answered in between: cancel the run it is bound to.
    scope.assertActive()
    return cancelIssueRun(runId, registry, now)
  }
  const adapter = registry.get(run.adapterId)
  if (!adapter?.cancel) {
    return markIssueRunStopUnconfirmed(
      run.id,
      {
        at: now,
        reason: "Engine stop unavailable. Waiting for a terminal status.",
        stopRequested: stop,
      },
      now
    )
  }
  try {
    await adapter.cancel(run)
  } catch (error) {
    scope.assertActive()
    await markIssueRunStopUnconfirmed(
      run.id,
      {
        at: now,
        reason: `stopping the engine failed: ${errorText(error)}`,
        stopRequested: stop,
      },
      now
    )
    throw error
  }
  scope.assertActive()
  return settleStoppedRun(run, adapter, stop, now)
}

/** Names the unconfirmed stop a caller saw, for `expectedStopKey` below. */
export { issueRunStopKey }

export interface TakeOverUnconfirmedIssueRunInput {
  expectedStopKey?: string
  by: IssueActor
  reason: string
  now?: number
}

/**
 * Explicit human takeover when an active run could not be confirmed stopped
 * (`run.stopUnconfirmed`). Releases the issue's run lock only for a human
 * actor with a recorded reason, writing traceable takeover provenance onto
 * both the run row and the issue's activity trail.
 */
export async function takeOverUnconfirmedIssueRun(
  runId: string,
  input: TakeOverUnconfirmedIssueRunInput
): Promise<IssueRun | undefined> {
  if (input.by.kind !== "human") {
    throw new Error("Only a person may force-release an unconfirmed run")
  }
  const reason = input.reason.trim()
  if (!reason) {
    throw new Error("A reason is required to take over an unconfirmed run")
  }
  const scope = captureDatabaseScope()
  const run = await getIssueRun(runId)
  scope.assertActive()
  if (!run || !isActiveIssueRunStatus(run.status)) return undefined
  if (!run.stopUnconfirmed) {
    throw new Error("Run stop has not failed; cancel the run normally instead")
  }
  const now = input.now ?? Date.now()
  const settled = await settleRequestedStop(
    runId,
    { ...run.stopUnconfirmed.stopRequested, reason: `Manual takeover: ${reason}` },
    now,
    {
      by: input.by,
      takeover: { by: input.by, reason, at: now },
      expectedStopKey: input.expectedStopKey ?? issueRunStopKey(run),
    }
  )
  scope.assertActive()
  if (settled && run.pendingDispatchId) forgetLateDispatch(run.pendingDispatchId)
  if (!settled) {
    const latest = await getIssueRun(runId)
    if (latest && isActiveIssueRunStatus(latest.status) && !latest.stopUnconfirmed) {
      throw new Error("Run stop has not failed; cancel the run normally instead")
    }
  }
  return settled
}

/**
 * Sessions the run is executing in, newest first, or `[]` when it is not
 * active or its adapter cannot say (`IssueRunAdapter.sessionIds`).
 */
export async function issueRunSessionIds(
  run: IssueRun,
  registry: IssueRunRegistry = getIssueRunRegistry()
): Promise<string[]> {
  if (!isActiveIssueRunStatus(run.status)) return []
  const adapter = registry.get(run.adapterId)
  if (!adapter?.sessionIds) return []
  return adapter.sessionIds(run)
}

/**
 * Resolve how live guidance reaches an active run: either a run-level steer
 * target (`IssueRunAdapter.steerTarget`, e.g. a durable Squad run) or the
 * newest live chat session (`IssueRunAdapter.sessionIds`).
 */
async function resolveIssueRunSteerTarget(
  run: IssueRun,
  registry: IssueRunRegistry = getIssueRunRegistry()
): Promise<SteerTarget | null> {
  if (!isActiveIssueRunStatus(run.status)) return null
  const adapter = registry.get(run.adapterId)
  if (!adapter) return null
  if (adapter.steerTarget) {
    const target = await adapter.steerTarget(run)
    if (target) return target
  }
  const sessions = adapter.sessionIds ? await adapter.sessionIds(run) : []
  return sessions[0] ? { sessionId: sessions[0] } : null
}

/**
 * Whether an active run can accept live guidance from the issue surface or a
 * joining wakeup (either via a run-level steer engine or a live chat session).
 */
export async function canSteerIssueRun(
  run: IssueRun,
  registry: IssueRunRegistry = getIssueRunRegistry()
): Promise<boolean> {
  return (await resolveIssueRunSteerTarget(run, registry)) !== null
}

export interface SteerIssueRunDeps {
  registry?: IssueRunRegistry
  canDispatch?: () => Promise<boolean>
  /**
   * Who the text is from. A person's goes live; a wakeup's brief is a derived
   * input that waits for the running turn's boundary (ADR-0252 §5).
   */
  origin?: ExecutionOrigin
  /** Test seam for session-targeted steers (`{ sessionId }`). */
  steer?: (sessionId: string, text: string, origin: ExecutionOrigin) => Promise<boolean>
  /** Test seam for any `SteerTarget` (session or execution run). */
  steerTarget?: (target: SteerTarget, text: string, origin: ExecutionOrigin) => Promise<boolean>
}

/**
 * Deliver `text` into an active run's live execution (its run-level steer
 * engine such as a Squad's durable coordinator, or its newest live session),
 * through the one steer entry. Resolves `true` when the engine took it (or
 * holds durable receipts / a derived input for its boundary), `false` when the
 * run has no steerable target or the steer was refused. Never throws for a
 * refusal: the caller has a fallback.
 */
export async function steerIssueRun(
  run: IssueRun,
  text: string,
  deps: SteerIssueRunDeps = {}
): Promise<boolean> {
  const scope = captureDatabaseScope()
  const target = await resolveIssueRunSteerTarget(run, deps.registry)
  if (!target || !scope.isActive()) return false
  const origin = deps.origin ?? "person"
  try {
    const { steerTarget, steer } = deps
    const send = steerTarget
      ? () => steerTarget(target, text, origin)
      : "sessionId" in target && steer
        ? () => steer(target.sessionId, text, origin)
        : undefined
    if (send) {
      if (deps.canDispatch && !(await deps.canDispatch())) return false
      return scope.isActive() && (await send())
    }
    const { steerRun } = await import("@/lib/execution/steer")
    if (!scope.isActive()) return false
    const outcome = await steerRun(
      {
        target,
        origin,
        content: text,
        ...(origin === "derived"
          ? { derived: { source: "wakeup" as const, producer: "issue-wakeup" as const } }
          : {}),
      },
      deps.canDispatch
    )
    return outcome.status === "delivered" || outcome.status === "queued"
  } catch {
    return false
  }
}

export type CheckInIssueRunResult =
  | { status: "checked-in"; run: IssueRun }
  | { status: "refused"; reason: "not-found" | "not-active" | "not-periodic-wakeup" }

/**
 * Settle a periodic wakeup's run with a note and leave the issue where it was.
 *
 * Starting the run moved the issue to `in_progress`; a check-in delivered
 * nothing to review, so instead of advancing to `in_review` the issue goes
 * back to the column the run took it from (`runStatusBefore`). This goes
 * through the same one-transaction settle as every other outcome, so a PR
 * the run opened before checking in is still linked onto the issue. The
 * hand-back only leaves `in_progress`, so an issue a person moved meanwhile
 * stays where they put it.
 *
 * The engine keeps running until its turn ends; its later terminal poll is
 * never made (the run is no longer active). A new dispatch may claim the
 * issue in the meantime — that is the next run, with its own engine item,
 * and the old one can no longer write to the issue.
 *
 * Who may call this is the caller's question (`issue.wakeup_checkin` checks
 * the calling session is the run's own).
 */
export async function checkInIssueRun(
  runId: string,
  note: string,
  now = Date.now()
): Promise<CheckInIssueRunResult> {
  const run = await getIssueRun(runId)
  if (!run) return { status: "refused", reason: "not-found" }
  if (!isActiveIssueRunStatus(run.status)) return { status: "refused", reason: "not-active" }
  if (!run.wakeup?.periodic) return { status: "refused", reason: "not-periodic-wakeup" }
  const settled = await settleIssueRunAndIssue(
    runId,
    { status: "succeeded", mode: "checkin", note },
    now
  )
  if (!settled) return { status: "refused", reason: "not-active" }
  return { status: "checked-in", run: settled }
}

/** Trail kinds that end a run. */
const RUN_END_KINDS: ReadonlySet<string> = new Set([
  "run_succeeded",
  "run_failed",
  "run_cancelled",
  "run_checked_in",
])

function runIdOfEvent(event: { payload: object }): string | undefined {
  return "runId" in event.payload && typeof event.payload.runId === "string"
    ? event.payload.runId
    : undefined
}

export interface RepairStrandedIssuesResult {
  repaired: string[]
}

/**
 * Finish the issue half of settles a crash interrupted.
 *
 * Before `settleIssueRunAndIssue` was one transaction, a run could be settled
 * and the window close before its issue moved: the issue then sat in
 * `in_progress` with no active run, and nothing ever looked at it again
 * (the reconciler polls active runs only). Run once at boot, before the first
 * reconcile.
 *
 * An issue is stranded only when all of this holds: it is in `in_progress`,
 * it has no active run, its newest run was bound to an engine and is
 * terminal, and the trail's last status change put it in `in_progress`
 * while that run held it (between the run's `run_started` and its ending
 * entry — a window in which the run lock kept everyone but the bridge out of
 * that column). An
 * issue a person moved into `in_progress` before pressing Run, or after a run
 * settled, fails that test and is left alone; so does an issue whose claim
 * failed before its engine accepted (the issue never moved for it). The repair is what the settle would have done: a
 * check-in or a cancel hands back to `statusBefore`, anything else advances
 * to `in_review`.
 */
export async function repairStrandedIssues(): Promise<RepairStrandedIssuesResult> {
  const repaired: string[] = []
  const issues = await listIssues({ statuses: ["in_progress"] })
  for (const issue of issues) {
    const runs = await listIssueRuns({ issueId: issue.id })
    if (runs.some((run) => isActiveIssueRunStatus(run.status))) continue
    const latest = runs[0]
    if (!latest || latest.endedAt === undefined || isUnboundIssueRun(latest)) continue
    // Order by the trail's own clock: its `ts` is monotonic and may run a
    // millisecond ahead of the wall clock the run row's times come from.
    const events = [...(await listIssueEvents({ issueId: issue.id }))].sort((a, b) => a.ts - b.ts)
    const started = events.find(
      (event) => event.payload.kind === "run_started" && event.payload.runId === latest.id
    )
    const ended = events.find(
      (event) => RUN_END_KINDS.has(event.payload.kind) && runIdOfEvent(event) === latest.id
    )
    const lastMove = events.findLast((event) => event.payload.kind === "status_changed")
    if (!started || !ended || !lastMove || lastMove.payload.kind !== "status_changed") continue
    if (lastMove.payload.to !== "in_progress") continue
    if (lastMove.ts < started.ts || lastMove.ts > ended.ts) continue
    const actor = runtimeActorFor(latest)
    const checkedIn = ended.payload.kind === "run_checked_in"
    if (checkedIn || latest.status === "cancelled") {
      await handBackRuntimeIssueStatus(issue.id, runStatusBefore(latest), actor)
    } else {
      await applyRuntimeIssueStatus(issue.id, "in_review", actor)
    }
    repaired.push(issue.id)
  }
  return { repaired }
}
