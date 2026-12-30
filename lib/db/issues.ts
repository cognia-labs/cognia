/**
 * Issue CRUD — Dexie table `issues` (schema v170).
 *
 * Local issues are the ONLY writable source of truth on the board; GitHub
 * mirrors and agent tasks reach it as read-only federated rows through
 * `lib/issues/sources/`. Nothing in this module knows about those.
 *
 * NAMING: `Issue.projectId` is the WORKSPACE (repo-wide isolation column);
 * `Issue.issueProjectId` is the delivery container. See the invariant block in
 * `types/issues/index.ts`.
 *
 * Mechanical module — no gating, no LLM, no i18n. Guard decisions live in
 * `lib/issues/state-machine.ts` and are *applied* here, matching how
 * `lib/db/goals.ts` stays mechanical while `lib/goal/runtime.ts` enforces
 * invariants.
 *
 * Every mutation appends to the activity trail (`lib/db/issue-events.ts`) in
 * the same transaction as the row write, so the timeline can never disagree
 * with the row.
 */

import type {
  Issue,
  IssueActor,
  IssueCompletionHold,
  IssueCycle,
  IssueExternalRef,
  IssueGithubRef,
  IssueOrigin,
  IssueEventPayload,
  IssuePriority,
  IssuePullRequestCiState,
  IssuePullRequestState,
  IssueStatus,
  IssueTriageState,
} from "@cognia/plugin-contract/types/issues/index"
import {
  ISSUE_STAGE_MAX,
  externalKeyOf,
  isIssuePullRequestCiState,
  isIssuePullRequestState,
  isIssueStage,
  statusCategoryOf,
} from "@cognia/plugin-contract/types/issues/index"
import { formatIssueIdentifier } from "@/lib/issues/identifier"
import {
  canMoveIssue,
  COMPLETION_OVERRIDE_REASON_MAX,
  isAcceptancePending,
  statusTimestampPatch,
  type IssueCompletionHoldRef,
  type IssueMoveError,
} from "@/lib/issues/state-machine"
import { FULL_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import { getDb } from "./schema"
import { acceptanceScopeTables, applyAcceptanceOpinion } from "./issue-acceptance-scope"
import { allocateIssueNumber } from "./issue-counters"
import { appendIssueEvent, deleteIssueEvents } from "./issue-events"
import {
  assertNoActiveIssueRuns,
  deleteIssueRuns,
  hasActiveIssueRun,
  hasUnjudgedResult,
} from "./issue-runs"
import { recordTombstones } from "./tombstones"
import type { ListIssuesQuery } from "@cognia/plugin-contract/lib/db/issues"

/**
 * May `cycle` plan this issue? A cycle or milestone lives in one workspace,
 * and one bound to a project (`issueProjectId`) plans only that project's
 * issues: a milestone of project A holding project B's work would count it
 * toward A's delivery, and dangle once A is deleted.
 */
function assertCycleHolds(
  cycle: IssueCycle,
  issue: Pick<Issue, "projectId" | "issueProjectId">
): void {
  if (cycle.projectId !== issue.projectId) throw new Error("Cycle must be in the same workspace")
  if (cycle.issueProjectId !== undefined && cycle.issueProjectId !== issue.issueProjectId) {
    throw new Error("This cycle belongs to another project")
  }
}

/** A sub-issue that left its parent with no trail entry the parent could react to. */
export interface ChildDeparture {
  parentId: string
  childId: string
  /** The child's status and stage when it left. */
  status: IssueStatus
  stage?: number
}

/**
 * Let parents whose children were deleted check their sub-issue hand-off
 * again: with an unfinished child gone, the rest may now all be done. A
 * deleted child leaves no trail behind, so nothing else would tell them.
 * Loaded lazily for the same reason as `cascadeIssueWakeups`.
 */
export function recheckParentsAfterDeparture(departures: readonly ChildDeparture[]): void {
  if (departures.length === 0) return
  void import("@/lib/issues/wakeups/bridge")
    .then(({ relayChildDepartures }) => relayChildDepartures(departures))
    .catch(() => {})
}
export type { ListIssuesQuery } from "@cognia/plugin-contract/lib/db/issues"

function newIssueId(): string {
  return `iss_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Write the polymorphic assignee together with its two flat mirrors.
 * IndexedDB cannot index nested paths, so `assigneeKind` / `assigneeId` exist
 * purely to make "assigned to me" and per-agent filters indexable. Keeping the
 * three in one helper is what stops them drifting apart.
 */
function withAssignee(row: Issue, assignee: IssueActor | null): Issue {
  const next = { ...row }
  if (assignee === null) {
    delete next.assignee
    delete next.assigneeKind
    delete next.assigneeId
    return next
  }
  next.assignee = assignee
  next.assigneeKind = assignee.kind
  if (assignee.id === undefined) delete next.assigneeId
  else next.assigneeId = assignee.id
  return next
}

export interface CreateIssueInput {
  /** Owning workspace id. */
  projectId: string
  /** Owning delivery container. */
  issueProjectId: string
  title: string
  description?: string
  status?: IssueStatus
  priority?: IssuePriority
  assignee?: IssueActor
  createdBy: IssueActor
  labelIds?: string[]
  githubRef?: IssueGithubRef
  /** Where the issue was filed from (IM); omitted for board-created issues. */
  origin?: IssueOrigin
  parentId?: string
  blockedBy?: string[]
  dueDate?: number
  estimate?: number
  /** Sub-issue stage (`Issue.stage`), 1 to `ISSUE_STAGE_MAX`. */
  stage?: number
  /** File it into triage (`Issue.triage`). */
  triage?: IssueTriageState
  cycleId?: string
  /** Links into other systems, e.g. the row this issue was imported from. */
  externalRefs?: IssueExternalRef[]
}

/** The GitHub link as an `externalRefs` entry, so one lookup finds every provider. */
export function githubExternalRef(ref: IssueGithubRef): IssueExternalRef {
  return {
    provider: "github",
    externalId: `${ref.repoFullName}#${ref.number}`,
    url: ref.htmlUrl,
    label: `${ref.repoFullName}#${ref.number}`,
  }
}

/**
 * Write `externalRefs` together with its indexed mirror. One entry per
 * `provider:externalId`; a later entry for the same key replaces the earlier
 * one. Link writers merge existing sync metadata when refreshing a ref.
 */
function withExternalRefs(row: Issue, refs: readonly IssueExternalRef[]): Issue {
  const byKey = new Map<string, IssueExternalRef>()
  for (const ref of refs) byKey.set(externalKeyOf(ref), ref)
  const externalRefs = [...byKey.values()]
  return { ...row, externalRefs, externalKeys: externalRefs.map(externalKeyOf) }
}

