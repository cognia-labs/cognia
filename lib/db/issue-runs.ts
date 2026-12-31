/**
 * Issue runs — Dexie table `issueRuns` (schema v174, ADR-0132).
 *
 * One row per dispatch of a local issue to an execution engine — an AgentTask,
 * an AgentTeam run, or the GitHub issue loop. The ISSUE side owns this
 * binding: engines are never widened with an `issueId` column, so binding a
 * new engine is one adapter in `lib/issues/run/` and zero schema bumps on the
 * engine's tables.
 *
 * Claimed by `startIssueRun` (`claimIssueRun`, the start lock), bound to the
 * engine item once the adapter's engine accepted (`bindIssueRunDispatch`),
 * and settled when the engine reports a terminal state (`settleIssueRun`).
 * The row is what feeds:
 *   - the "N agents working" pills (`listActiveIssueRunIssueIds`),
 *   - the runtime-owned guard `moveIssue` applies in its own transaction
 *     (`lib/db/issues.ts`, rule in `lib/issues/state-machine.ts`),
 *   - the agent-task / agent-team federated sources' "from KEY-1" badge
 *     (`getIssueRunByTarget`),
 *   - the issue detail panel's run history (`listIssueRuns`).
 *
 * Mechanical module — no gating, no i18n. Every terminal transition also
 * appends the matching `run_*` / `artifact_linked` events to the issue's
 * activity trail in the same transaction, so the timeline can never disagree
 * with the row. Cascade-delete is the CRUD layer's job (`deleteIssueRuns`),
 * never a Dexie hook.
 */

import type {
  IssueActor,
  IssueStatus,
  IssueRun,
  IssueRunArtifact,
  IssueRunKind,
  IssueRunStatus,
  IssueRunWakeup,
} from "@cognia/plugin-contract/types/issues/index"
import { isActiveIssueRunStatus, isSyncActor } from "@cognia/plugin-contract/types/issues/index"
import { awaitsVerdict, deliveredIssueRun } from "@/lib/issues/result-verdict"
import { captureDatabaseScope, getDb } from "./schema"
import { appendIssueEvent } from "./issue-events"
import { wakeupTrailActor } from "@/lib/issues/wakeups/actor"
import { deliveryDigest, sameIssueArtifact } from "@/lib/issues/deliverables"