/**
 * Create an issue. Number allocation, identifier formatting, the row write and
 * the `created` event all happen in one transaction — a crash mid-way must not
 * burn an identifier or leave an issue with no trail.
 */
export async function createIssue(input: CreateIssueInput): Promise<Issue> {
  return (await createIssueWithResult(input)).issue
}

/** Next free `order` per project and status, once a batch has looked it up. */
type ColumnTails = Map<string, number>

function creationTables(db: ReturnType<typeof getDb>) {
  return [db.issues, db.issueEvents, db.issueCounters, db.issueProjects, db.issueCycles]
}

/** The same atomic create, with its deduplication result for import reconciliation. */
export async function createIssueWithResult(
  input: CreateIssueInput
): Promise<{ issue: Issue; created: boolean }> {
  const db = getDb()
  return db.transaction("rw", creationTables(db), () => insertIssue(input, new Map()))
}

/**
 * Create several issues in one transaction, reading the end of each column
 * once. `work` may catch what `create` throws and go on: a refused issue is
 * refused before anything is written for it.
 */
export async function createIssueBatch<T>(
  work: (create: typeof createIssueWithResult) => Promise<T>
): Promise<T> {
  const db = getDb()
  const tails: ColumnTails = new Map()
  return db.transaction("rw", creationTables(db), () => work((input) => insertIssue(input, tails)))
}

/** Runs inside a transaction over `creationTables`. */
async function insertIssue(
  input: CreateIssueInput,
  tails: ColumnTails
): Promise<{ issue: Issue; created: boolean }> {
  const db = getDb()
  // Read before the first refusal: a transaction that has asked for nothing yet
  // is committed while the caller handles the error.
  const project = await db.issueProjects.get(input.issueProjectId)
  const title = input.title.trim()
  if (!title) throw new Error("Issue title is required")
  if (input.stage !== undefined && !isIssueStage(input.stage)) {
    throw new Error(`Stage must be an integer from 1 to ${ISSUE_STAGE_MAX}`)
  }

  if (!project) throw new Error(`Unknown issue project: ${input.issueProjectId}`)
  // The workspace and the container arrive as two independent inputs, so
  // nothing but this check stops them disagreeing. A row whose `projectId`
  // is not the container's workspace is invisible on both boards: the
  // console lists by workspace and the rail filters by container, and no
  // single workspace satisfies both. Agent tools take the container id
  // straight from a model, which is exactly how a stale id gets here.
  if (project.projectId !== input.projectId) {
    throw new Error(
      `Issue project ${input.issueProjectId} belongs to workspace ${project.projectId}, not ${input.projectId}`
    )
  }

  // The same checks `setIssueParent` and `addIssueBlocker` make later: a
  // relation to a row that does not exist, or lives in another workspace,
  // is a dangling link no board can draw.
  const related = [
    ...(input.parentId ? [{ id: input.parentId, role: "Parent" }] : []),
    ...[...new Set(input.blockedBy ?? [])].map((id) => ({ id, role: "Blocker" })),
  ]
  for (const relation of related) {
    const other = await db.issues.get(relation.id)
    if (!other) throw new Error(`Unknown issue: ${relation.id}`)
    if (other.projectId !== input.projectId) {
      throw new Error(`${relation.role} must be in the same workspace`)
    }
  }

  if (input.cycleId) {
    const cycle = await db.issueCycles.get(input.cycleId)
    if (!cycle) throw new Error(`Unknown cycle: ${input.cycleId}`)
    assertCycleHolds(cycle, input)
  }

  const status = input.status ?? "backlog"
  // IndexedDB serializes these read/write transactions across tabs too.
  // Check before allocating a number or recording a second creation event.
  for (const ref of input.externalRefs ?? []) {
    const existing = await db.issues.where("externalKeys").equals(externalKeyOf(ref)).first()
    if (existing) return { issue: existing, created: false }
  }
  const number = await allocateIssueNumber(input.issueProjectId, project.key)
  const now = Date.now()

  const column = JSON.stringify([input.issueProjectId, status])
  let order = tails.get(column)
  if (order === undefined) {
    order = 0
    await db.issues
      .where("[issueProjectId+status]")
      .equals([input.issueProjectId, status])
      .each((row) => {
        order = Math.max(order!, row.order + 1)
      })
  }
  tails.set(column, order + 1)

  let row: Issue = {
    id: newIssueId(),
    identifier: formatIssueIdentifier(project.key, number),
    number,
    projectId: input.projectId,
    issueProjectId: input.issueProjectId,
    title,
    ...(input.description ? { description: input.description } : {}),
    status,
    statusCategory: statusCategoryOf(status),
    priority: input.priority ?? "none",
    createdBy: input.createdBy,
    labelIds: input.labelIds ?? [],
    order,
    ...(input.githubRef ? { githubRef: input.githubRef } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.parentId ? { parentId: input.parentId } : {}),
    blockedBy: [...new Set(input.blockedBy ?? [])],
    ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
    ...(input.estimate !== undefined ? { estimate: input.estimate } : {}),
    ...(input.stage !== undefined ? { stage: input.stage } : {}),
    ...(input.triage ? { triage: input.triage } : {}),
    ...(input.cycleId ? { cycleId: input.cycleId } : {}),
    externalRefs: [],
    externalKeys: [],
    createdAt: now,
    updatedAt: now,
  }
  row = withAssignee(row, input.assignee ?? null)
  row = withExternalRefs(row, [
    ...(input.githubRef ? [githubExternalRef(input.githubRef)] : []),
    ...(input.externalRefs ?? []),
  ])
  if (row.parentId === row.id) delete row.parentId

  await db.issues.add(row)
  await appendIssueEvent({
    issueId: row.id,
    payload: { kind: "created", by: input.createdBy },
  })
  if (input.assignee) {
    await appendIssueEvent({
      issueId: row.id,
      payload: { kind: "assigned", to: input.assignee, by: input.createdBy },
    })
  }
  return { issue: row, created: true }
}

export async function getIssue(id: string): Promise<Issue | undefined> {
  return getDb().issues.get(id)
}

export async function getIssueByIdentifier(identifier: string): Promise<Issue | undefined> {
  return getDb().issues.where("identifier").equals(identifier).first()
}

export async function listIssues(query: ListIssuesQuery = {}): Promise<Issue[]> {
  const db = getDb()

  let rows: Issue[]
  if (query.parentId !== undefined) {
    rows = await db.issues.where("parentId").equals(query.parentId).toArray()
  } else if (query.cycleId !== undefined) {
    rows = await db.issues.where("cycleId").equals(query.cycleId).toArray()
  } else if (query.issueProjectId !== undefined) {
    rows = await db.issues.where("issueProjectId").equals(query.issueProjectId).toArray()
  } else if (query.projectId !== undefined) {
    rows = await db.issues.where("projectId").equals(query.projectId).toArray()
  } else if (query.assigneeKind !== undefined && query.assigneeId !== undefined) {
    rows = await db.issues
      .where("[assigneeKind+assigneeId]")
      .equals([query.assigneeKind, query.assigneeId])
      .toArray()
  } else if (query.statuses?.length) {
    rows = await db.issues
      .where("status")
      .anyOf([...query.statuses])
      .toArray()
  } else {
    rows = await db.issues.toArray()
  }

  return rows
    .filter((row) => {
      if (query.projectId !== undefined && row.projectId !== query.projectId) return false
      if (query.issueProjectId !== undefined && row.issueProjectId !== query.issueProjectId) {
        return false
      }
      if (query.statuses?.length && !query.statuses.includes(row.status)) return false
      if (query.assigneeKind !== undefined && row.assigneeKind !== query.assigneeKind) return false
      if (query.assigneeId !== undefined && row.assigneeId !== query.assigneeId) return false
      return true
    })
    .sort((a, b) => a.order - b.order || b.updatedAt - a.updatedAt)
}

export interface MoveIssueInput {
  id: string
  to: IssueStatus
  by: IssueActor
  /**
   * Why a person completes an issue held for acceptance before anything was
   * accepted (ADR-0264 §2). Recorded on `completion_overridden`; ignored on
   * any other move.
   */
  overrideReason?: string
  /**
   * The pending acceptance requirement the person was looking at, `null` for
   * none. For a door whose control outlives what it showed (a card in a chat):
   * completing past a requirement placed since then is refused as
   * `acceptance-required`. Omitted by a live view.
   */
  seenHold?: IssueCompletionHoldRef | null
  /**
   * Manual-order writes that give the issue its place in the new column. They
   * land in the same transaction as the status, or not at all when the move is
   * refused, so a board never shows the card in the new column at the wrong
   * place.
   */
  placement?: readonly IssueOrderChange[]
}

/** One manual-order write, as `reorderIssueColumn` produces them. */
export interface IssueOrderChange {
  sourceId: string
  order: number
}

function overrideReasonOf(raw: string | undefined): string | undefined {
  const reason = raw?.trim()
  return reason ? reason.slice(0, COMPLETION_OVERRIDE_REASON_MAX) : undefined
}

/**
 * Guarded status change. Returns `null` on success or a structured reason on
 * refusal — never throws for a policy denial, so the caller (drag handler, IM
 * callback, mobile action sheet, sync) can localize the message without
 * string matching.
 *
 * Whether a run holds the issue is read here, in the same transaction as the
 * write, from `issueRuns` — never taken from the caller. A board that drew a
 * stale "no run" snapshot, or a door that forgot to ask, still cannot move an
 * issue into or out of the column a run owns. A claim (`claimIssueRun`) holds
 * the issue from the moment it is written, before its engine accepted.
 */
export async function moveIssue(input: MoveIssueInput): Promise<IssueMoveError | null> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, db.issueRuns, async () => {
    const existing = await db.issues.get(input.id)
    if (!existing) return "issue-not-found" as const

    const hold = existing.completionHold
    const acceptancePending = isAcceptancePending(hold)
    const verdict = canMoveIssue(FULL_ISSUE_CAPABILITIES, existing.status, input.to, {
      runActive: await hasActiveIssueRun(existing.id),
      acceptancePending:
        acceptancePending || (await hasUnjudgedResult(existing.id, input.to, input.by)),
      actorKind: input.by.kind,
    })
    if (!verdict.allowed) return verdict.reason
    if (
      input.to === "done" &&
      acceptancePending &&
      input.seenHold !== undefined &&
      !(input.seenHold?.rootRunId === hold?.rootRunId && input.seenHold?.since === hold?.since)
    ) {
      return "acceptance-required"
    }

    const now = Date.now()
    const placement = input.placement ?? []
    await writeIssueOrders(
      placement.filter((change) => change.sourceId !== input.id),
      now
    )
    const order = placement.find((change) => change.sourceId === input.id)?.order ?? existing.order

    if (existing.status === input.to) {
      if (order !== existing.order) await db.issues.put({ ...existing, order, updatedAt: now })
      return null
    }

    const timestamps = statusTimestampPatch(input.to, now, existing)
    const next: Issue = {
      ...existing,
      status: input.to,
      statusCategory: statusCategoryOf(input.to),
      order,
      updatedAt: now,
    }
    for (const key of ["startedAt", "completedAt", "canceledAt"] as const) {
      const value = timestamps[key]
      if (value === undefined) delete next[key]
      else next[key] = value
    }
    // Reaching `done` ends the hold: its cycle is complete, accepted or not.
    if (input.to === "done") delete next.completionHold
    delete next.acceptedResult

    await db.issues.put(next)
    await appendIssueEvent({
      issueId: existing.id,
      payload: { kind: "status_changed", from: existing.status, to: input.to, by: input.by },
    })
    if (input.to === "done" && hold && acceptancePending) {
      // Only a person gets here (`canMoveIssue` refused everyone else).
      const reason = overrideReasonOf(input.overrideReason)
      await appendIssueEvent({
        issueId: existing.id,
        payload: {
          kind: "completion_overridden",
          rootRunId: hold.rootRunId,
          ...(reason ? { reason } : {}),
          by: input.by,
        },
      })
    }
    return null
  })
}

export interface HoldIssueCompletionInput {
  rootRunId: string
  profile: string
}

/**
 * Place an acceptance requirement on an issue for an execution root
 * (ADR-0264 §2). Idempotent for the same root (the first `since` is kept);
 * an issue another root already holds answers `hold-exists`, since one issue
 * carries one delivery at a time.
 */
export async function holdIssueCompletion(
  issueId: string,
  input: HoldIssueCompletionInput,
  now = Date.now()
): Promise<"issue-not-found" | "hold-exists" | null> {
  const db = getDb()
  return db.transaction("rw", db.issues, async () => {
    const existing = await db.issues.get(issueId)
    if (!existing) return "issue-not-found" as const
    if (existing.completionHold) {
      return existing.completionHold.rootRunId === input.rootRunId ? null : ("hold-exists" as const)
    }
    const completionHold: IssueCompletionHold = {
      rootRunId: input.rootRunId,
      profile: input.profile,
      since: now,
    }
    await db.issues.put({ ...existing, completionHold, updatedAt: now })
    return null
  })
}

/**
 * End a hold early because its root was stopped or cancelled. Only the root
 * that placed it may end it. Returns whether a hold was removed.
 */