function newIssueRunId(): string {
  return `irun_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * An unbound claim needs attention after this interval. A pending dispatch
 * still owns its issue until its target is stopped or a person takes over.
 */
export const ISSUE_RUN_DISPATCH_STALE_MS = 5 * 60_000

/** Raised by `claimIssueRun` when the issue already has a `queued` / `running` run. */
export class IssueRunActiveError extends Error {
  readonly issueId: string
  readonly activeRunId: string

  constructor(issueId: string, activeRunId: string) {
    super(`Issue ${issueId} already has an active run (${activeRunId})`)
    this.name = "IssueRunActiveError"
    this.issueId = issueId
    this.activeRunId = activeRunId
    Object.setPrototypeOf(this, IssueRunActiveError.prototype)
  }
}

/**
 * The claim carried a request key a run of the same issue already carries:
 * the caller asked for that run again, so it gets that run, not a second one.
 */
export class IssueRunRequestKeyError extends Error {
  readonly issueId: string
  readonly runId: string

  constructor(issueId: string, runId: string) {
    super(`Issue ${issueId} already has a run for this request (${runId})`)
    this.name = "IssueRunRequestKeyError"
    this.issueId = issueId
    this.runId = runId
    Object.setPrototypeOf(this, IssueRunRequestKeyError.prototype)
  }
}

/** What an engine hands back once it accepted a dispatch. */
export interface IssueRunDispatch {
  /** Engine-native id of the work item the engine created. */
  targetId: string
  targetRef?: Record<string, string>
  /** `running` when the engine already picked it up, `queued` while it waits. */
  status: Extract<IssueRunStatus, "queued" | "running">
}

export interface ClaimIssueRunInput {
  issueId: string
  /** Owning workspace id, mirrored from the issue. */
  projectId: string
  adapterId: string
  kind: IssueRunKind
  by: IssueActor
  /** Lineage, when an issue wakeup started this run. */
  wakeup?: IssueRunWakeup
  /** The execution run the engine work runs under (ADR-0264 §5). */
  parentRunId?: string
  /** The earlier run this one goes on from (ADR-0288 §4). */
  continues?: IssueRun["continues"]
  /** Where the issue goes if this run hands it back: the column the earlier run took it from. */
  statusBefore?: IssueStatus
  /**
   * The caller's idempotency key. A claim whose key a run of the same issue
   * already carries is refused with `IssueRunRequestKeyError`, checked in the
   * claim's transaction, so a repeated start never runs the work twice.
   */
  requestKey?: string
  /**
   * The engine item, when it already exists at claim time. Omitted on the
   * dispatch path: `startIssueRun` claims first and binds what the engine
   * returns (`bindIssueRunDispatch`), so the claim itself is the lock.
   */
  targetId?: string
  pendingDispatchId?: string
  targetRef?: Record<string, string>
  status?: Extract<IssueRunStatus, "queued" | "running">
  /** Test injection. */
  now?: number
}

/**
 * Claim the issue for one run: refuse when it already has an active run,
 * otherwise insert the row and append `run_started`, in one transaction.
 *
 * This is the start lock. The active-run check and the insert share the
 * transaction, so two dispatches racing for the same issue cannot both pass
 * (Dexie serialises read-write transactions over the same table). The row is
 * `queued` with an empty `targetId` until the engine accepts; `moveIssue`
 * already treats the issue as runtime-owned from here.
 */
export async function claimIssueRun(input: ClaimIssueRunInput): Promise<IssueRun> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const now = input.now ?? Date.now()
  const row: IssueRun = {
    id: newIssueRunId(),
    issueId: input.issueId,
    projectId: input.projectId,
    adapterId: input.adapterId,
    kind: input.kind,
    targetId: input.targetId ?? "",
    ...(input.pendingDispatchId &&
      !input.targetId && { pendingDispatchId: input.pendingDispatchId }),
    ...(input.targetRef ? { targetRef: input.targetRef } : {}),
    status: input.status ?? "queued",
    by: input.by,
    startedAt: now,
    updatedAt: now,
    artifacts: [],
    ...(input.wakeup ? { wakeup: input.wakeup } : {}),
    ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
    ...(input.continues ? { continues: input.continues } : {}),
    ...(input.statusBefore ? { statusBefore: input.statusBefore } : {}),
    ...(input.requestKey ? { requestKey: input.requestKey } : {}),
  }
  await db.transaction("rw", db.issueRuns, db.issueEvents, async () => {
    if (input.requestKey) {
      const prior = await findIssueRunByRequestKey(input.issueId, input.requestKey)
      if (prior) throw new IssueRunRequestKeyError(input.issueId, prior.id)
    }
    const active = await activeRunOf(input.issueId)
    if (active) throw new IssueRunActiveError(input.issueId, active.id)
    scope.assertActive()
    await db.issueRuns.add(row)
    scope.assertActive()
    await appendIssueEvent({
      issueId: input.issueId,
      payload: {
        kind: "run_started",
        runId: row.id,
        adapterId: input.adapterId,
        by: input.wakeup ? wakeupTrailActor(input.wakeup.taskId) : input.by,
      },
    })
    scope.assertActive()
  })
  return row
}

/**
 * Record what the engine accepted onto a claimed run. Returns the bound row,
 * or `undefined` when the claim is gone or no longer active (a cancel landed
 * while the engine was accepting). `statusBefore` is the issue status the
 * caller read in the same transaction, before it moved the issue on.
 */
export async function bindIssueRunDispatch(
  id: string,
  dispatch: IssueRunDispatch,
  statusBefore: IssueStatus | undefined,
  now = Date.now()
): Promise<IssueRun | undefined> {
  const db = getDb()
  return db.transaction("rw", db.issueRuns, async () => {
    const existing = await db.issueRuns.get(id)
    if (!existing || !isActiveIssueRunStatus(existing.status)) return undefined
    const next: IssueRun = {
      ...existing,
      targetId: dispatch.targetId,
      status: dispatch.status,
      updatedAt: now,
      // A claim that goes on from an earlier run already knows its column.
      ...(statusBefore && !existing.statusBefore ? { statusBefore } : {}),
    }
    delete next.pendingDispatchId
    if (dispatch.targetRef) next.targetRef = dispatch.targetRef
    else delete next.targetRef
    await db.issueRuns.put(next)
    return next
  })
}

/** True while the run is claimed but its engine has not accepted yet. */
export function isUnboundIssueRun(run: Pick<IssueRun, "targetId">): boolean {
  return run.targetId === ""
}

async function activeRunOf(issueId: string): Promise<IssueRun | undefined> {
  const table = getDb().issueRuns
  return (
    (await table.where("[issueId+status]").equals([issueId, "queued"]).first()) ??
    (await table.where("[issueId+status]").equals([issueId, "running"]).first())
  )
}

export async function getIssueRun(id: string): Promise<IssueRun | undefined> {
  return getDb().issueRuns.get(id)
}

/**
 * The run of an issue a start with this request key claimed, if any. The key
 * is unindexed, so this reads the issue's runs (a handful).
 */
export async function findIssueRunByRequestKey(
  issueId: string,
  requestKey: string
): Promise<IssueRun | undefined> {
  if (!requestKey) return undefined
  const rows = await getDb().issueRuns.where("issueId").equals(issueId).toArray()
  return rows.find((row) => row.requestKey === requestKey)
}

export interface ListIssueRunsQuery {
  issueId?: string
  projectId?: string
  status?: IssueRunStatus
  /** Only `queued` / `running` rows. Ignored when `status` is given. */
  activeOnly?: boolean
}

const ACTIVE_STATUSES: readonly IssueRunStatus[] = ["queued", "running"]

/** Newest first. At least one of `issueId` / `projectId` should be given. */
export async function listIssueRuns(query: ListIssueRunsQuery = {}): Promise<IssueRun[]> {
  const table = getDb().issueRuns
  const { issueId, projectId } = query
  // A status filter always goes through an index: settled history only grows,
  // and the reconciler asks for the few active rows on every pass.
  const statuses =
    query.status !== undefined ? [query.status] : query.activeOnly ? ACTIVE_STATUSES : undefined
  let rows: IssueRun[]
  if (issueId !== undefined) {
    rows = statuses
      ? await table
          .where("[issueId+status]")
          .anyOf(statuses.map((status) => [issueId, status]))
          .toArray()
      : await table.where("issueId").equals(issueId).toArray()
  } else if (projectId !== undefined) {
    rows = statuses
      ? await table
          .where("[projectId+status]")
          .anyOf(statuses.map((status) => [projectId, status]))
          .toArray()
      : await table.where("projectId").equals(projectId).toArray()
  } else {
    rows = statuses ? await table.where("status").anyOf(statuses).toArray() : await table.toArray()
  }
  return rows.sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? -1 : 1))
}

/**
 * Whether this move would complete an issue whose newest result no person
 * judged (ADR-0288 §6). A person's own move is their decision, and a tracker
 * the issue is synced with reports a completion that already happened there.
 * Runs inside the caller's transaction.
 */
export async function hasUnjudgedResult(
  issueId: string,
  to: IssueStatus,
  by: IssueActor
): Promise<boolean> {
  if (to !== "done" || by.kind === "human" || isSyncActor(by)) return false
  const runs = await getDb().issueRuns.where("issueId").equals(issueId).toArray()
  const delivered = deliveredIssueRun(runs)
  return delivered !== undefined && awaitsVerdict(delivered)
}

/** True while any `queued` / `running` run exists for the issue. */
export async function hasActiveIssueRun(issueId: string): Promise<boolean> {
  return (await activeRunOf(issueId)) !== undefined
}

/**
 * Ids of every issue in the workspace with an active run. Feeds
 * `issueRunHint` on the board and the workspace overview tile.
 */
export async function listActiveIssueRunIssueIds(projectId: string): Promise<Set<string>> {
  const db = getDb()
  const rows = await db.issueRuns
    .where("[projectId+status]")
    .anyOf([
      [projectId, "queued"],
      [projectId, "running"],
    ])
    .toArray()
  return new Set(rows.map((row) => row.issueId))
}

/**
 * The most recent run whose engine-native id is `targetId`. Lets a federated
 * source badge an engine row with the issue it was dispatched from.
 */
export async function getIssueRunByTarget(
  kind: IssueRunKind,
  targetId: string
): Promise<IssueRun | undefined> {
  const rows = await getDb().issueRuns.where("targetId").equals(targetId).toArray()
  const matching = rows.filter((row) => row.kind === kind)
  if (matching.length === 0) return undefined
  return matching.sort((a, b) => b.startedAt - a.startedAt)[0]
}

/**
 * Index of `targetId → run` for every run of `kind` in the workspace, so a
 * federated source can annotate a whole board in one query.
 */
export async function mapIssueRunsByTarget(
  projectId: string,
  kind: IssueRunKind
): Promise<Map<string, IssueRun>> {
  const rows = await getDb().issueRuns.where("projectId").equals(projectId).toArray()
  const map = new Map<string, IssueRun>()
  for (const row of rows.filter((candidate) => candidate.kind === kind)) {
    const previous = map.get(row.targetId)
    if (!previous || row.startedAt > previous.startedAt) map.set(row.targetId, row)
  }
  return map
}

/** Mark a `queued` run as picked up by the engine. No-op for any other state. */
export async function markIssueRunRunning(id: string, now = Date.now()): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issueRuns, async () => {
    const existing = await db.issueRuns.get(id)
    if (!existing || existing.status !== "queued") return
    await db.issueRuns.put({ ...existing, status: "running", updatedAt: now })
  })
}

/**
 * Record that stopping an active run could not be confirmed (the engine stopped
 * answering polls and cancel failed, or cancel threw, or the engine has not
 * answered the dispatch yet). Leaves `status` active so the issue's run lock
 * stays held against overlapping dispatches.
 *
 * `requireUnbound` records it only on a claim the engine has not accepted yet,
 * checked in the same transaction: once the engine's answer is bound the issue
 * may have moved, and the stop must go through the bound run's cancel instead.
 */
export async function markIssueRunStopUnconfirmed(
  id: string,
  input: {
    at: number
    reason: string
    failedPolls?: number
    stopRequested?: IssueRunStopRequest
    requireUnbound?: boolean
  },
  now = Date.now()
): Promise<IssueRun | undefined> {
  const db = getDb()
  return db.transaction("rw", db.issueRuns, async () => {
    const existing = await db.issueRuns.get(id)
    if (!existing || !isActiveIssueRunStatus(existing.status)) return undefined
    if (input.requireUnbound && !isUnboundIssueRun(existing)) return undefined
    // A stop someone asked for outlives a later failed attempt at it: the
    // retry that fails again must not turn it back into a give-up.
    const stopRequested = input.stopRequested ?? existing.stopUnconfirmed?.stopRequested
    const next: IssueRun = {
      ...existing,
      error: input.reason,
      stopUnconfirmed: {
        id: existing.stopUnconfirmed
          ? interruptionId(existing.stopUnconfirmed)
          : crypto.randomUUID(),
        at: input.at,
        reason: input.reason,
        ...(input.failedPolls !== undefined ? { failedPolls: input.failedPolls } : {}),
        ...(stopRequested ? { stopRequested } : {}),
      },
      updatedAt: now,
    }
    await db.issueRuns.put(next)
    return next
  })
}

/** What a requested stop settles with once the engine confirms it. */
export type IssueRunStopRequest = NonNullable<
  NonNullable<IssueRun["stopUnconfirmed"]>["stopRequested"]
>

/**
 * Clear an unconfirmed-stop marker once the engine answers polls again. Only
 * a give-up clears this way: a stop someone requested stays until the engine
 * confirms it.
 */
export async function clearIssueRunStopUnconfirmed(id: string, now = Date.now()): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issueRuns, async () => {
    const existing = await db.issueRuns.get(id)
    if (!existing || !existing.stopUnconfirmed || existing.stopUnconfirmed.stopRequested) return
    const next: IssueRun = { ...existing, updatedAt: now }
    delete next.stopUnconfirmed
    delete next.error
    await db.issueRuns.put(next)
  })
}

/**
 * Record the execution run the engine work runs as (ADR-0264 §5): the child
 * run of the latest attempt. Kept on a settled run too, so its history names
 * the run that produced its outcome. No-op for a missing row or the same id.
 */
export async function recordIssueRunExecution(
  id: string,
  executionRunId: string,
  now = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issueRuns, async () => {
    const existing = await db.issueRuns.get(id)
    if (!existing || existing.executionRunId === executionRunId) return
    await db.issueRuns.put({ ...existing, executionRunId, updatedAt: now })
  })
}

/**
 * Attach an artifact (PR, branch, worktree, session) to a run and append
 * `artifact_linked` to the issue's trail. Idempotent per href and pinned version.
 */
export async function linkIssueRunArtifact(
  id: string,
  artifact: IssueRunArtifact,
  now = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issueRuns, db.issueEvents, async () => {
    const existing = await db.issueRuns.get(id)
    if (!existing) return
    assertNewDeliveryReceipt(artifact)
    if (existing.artifacts.some((candidate) => sameIssueArtifact(candidate, artifact))) return
    await db.issueRuns.put({
      ...existing,
      artifacts: [...existing.artifacts, artifact],
      updatedAt: now,
    })
    await appendIssueEvent({
      issueId: existing.issueId,
      payload: { kind: "artifact_linked", label: artifact.label, href: artifact.href, runId: id },
    })
  })
}

function assertNewDeliveryReceipt(artifact: IssueRunArtifact): void {
  const receipt = artifact.delivery
  if (
    receipt &&
    (receipt.acceptedAt !== undefined ||
      (!receipt.snapshot && !receipt.externalVersion?.trim()) ||
      receipt.digest !== deliveryDigest(artifact.href, receipt) ||
      receipt.id !== `delivery:${receipt.digest}`)
  )
    throw new Error("Invalid delivery receipt")
}

/**
 * Acceptance of one delivered version, separate from engine success and bound
 * to the exact delivered version. `by` is whoever decided: a person at the
 * deliverables section, or a host path acting on a person's recorded decision.
 *
 * When the issue is held for acceptance (`Issue.completionHold`, ADR-0264 §2)
 * and this run started under the hold, the hold is marked accepted in the same
 * transaction, which lets automation complete the issue afterwards.
 */
export async function acceptIssueDeliverable(
  runId: string,
  deliveryId: string,
  expectedDigest: string,
  now = Date.now(),
  by: IssueActor = { kind: "human" }
): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.issueRuns, db.issueEvents, db.issues, async () => {
    const run = await db.issueRuns.get(runId)
    const artifact = run?.artifacts.find((row) => row.delivery?.id === deliveryId)
    const receipt = artifact?.delivery
    if (
      !run ||
      !artifact ||
      !receipt ||
      (!receipt.snapshot && !receipt.externalVersion) ||
      receipt.digest !== expectedDigest ||
      deliveryDigest(artifact.href, receipt) !== expectedDigest
    )
      throw new Error("Delivery version changed or is unavailable")
    if (receipt.acceptedAt !== undefined) return receipt.acceptedAt
    receipt.acceptedAt = now
    delete receipt.acceptanceVoidedAt
    await db.issueRuns.put({ ...run, updatedAt: now })
    await appendIssueEvent({
      issueId: run.issueId,
      payload: {
        kind: "deliverable_accepted",
        label: artifact.label,
        runId,
        deliveryId,
        digest: expectedDigest,
        by,
      },
    })
    const issue = await db.issues.get(run.issueId)
    const hold = issue?.completionHold
    if (issue && hold && hold.accepted === undefined && run.startedAt >= hold.since) {
      await db.issues.put({
        ...issue,
        completionHold: {
          ...hold,
          accepted: { at: now, by, runId, deliveryId, digest: expectedDigest },
        },
        updatedAt: now,
      })
    }
    return now
  })
}

function interruptionId(stop: NonNullable<IssueRun["stopUnconfirmed"]>): string {
  return stop.id ?? String(stop.at)
}

export function issueRunStopKey(
  run: Pick<IssueRun, "id" | "targetId" | "stopUnconfirmed">
): string | undefined {
  const stop = run.stopUnconfirmed
  return stop && JSON.stringify([run.id, run.targetId, interruptionId(stop)])
}

export type SettleIssueRunInput =
  | { status: "succeeded"; summary?: string; artifacts?: IssueRunArtifact[] }
  /**
   * A periodic wakeup's run reporting that it looked and there was nothing to
   * deliver. Settles as `succeeded` with the note as its summary, but the
   * trail says `run_checked_in` rather than `run_succeeded`: no verdict was
   * delivered, and the caller (`checkInIssueRun`) leaves the issue where it
   * was instead of advancing it to review.
   */
  | { status: "succeeded"; mode: "checkin"; note: string }
  | { status: "failed"; error: string; artifacts?: IssueRunArtifact[] }
  /**
   * `reason` is kept on the row's `error` field for the run history; it is not
   * a failure. `releaseRequestKey` clears the idempotency key when an unbound
   * claim is aborted by a policy change during dispatch, so a later retry after
   * the block lifts (e.g. resuming a paused project) is not answered with the
   * aborted claim.
   */
  | {
      status: "cancelled"
      reason?: string
      releaseRequestKey?: boolean
      by?: IssueActor
      takeover?: { by: IssueActor; reason: string; at: number }
      /** Check the interruption and engine target in the settlement transaction. */
      expectedStopKey?: string
    }

/**
 * Move a run to a terminal state and append the matching trail event. Returns
 * the settled row, or `undefined` when the run does not exist or was already
 * terminal (settling is one-shot; the first terminal write wins).
 */
export async function settleIssueRun(
  id: string,
  input: SettleIssueRunInput,
  now = Date.now()
): Promise<IssueRun | undefined> {
  const scope = captureDatabaseScope()
  const db = getDb()
  return db.transaction("rw", db.issueRuns, db.issueEvents, async () => {
    const existing = await db.issueRuns.get(id)
    scope.assertActive()
    if (!existing || !isActiveIssueRunStatus(existing.status)) return undefined
    if (
      input.status === "cancelled" &&
      input.expectedStopKey !== undefined &&
      input.expectedStopKey !== issueRunStopKey(existing)
    ) {
      return undefined
    }

    const extraArtifacts = "artifacts" in input ? (input.artifacts ?? []) : []
    const artifacts = [...existing.artifacts]
    for (const artifact of extraArtifacts) {
      if (artifacts.some((candidate) => sameIssueArtifact(candidate, artifact))) continue
      assertNewDeliveryReceipt(artifact)
      artifacts.push(artifact)
      await appendIssueEvent({
        issueId: existing.issueId,
        payload: { kind: "artifact_linked", label: artifact.label, href: artifact.href, runId: id },
      })
      scope.assertActive()
    }

    const next: IssueRun = {
      ...existing,
      status: input.status,
      updatedAt: now,
      endedAt: now,
      artifacts,
    }
    delete next.summary
    delete next.error
    delete next.pendingDispatchId
    delete next.stopUnconfirmed
    if ("mode" in input) {
      next.summary = input.note
      next.checkedIn = true
      await appendIssueEvent({
        issueId: existing.issueId,
        payload: {
          kind: "run_checked_in",
          runId: id,
          adapterId: existing.adapterId,
          note: input.note,
        },
      })
    } else if (input.status === "succeeded") {
      if (input.summary) next.summary = input.summary
      await appendIssueEvent({
        issueId: existing.issueId,
        payload: {
          kind: "run_succeeded",
          runId: id,
          adapterId: existing.adapterId,
          ...(input.summary ? { summary: input.summary } : {}),
        },
      })
    } else if (input.status === "cancelled") {
      // A cancel is somebody's decision, not an engine failure: its own trail
      // kind, so a subscriber to `run_failed` never hears about it.
      if (input.reason) next.error = input.reason
      if (input.releaseRequestKey) delete next.requestKey
      if (input.takeover) next.takeover = input.takeover
      await appendIssueEvent({
        issueId: existing.issueId,
        payload: {
          kind: "run_cancelled",
          runId: id,
          adapterId: existing.adapterId,
          ...(input.reason ? { reason: input.reason } : {}),
          ...(input.by ? { by: input.by } : {}),
          ...(input.takeover ? { takeover: true as const } : {}),
        },
      })
    } else {
      next.error = input.error
      await appendIssueEvent({
        issueId: existing.issueId,
        payload: {
          kind: "run_failed",
          runId: id,
          adapterId: existing.adapterId,
          error: input.error,
        },
      })
    }
    scope.assertActive()
    await db.issueRuns.put(next)
    scope.assertActive()
    return next
  })
}

/**
 * Refuse to drop the tracking of live work: throws `IssueRunActiveError` for
 * the first of `issueIds` that still has a `queued` / `running` run. Deleting
 * that row would leave its engine running with nothing to poll, cancel or
 * settle it, so the run has to be cancelled (`cancelIssueRun`, which waits
 * for the engine to take the cancel) before its issue can go. `deleteIssue`
 * and `deleteIssueProject` call this inside their own transaction.
 */
export async function assertNoActiveIssueRuns(
  issueIds: readonly string[],
  db = getDb()
): Promise<void> {
  if (issueIds.length === 0) return
  const wanted = new Set(issueIds)
  const active = await db.issueRuns
    .where("status")
    .anyOf(ACTIVE_STATUSES)
    .filter((run) => wanted.has(run.issueId))
    .first()
  if (active) throw new IssueRunActiveError(active.issueId, active.id)
}

/** Cascade target for `deleteIssue`. */
export async function deleteIssueRuns(issueId: string): Promise<string[]> {
  const table = getDb().issueRuns
  const ids = (await table.where("issueId").equals(issueId).primaryKeys()) as string[]
  await table.where("issueId").equals(issueId).delete()
  return ids
}

/** Cascade target for deleting a whole issue-project. Returns the ids it removed. */
export async function deleteIssueRunsForIssues(
  issueIds: readonly string[],
  db = getDb()
): Promise<string[]> {
  if (issueIds.length === 0) return []
  const table = db.issueRuns
  const ids = (await table
    .where("issueId")
    .anyOf([...issueIds])
    .primaryKeys()) as string[]
  await table
    .where("issueId")
    .anyOf([...issueIds])
    .delete()
  return ids
}