export async function releaseIssueCompletionHold(
  issueId: string,
  rootRunId: string,
  now = Date.now()
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, async () => {
    const existing = await db.issues.get(issueId)
    if (existing?.completionHold?.rootRunId !== rootRunId) return false
    const next = { ...existing, updatedAt: now }
    delete next.completionHold
    await db.issues.put(next)
    return true
  })
}

/**
 * Clear an accepted receipt on a hold (keeping the hold active) when the
 * Host discovers the accepted changeset/PR head was superseded before the
 * issue could complete.
 */
export async function resetIssueCompletionHoldAcceptance(
  issueId: string,
  rootRunId: string,
  now = Date.now()
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, async () => {
    const existing = await db.issues.get(issueId)
    const hold = existing?.completionHold
    if (!existing || !hold || hold.rootRunId !== rootRunId || !hold.accepted) return false
    const nextHold = { ...hold }
    delete nextHold.accepted
    await db.issues.put({ ...existing, completionHold: nextHold, updatedAt: now })
    return true
  })
}

export interface AcceptIssueCompletionHoldInput {
  /** The root that holds the issue. */
  rootRunId: string
  /** The recorded decision that accepted the delivery: the receipt. */
  decisionId: string
  /** The revision the person accepted (a changeset head, an artifact revision). */
  digest: string
  label: string
  /** The person who decided. */
  by: IssueActor
}

/**
 * Satisfy a hold with an acceptance a person recorded as a delivery decision
 * on the holding root (ADR-0264 §2): the decision is the receipt, so
 * automation may complete the issue afterwards. Idempotent: a hold already
 * accepted answers when, whatever accepted it. `no-hold` when the root does
 * not hold the issue.
 */
export async function acceptIssueCompletionHold(
  issueId: string,
  input: AcceptIssueCompletionHoldInput,
  now = Date.now()
): Promise<{ at: number } | "no-hold"> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(issueId)
    const hold = existing?.completionHold
    if (!existing || !hold || hold.rootRunId !== input.rootRunId) return "no-hold" as const
    if (hold.accepted) return { at: hold.accepted.at }
    await db.issues.put({
      ...existing,
      completionHold: {
        ...hold,
        accepted: {
          at: now,
          by: input.by,
          runId: input.rootRunId,
          deliveryId: input.decisionId,
          digest: input.digest,
        },
      },
      updatedAt: now,
    })
    await appendIssueEvent({
      issueId,
      payload: {
        kind: "deliverable_accepted",
        label: input.label,
        runId: input.rootRunId,
        deliveryId: input.decisionId,
        digest: input.digest,
        by: input.by,
      },
    })
    return { at: now }
  })
}

/** Persist a manual reorder produced by `reorderIssueColumn`. */
export async function reorderIssues(
  changes: readonly IssueOrderChange[],
  now = Date.now()
): Promise<void> {
  if (changes.length === 0) return
  const db = getDb()
  await db.transaction("rw", db.issues, () => writeIssueOrders(changes, now))
}

/** Runs inside a transaction over `issues`. */
async function writeIssueOrders(changes: readonly IssueOrderChange[], now: number): Promise<void> {
  const db = getDb()
  for (const change of changes) {
    const row = await db.issues.get(change.sourceId)
    if (!row || row.order === change.order) continue
    // A reorder is a change to the row like any other, so `updatedAt` moves
    // with it: a paired phone pulls the rows whose `updatedAt` passed its
    // cursor (`lib/sync/desktop-sync-source.ts`), and a reorder that left it
    // alone never reached the phone. No trail entry: position is not part of
    // an issue's history.
    await db.issues.put({ ...row, order: change.order, updatedAt: now })
  }
}

export interface IssueUpdatePatch {
  title?: string
  description?: string
  priority?: IssuePriority
}

/**
 * Field edits. Each changed field appends its own event.
 *
 * Like every setter below, answers whether the issue was there to edit, as read
 * inside the write's own transaction: `false` means nothing was written because
 * the row is gone, and a value it already held still answers `true`.
 */
export async function updateIssue(
  id: string,
  patch: IssueUpdatePatch,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", acceptanceScopeTables(db), async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false

    const now = Date.now()
    const next: Issue = { ...existing, updatedAt: now }

    // Event ordering is the event module's job (`nextEventTs`): millisecond
    // wall-clock resolution is not enough to sequence several events from one
    // edit, so timestamps are never passed in from here.
    if (patch.title !== undefined) {
      const title = patch.title.trim()
      if (title && title !== existing.title) {
        next.title = title
        await appendIssueEvent({
          issueId: id,
          payload: { kind: "title_changed", from: existing.title, to: title, by },
        })
      }
    }
    if (patch.description !== undefined && patch.description !== existing.description) {
      next.description = patch.description
      await appendIssueEvent({
        issueId: id,
        payload: { kind: "description_changed", by },
      })
    }
    if (patch.priority !== undefined && patch.priority !== existing.priority) {
      next.priority = patch.priority
      await appendIssueEvent({
        issueId: id,
        payload: {
          kind: "priority_changed",
          from: existing.priority,
          to: patch.priority,
          by,
        },
      })
    }

    // A person who changes what is asked for has not accepted the result of it.
    const requirementChanged =
      next.title !== existing.title || next.description !== existing.description
    const scoped = requirementChanged
      ? await applyAcceptanceOpinion(next, { source: "requirement", by, now })
      : null
    await db.issues.put(scoped ?? next)
    return true
  })
}

/** Assign, reassign or clear. Emits the matching event kind, like `setAssignee`. */
export async function setIssueAssignee(
  id: string,
  assignee: IssueActor | null,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false

    const now = Date.now()
    const previous = existing.assignee ?? null
    const next = withAssignee({ ...existing, updatedAt: now }, assignee)
    await db.issues.put(next)

    if (previous && assignee) {
      await appendIssueEvent({
        issueId: id,
        payload: { kind: "reassigned", from: previous, to: assignee, by },
      })
    } else if (assignee) {
      await appendIssueEvent({
        issueId: id,
        payload: { kind: "assigned", to: assignee, by },
      })
    } else if (previous) {
      await appendIssueEvent({
        issueId: id,
        payload: { kind: "unassigned", from: previous, by },
      })
    }
    return true
  })
}

export async function addIssueLabel(id: string, labelId: string, by: IssueActor): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    if (existing.labelIds.includes(labelId)) return true
    const now = Date.now()
    await db.issues.put({
      ...existing,
      labelIds: [...existing.labelIds, labelId],
      updatedAt: now,
    })
    await appendIssueEvent({
      issueId: id,
      payload: { kind: "label_added", labelId, by },
    })
    return true
  })
}

export async function removeIssueLabel(
  id: string,
  labelId: string,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    if (!existing.labelIds.includes(labelId)) return true
    const now = Date.now()
    await db.issues.put({
      ...existing,
      labelIds: existing.labelIds.filter((candidate) => candidate !== labelId),
      updatedAt: now,
    })
    await appendIssueEvent({
      issueId: id,
      payload: { kind: "label_removed", labelId, by },
    })
    return true
  })
}

/**
 * Add a comment. Comments are `issueEvents` rows — see that module's header.
 * A person's comment on work they were asked to accept, or accepted, voids
 * that acceptance (`issue-acceptance-scope.ts`).
 */
export async function addIssueComment(id: string, body: string, by: IssueActor): Promise<boolean> {
  const text = body.trim()
  if (!text) return true
  const db = getDb()
  return db.transaction("rw", acceptanceScopeTables(db), async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const now = Date.now()
    await appendIssueEvent({
      issueId: id,
      payload: { kind: "commented", commentId: crypto.randomUUID(), body: text, by },
    })
    const scoped = await applyAcceptanceOpinion(existing, { source: "comment", by, now })
    await db.issues.put(scoped ?? { ...existing, updatedAt: now })
    return true
  })
}

/**
 * Move an issue to a different delivery container. The identifier is NOT
 * reallocated — it is a stable printed reference that may already be in a
 * commit message, so `MERC-2` stays `MERC-2` even after moving to project
 * `COGN`. This mirrors how Linear and GitHub both treat transferred issues.
 */
export async function moveIssueToProject(
  id: string,
  issueProjectId: string,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.issues,
    db.issueEvents,
    db.issueProjects,
    db.issueCycles,
    async () => {
      const existing = await db.issues.get(id)
      if (!existing) return false
      if (existing.issueProjectId === issueProjectId) return true
      const target = await db.issueProjects.get(issueProjectId)
      if (!target) throw new Error(`Unknown issue project: ${issueProjectId}`)
      // Same invariant as `createIssue`, and the only place a move could break
      // it. Re-homing the issue into the target's workspace instead would drag
      // its identifier, its trail and its runs across a boundary the rest of the
      // app treats as absolute, so the move is refused rather than repaired.
      if (target.projectId !== existing.projectId) {
        throw new Error(
          `Issue project ${issueProjectId} belongs to workspace ${target.projectId}, not ${existing.projectId}`
        )
      }

      const now = Date.now()
      const next: Issue = { ...existing, issueProjectId, updatedAt: now }
      // A milestone of the project it leaves cannot plan it any more (see
      // `assertCycleHolds`); a workspace-wide cycle still can. Taken out of the
      // milestone on the trail, so the move explains the change.
      const cycle = existing.cycleId ? await db.issueCycles.get(existing.cycleId) : undefined
      const leavesCycle =
        existing.cycleId !== undefined &&
        (!cycle || (cycle.issueProjectId !== undefined && cycle.issueProjectId !== issueProjectId))
      if (leavesCycle) delete next.cycleId
      await db.issues.put(next)
      await appendIssueEvent({
        issueId: id,
        payload: {
          kind: "project_changed",
          from: existing.issueProjectId,
          to: issueProjectId,
          by,
        },
      })
      if (leavesCycle) {
        await appendIssueEvent({
          issueId: id,
          payload: { kind: "cycle_changed", from: existing.cycleId, by },
        })
      }
      return true
    }
  )
}

export async function linkIssueToGithub(
  id: string,
  ref: IssueGithubRef,
  by: IssueActor
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return
    const now = Date.now()
    const previous = existing.githubRef
      ? [githubExternalRef(existing.githubRef)].map(externalKeyOf)
      : []
    const kept = (existing.externalRefs ?? []).filter(
      (candidate) => !previous.includes(externalKeyOf(candidate))
    )
    const nextRef = githubExternalRef(ref)
    const currentRef = existing.externalRefs?.find(
      (candidate) => externalKeyOf(candidate) === externalKeyOf(nextRef)
    )
    await db.issues.put(
      withExternalRefs({ ...existing, githubRef: ref, updatedAt: now }, [
        ...kept,
        { ...currentRef, ...nextRef },
      ])
    )
    await appendIssueEvent({
      issueId: id,
      payload: { kind: "github_linked", ref, by },
    })
  })
}

/**
 * Hard delete. Issues have no soft-delete tier: unlike memories (which the
 * retrieval layer must keep excluding) a deleted issue has no downstream
 * consumer, and `canceled` already covers "kept for the record".
 *
 * Refused with `IssueRunActiveError` while a run holds the issue (a claim
 * whose engine is still accepting counts): the run is cancelled first, so no
 * engine keeps working on an issue that no longer exists.
 */
export async function deleteIssue(id: string): Promise<boolean> {
  const db = getDb()
  let departure: ChildDeparture | undefined
  let existed = false
  await db.transaction(
    "rw",
    db.issues,
    db.issueEvents,
    db.issueRuns,
    db.syncTombstones,
    async () => {
      await assertNoActiveIssueRuns([id])
      const row = await db.issues.get(id)
      existed = row !== undefined
      departure = row?.parentId
        ? {
            parentId: row.parentId,
            childId: row.id,
            status: row.status,
            ...(row.stage !== undefined ? { stage: row.stage } : {}),
          }
        : undefined
      const eventIds = await deleteIssueEvents(id)
      const runIds = await deleteIssueRuns(id)
      const now = Date.now()
      // Relations point at the row by id. Children become top-level and the
      // issues this one blocked lose the blocker, silently: the deletion is
      // the event, and it is recorded on the row that no longer exists.
      await db.issues
        .where("parentId")
        .equals(id)
        .modify((row) => {
          delete row.parentId
          row.updatedAt = now
        })
      await db.issues
        .where("blockedBy")
        .equals(id)
        .modify((row) => {
          row.blockedBy = (row.blockedBy ?? []).filter((candidate) => candidate !== id)
          row.updatedAt = now
        })
      await db.issues.delete(id)
      // All three tables are companion-synced, and a pull only ever carries
      // rows that still exist, so without these the board on a paired phone
      // keeps an issue the host deleted, and its trail and runs outlive even
      // that as rows pointing at nothing.
      const at = now
      await recordTombstones("issues", [id], at)
      await recordTombstones("issueEvents", eventIds, at)
      await recordTombstones("issueRuns", runIds, at)
    }
  )
  // Wakeups live in the scheduler, which has timers to disarm that a Dexie
  // transaction cannot, so they go after the commit.
  cascadeIssueWakeups([id])
  if (departure) recheckParentsAfterDeparture([departure])
  return existed
}

/**
 * Remove the wakeups of deleted issues. Loaded lazily: the CRUD layer must not
 * pull the scheduler graph in at import time, and a rule that survives a
 * failed cascade is also removed by its executor the next time it fires.
 */
export function cascadeIssueWakeups(
  issueIds: readonly string[],
  scope?: { isActive(): boolean }
): void {
  if (issueIds.length === 0) return
  void import("@/lib/issues/wakeups/service")
    .then(({ cascadeDeleteIssueWakeups }) => {
      if (!scope || scope.isActive()) cascadeDeleteIssueWakeups(issueIds)
    })
    .catch(() => {})
}

/**
 * Set or clear the parent. Refuses a cycle: an issue may not become its own
 * ancestor, because every "sub-issue progress" read walks the tree and an
 * ancestor loop would never terminate. Cross-workspace parents are refused
 * for the same reason `moveIssueToProject` refuses a cross-workspace target.
 */
export async function setIssueParent(
  id: string,
  parentId: string | null,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const from = existing.parentId
    if ((parentId ?? undefined) === from) return true
    if (parentId !== null) {
      if (parentId === id) throw new Error("An issue cannot be its own parent")
      const parent = await db.issues.get(parentId)
      if (!parent) throw new Error(`Unknown issue: ${parentId}`)
      if (parent.projectId !== existing.projectId) {
        throw new Error("Parent must be in the same workspace")
      }
      let cursor: Issue | undefined = parent
      const seen = new Set<string>([id])
      while (cursor?.parentId) {
        if (seen.has(cursor.parentId)) {
          throw new Error("An issue cannot be its own ancestor")
        }
        seen.add(cursor.parentId)
        cursor = await db.issues.get(cursor.parentId)
      }
    }
    const now = Date.now()
    const next: Issue = { ...existing, updatedAt: now }
    if (parentId === null) delete next.parentId
    else next.parentId = parentId
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: id,
      payload: {
        kind: "parent_changed",
        ...(from ? { from } : {}),
        ...(parentId ? { to: parentId } : {}),
        by,
      },
    })
    return true
  })
}

export async function addIssueBlocker(
  id: string,
  blockerId: string,
  by: IssueActor
): Promise<boolean> {
  if (id === blockerId) throw new Error("An issue cannot block itself")
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const current = existing.blockedBy ?? []
    if (current.includes(blockerId)) return true
    const blocker = await db.issues.get(blockerId)
    if (!blocker) throw new Error(`Unknown issue: ${blockerId}`)
    if (blocker.projectId !== existing.projectId) {
      throw new Error("Blocker must be in the same workspace")
    }
    // Refuse a loop (A waits on B waits on … A): every issue on it would wait
    // on another forever, and the run gate refuses to dispatch any of them.
    const seen = new Set<string>()
    const frontier = [blockerId]
    while (frontier.length > 0) {
      const cursor = frontier.pop()!
      if (cursor === id) throw new Error("An issue cannot be blocked by an issue it blocks")
      if (seen.has(cursor)) continue
      seen.add(cursor)
      const row = cursor === blockerId ? blocker : await db.issues.get(cursor)
      for (const next of row?.blockedBy ?? []) if (!seen.has(next)) frontier.push(next)
    }
    await db.issues.put({ ...existing, blockedBy: [...current, blockerId], updatedAt: Date.now() })
    await appendIssueEvent({ issueId: id, payload: { kind: "blocker_added", blockerId, by } })
    return true
  })
}

export async function removeIssueBlocker(
  id: string,
  blockerId: string,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const current = existing.blockedBy ?? []
    if (!current.includes(blockerId)) return true
    await db.issues.put({
      ...existing,
      blockedBy: current.filter((candidate) => candidate !== blockerId),
      updatedAt: Date.now(),
    })
    await appendIssueEvent({ issueId: id, payload: { kind: "blocker_removed", blockerId, by } })
    return true
  })
}

/** Set or clear the due date (epoch ms; callers pass a date, not a time). */
export async function setIssueDueDate(
  id: string,
  dueDate: number | null,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const from = existing.dueDate
    if ((dueDate ?? undefined) === from) return true
    const next: Issue = { ...existing, updatedAt: Date.now() }
    if (dueDate === null) delete next.dueDate
    else next.dueDate = dueDate
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: id,
      payload: {
        kind: "due_date_changed",
        ...(from !== undefined ? { from } : {}),
        ...(dueDate !== null ? { to: dueDate } : {}),
        by,
      },
    })
    return true
  })
}

/** Set or clear the estimate. Negative values are refused, zero is legal. */
export async function setIssueEstimate(
  id: string,
  estimate: number | null,
  by: IssueActor
): Promise<boolean> {
  if (estimate !== null && (!Number.isFinite(estimate) || estimate < 0)) {
    throw new Error("Estimate must be a non-negative number")
  }
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const from = existing.estimate
    if ((estimate ?? undefined) === from) return true
    const next: Issue = { ...existing, updatedAt: Date.now() }
    if (estimate === null) delete next.estimate
    else next.estimate = estimate
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: id,
      payload: {
        kind: "estimate_changed",
        ...(from !== undefined ? { from } : {}),
        ...(estimate !== null ? { to: estimate } : {}),
        by,
      },
    })
    return true
  })
}

/**
 * Set or clear the sub-issue stage (`Issue.stage`). Only integers from 1 to
 * `ISSUE_STAGE_MAX` are legal; a top-level issue may carry one, it is ignored
 * until the issue gains a parent.
 */
export async function setIssueStage(
  id: string,
  stage: number | null,
  by: IssueActor
): Promise<boolean> {
  if (stage !== null && !isIssueStage(stage)) {
    throw new Error(`Stage must be an integer from 1 to ${ISSUE_STAGE_MAX}`)
  }
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const from = existing.stage
    if ((stage ?? undefined) === from) return true
    const next: Issue = { ...existing, updatedAt: Date.now() }
    if (stage === null) delete next.stage
    else next.stage = stage
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: id,
      payload: {
        kind: "stage_changed",
        ...(from !== undefined ? { from } : {}),
        ...(stage !== null ? { to: stage } : {}),
        by,
      },
    })
    return true
  })
}

/**
 * Put an issue into triage (`"pending"`) or accept it out (`null`). Accepting
 * is what lets derived runs (IM, wakeups) start on it again.
 */
export async function setIssueTriage(
  id: string,
  triage: IssueTriageState | null,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const from = existing.triage
    if ((triage ?? undefined) === from) return true
    const next: Issue = { ...existing, updatedAt: Date.now() }
    if (triage === null) delete next.triage
    else next.triage = triage
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: id,
      payload: {
        kind: "triage_changed",
        ...(from ? { from } : {}),
        ...(triage ? { to: triage } : {}),
        by,
      },
    })
    return true
  })
}

/**
 * Plan into a cycle, or take out of one. A cycle of another workspace, or a
 * milestone bound to another project, is refused.
 */
export async function setIssueCycle(
  id: string,
  cycleId: string | null,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, db.issueCycles, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const from = existing.cycleId
    if ((cycleId ?? undefined) === from) return true
    if (cycleId !== null) {
      const cycle = await db.issueCycles.get(cycleId)
      if (!cycle) throw new Error(`Unknown cycle: ${cycleId}`)
      assertCycleHolds(cycle, existing)
    }
    const next: Issue = { ...existing, updatedAt: Date.now() }
    if (cycleId === null) delete next.cycleId
    else next.cycleId = cycleId
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: id,
      payload: {
        kind: "cycle_changed",
        ...(from ? { from } : {}),
        ...(cycleId ? { to: cycleId } : {}),
        by,
      },
    })
    return true
  })
}

/**
 * Attach an external reference. Re-linking the same `provider:externalId`
 * replaces the entry (refreshing `syncedAt`) and appends no event, so a sync
 * pass that touches a hundred issues does not write a hundred "linked" rows.
 */
export async function linkIssueExternal(
  id: string,
  ref: IssueExternalRef,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const key = externalKeyOf(ref)
    const already = (existing.externalKeys ?? []).includes(key)
    await db.issues.put(
      withExternalRefs({ ...existing, updatedAt: Date.now() }, [
        ...(existing.externalRefs ?? []),
        ref,
      ])
    )
    if (!already) {
      await appendIssueEvent({ issueId: id, payload: { kind: "external_linked", ref, by } })
    }
    return true
  })
}

/**
 * Move one observed field on a linked pull request's ref (`github-pr`) and,
 * when it changed, append the trail entry for it, in one transaction. The
 * first observation counts as a change (no `from`). Returns whether anything
 * changed; an unknown ref or an unchanged value writes nothing.
 */
async function recordPullRequestObservation<V extends string>(
  id: string,
  externalId: string,
  metaKey: "prState" | "ciState",
  value: V | undefined,
  isValue: (raw: unknown) => raw is V,
  entry: (
    ref: Pick<IssueExternalRef, "provider" | "externalId" | "url" | "label">,
    to: V,
    from?: V
  ) => IssueEventPayload,
  /** The commit `value` was read from; a different one voids what was recorded. */
  head?: string
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const key = externalKeyOf({ provider: "github-pr", externalId })
    const ref = (existing.externalRefs ?? []).find((candidate) => externalKeyOf(candidate) === key)
    if (!ref) return false
    const meta = { ...(ref.meta ?? {}) }
    // A value recorded before its head was known cannot vouch for this one.
    const headMoved =
      head !== undefined &&
      meta.headSha !== head &&
      (meta.headSha !== undefined || value === undefined)
    if (headMoved) delete meta[metaKey]
    const observed = meta[metaKey]
    const from = isValue(observed) ? observed : undefined
    const to = value === from ? undefined : value
    if (to === undefined && (head === undefined || meta.headSha === head)) return false
    if (head !== undefined) meta.headSha = head
    if (value !== undefined) meta[metaKey] = value
    const next: IssueExternalRef = { ...ref, meta }
    await db.issues.put(
      withExternalRefs(
        { ...existing, updatedAt: Date.now() },
        (existing.externalRefs ?? []).map((candidate) =>
          externalKeyOf(candidate) === key ? next : candidate
        )
      )
    )
    if (to === undefined) return false
    await appendIssueEvent({
      issueId: id,
      payload: entry(
        {
          provider: ref.provider,
          externalId: ref.externalId,
          ...(ref.url ? { url: ref.url } : {}),
          ...(ref.label ? { label: ref.label } : {}),
        },
        to,
        from
      ),
    })
    return true
  })
}

/**
 * Record the state a linked pull request (`github-pr` ref) was observed in.
 * The state rides on the ref's `meta.prState`; a change appends one
 * `pr_state_changed` entry, which is what an `until-pr` wakeup waits for.
 */
export async function recordIssuePullRequestState(
  id: string,
  externalId: string,
  state: IssuePullRequestState,
  by: IssueActor
): Promise<boolean> {
  return recordPullRequestObservation(
    id,
    externalId,
    "prState",
    state,
    isIssuePullRequestState,
    (ref, to, from) => ({
      kind: "pr_state_changed",
      ref,
      ...(from ? { from } : {}),
      to,
      by,
    })
  )
}

/**
 * Record a linked pull request's rolled-up CI (`meta.ciState`) and the commit
 * it belongs to (`meta.headSha`); a change appends one `pr_checks_changed`
 * entry, which a `pr-checks` wakeup waits for. A new head with no `state` to
 * read leaves the CI unknown rather than keeping the old commit's answer.
 */
export async function recordIssuePullRequestChecks(
  id: string,
  externalId: string,
  state: IssuePullRequestCiState | undefined,
  by: IssueActor,
  head?: string
): Promise<boolean> {
  return recordPullRequestObservation(
    id,
    externalId,
    "ciState",
    state,
    isIssuePullRequestCiState,
    (ref, to, from) => ({
      kind: "pr_checks_changed",
      ref,
      ...(from ? { from } : {}),
      to,
      by,
    }),
    head
  )
}

export async function unlinkIssueExternal(
  id: string,
  ref: Pick<IssueExternalRef, "provider" | "externalId">,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return false
    const key = externalKeyOf(ref)
    const removed = (existing.externalRefs ?? []).find(
      (candidate) => externalKeyOf(candidate) === key
    )
    if (!removed) return true
    const next = withExternalRefs(
      { ...existing, updatedAt: Date.now() },
      (existing.externalRefs ?? []).filter((candidate) => externalKeyOf(candidate) !== key)
    )
    // `githubRef` is the denormalised GitHub entry; dropping the ref drops it.
    if (removed.provider === "github") delete next.githubRef
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: id,
      payload: { kind: "external_unlinked", ref: removed, by },
    })
    return true
  })
}

/** Update the sync bookkeeping on one ref without an event or an `updatedAt` bump. */
export async function touchIssueExternalRef(
  id: string,
  ref: Pick<IssueExternalRef, "provider" | "externalId">,
  patch: Pick<IssueExternalRef, "syncedAt" | "remoteUpdatedAt" | "meta">
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issues, async () => {
    const existing = await db.issues.get(id)
    if (!existing) return
    const key = externalKeyOf(ref)
    const refs = (existing.externalRefs ?? []).map((candidate) =>
      externalKeyOf(candidate) === key ? { ...candidate, ...patch } : candidate
    )
    await db.issues.put(withExternalRefs(existing, refs))
  })
}

/** Claim an unowned ref actually read by a binding, without stealing another binding's ref. */
export async function adoptIssueExternalRefBinding(
  id: string,
  ref: Pick<IssueExternalRef, "provider" | "externalId">,
  scope: { projectId: string; issueProjectId: string; binding: string }
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, async () => {
    const issue = await db.issues.get(id)
    if (
      !issue ||
      issue.projectId !== scope.projectId ||
      issue.issueProjectId !== scope.issueProjectId
    )
      return false
    const key = externalKeyOf(ref)
    const current = issue.externalRefs?.find((candidate) => externalKeyOf(candidate) === key)
    if (!current || (current.meta?.binding !== undefined && current.meta.binding !== scope.binding))
      return false
    if (current.meta?.binding === scope.binding) return true
    const next = { ...current, meta: { ...(current.meta ?? {}), binding: scope.binding } }
    await db.issues.put(
      withExternalRefs(
        issue,
        issue.externalRefs!.map((candidate) =>
          externalKeyOf(candidate) === key ? next : candidate
        )
      )
    )
    return true
  })
}

/** Idempotent ref lifecycle transition and its activity event in one transaction. */
export async function setIssueExternalRefDeparted(
  id: string,
  ref: Pick<IssueExternalRef, "provider" | "externalId"> & { binding: string },
  departedAt: number | undefined,
  by: IssueActor
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.issues, db.issueEvents, async () => {
    const issue = await db.issues.get(id)
    const current = issue?.externalRefs?.find(
      (candidate) =>
        externalKeyOf(candidate) === externalKeyOf(ref) && candidate.meta?.binding === ref.binding
    )
    if (!issue || !current || (current.departedAt === undefined) === (departedAt === undefined))
      return false
    const next = { ...current }
    if (departedAt === undefined) delete next.departedAt
    else next.departedAt = departedAt
    await db.issues.put(
      withExternalRefs(
        issue,
        issue.externalRefs!.map((candidate) => (candidate === current ? next : candidate))
      )
    )
    await appendIssueEvent({
      issueId: id,
      payload: {
        kind: departedAt === undefined ? "external_returned" : "external_departed",
        provider: current.provider,
        label: current.label ?? current.externalId,
        by,
      },
    })
    return true
  })
}

/** The local issue linked to `provider:externalId`, if any. */
export async function getIssueByExternalKey(
  provider: string,
  externalId: string
): Promise<Issue | undefined> {
  return getDb()
    .issues.where("externalKeys")
    .equals(externalKeyOf({ provider, externalId }))
    .first()
}

/** Every issue carrying the ref `key` (`externalKeyOf`). A pull request can link several. */
export async function listIssuesByExternalKey(key: string): Promise<Issue[]> {
  return getDb().issues.where("externalKeys").equals(key).toArray()
}

/**
 * Runtime-owned status write, used ONLY by the run bridge
 * (`lib/issues/run/registry.ts` and the boot repair beside it).
 *
 * `moveIssue` applies the human guard, which (correctly) refuses to move an
 * issue into or out of `in_progress` while a run is active — that is the
 * runtime's column. This is the runtime's own door: it may enter
 * `in_progress` when the engine accepts a run, or leave to `in_review` when
 * the run finishes — and NOTHING else. `done` is never reachable from here;
 * promoting a reviewed issue is the human's call (`lib/issues/state-machine.ts`).
 * Giving the column back after a run that delivered nothing goes through
 * `handBackRuntimeIssueStatus`, which returns the issue to the column the run
 * took it from. `todo` / `backlog` here carry the same only-from-`in_progress`
 * guard.
 */
export async function applyRuntimeIssueStatus(
  id: string,
  to: Extract<IssueStatus, "in_progress" | "in_review" | "todo" | "backlog">,
  by: IssueActor
): Promise<void> {
  await writeRuntimeIssueStatus(id, to, by, to === "todo" || to === "backlog")
}

/**
 * Give the column back after a run that delivered nothing to review (a
 * cancel, a dispatch the engine refused, a wakeup check-in): the issue
 * returns to `statusBefore` — the column it was in when the run took it —
 * but only while it is still in `in_progress`. An issue a person moved
 * elsewhere meanwhile stays where they put it.
 *
 * `statusBefore` is whatever the run recorded. `in_progress` (a person had
 * put it there before pressing Run) means the issue simply stays; a finished
 * status cannot have been recorded (runs never start on finished issues),
 * so it reads as `todo`. Absent means a row from before the field existed,
 * and the old hand-back target `todo` applies.
 */
export async function handBackRuntimeIssueStatus(
  id: string,
  statusBefore: IssueStatus | undefined,
  by: IssueActor
): Promise<void> {
  const to = handBackTarget(statusBefore)
  if (!to) return
  await writeRuntimeIssueStatus(id, to, by, true)
}

/** Where a hand-back lands for a recorded `statusBefore`, or `null` to stay. */
export function handBackTarget(
  statusBefore: IssueStatus | undefined
): Extract<IssueStatus, "backlog" | "todo" | "in_review"> | null {
  switch (statusBefore) {
    case "backlog":
    case "todo":
    case "in_review":
      return statusBefore
    case "in_progress":
      return null
    case "done":
    case "canceled":
    case undefined:
      return "todo"
  }
}

async function writeRuntimeIssueStatus(
  id: string,
  to: Extract<IssueStatus, "in_progress" | "in_review" | "todo" | "backlog">,
  by: IssueActor,
  handBack: boolean
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issues, db.issueEvents, async () => {
    const existing = await db.issues.get(id)
    if (!existing || existing.status === to) return
    // A finished/cancelled issue is not dragged back into the pipeline by a
    // late engine callback.
    if (existing.statusCategory === "completed" || existing.statusCategory === "canceled") return
    // A hand-back only relinquishes the runtime's own column; it never
    // demotes an issue a human has already moved elsewhere.
    if (handBack && existing.status !== "in_progress") return
    const now = Date.now()
    const timestamps = statusTimestampPatch(to, now, existing)
    const next: Issue = {
      ...existing,
      status: to,
      statusCategory: statusCategoryOf(to),
      updatedAt: now,
    }
    for (const key of ["startedAt", "completedAt", "canceledAt"] as const) {
      const value = timestamps[key]
      if (value === undefined) delete next[key]
      else next[key] = value
    }
    // An accepted result outlives this: a run that delivers nothing gives the
    // issue back, and one that does deliver replaces it (`holdsAcceptance`).
    await db.issues.put(next)
    await appendIssueEvent({
      issueId: existing.id,
      payload: { kind: "status_changed", from: existing.status, to, by },
    })
  })
}
