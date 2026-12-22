/**
 * The acceptance scope of an issue (ADR-0264 §4).
 *
 * An acceptance binds to a revision of the code. A person who then comments,
 * rewrites the requirement or reviews the pull request changes what the work
 * has to satisfy without changing that code, so the code revision alone would
 * let the old approval still merge, close the root or complete the issue.
 * `Issue.acceptanceScope.revision` is the second revision an acceptance binds
 * to, and this module is its only writer.
 *
 * One opinion does everything in the transaction that stores it:
 *  - an approved acceptance on a root still open stops counting, and the same
 *    question is asked again as a new row that `renews` it (the approved row
 *    stays as history);
 *  - a question still waiting moves to the new revision, and its answer in
 *    flight is dropped, so nobody approves what they have not seen;
 *  - an accepted deliverable and a satisfied completion hold are open again.
 *
 * With nothing asked or accepted there is nothing to void, and the scope does
 * not move. Work already completed is never reopened.
 */

import { appendIssueEvent } from "./issue-events"
import { appendRunEventInsideTransaction, semanticRunEvent } from "./execution-runs"
import { getDb } from "./schema"
import {
  isTerminalRunStatus,
  type DeliveryDecisionScope,
  type ExecutionRun,
  type ExecutionRunInterrupt,
} from "@cognia/plugin-contract/types/execution/run"
import type {
  Issue,
  IssueAcceptanceOpinionSource,
  IssueActor,
} from "@cognia/plugin-contract/types/issues/index"

type Db = ReturnType<typeof getDb>

export interface AcceptanceOpinion {
  source: IssueAcceptanceOpinionSource
  by: IssueActor
  url?: string
  now?: number
}

/**
 * Whether this write is a person's say on the work. A tracker's own sync
 * brings what a person changed there; an agent, a plugin or an automation
 * never voids a person's decision.
 */
export function isAcceptanceOpinion(source: IssueAcceptanceOpinionSource, by: IssueActor): boolean {
  if (by.kind === "human") return true
  return source === "requirement" && by.kind === "agent" && Boolean(by.id?.startsWith("sync:"))
}

/** Every table {@link applyAcceptanceOpinion} touches, for the caller's transaction. */
export function acceptanceScopeTables(db: Db) {
  return [
    db.issues,
    db.issueEvents,
    db.issueRuns,
    db.executionRunInterrupts,
    db.executionRuns,
    db.executionRunEvents,
    db.notificationProjectionWork,
  ]
}

const subjectKeyOf = (row: ExecutionRunInterrupt) =>
  JSON.stringify([row.deliveryDecision?.subject.kind, row.deliveryDecision?.subject.id])

/** Acceptance questions that still mean something, newest first. */
export function acceptanceQuestions(
  rows: readonly ExecutionRunInterrupt[]
): ExecutionRunInterrupt[] {
  return rows
    .filter(
      (row) =>
        row.type === "delivery_decision" &&
        row.deliveryDecision?.kind === "acceptance" &&
        row.status !== "expired"
    )
    .sort((left, right) => right.createdAt - left.createdAt)
}

/** The newest acceptance question of each subject on a root. */
async function currentQuestions(db: Db, runId: string): Promise<ExecutionRunInterrupt[]> {
  const rows = await db.executionRunInterrupts.where("runId").equals(runId).toArray()
  const newest = new Map<string, ExecutionRunInterrupt>()
  for (const row of acceptanceQuestions(rows)) {
    const key = subjectKeyOf(row)
    if (!newest.has(key)) newest.set(key, row)
  }
  return [...newest.values()]
}

const isApproved = (row: ExecutionRunInterrupt) =>
  row.status === "approved" && row.deliveryDecision?.outcome?.outcome === "approve"

const isOpenRoot = (run: ExecutionRun | undefined): run is ExecutionRun =>
  run !== undefined && !isTerminalRunStatus(run.status) && !run.completionObligation?.closed

/**
 * Announce a question (again). The event moves the root's revision, so a card
 * already sent is refused as stale and replaced instead of answering for an
 * opinion it never showed.
 */
async function announceQuestion(db: Db, row: ExecutionRunInterrupt, key: string, now: number) {
  await appendRunEventInsideTransaction(
    db,
    row.runId,
    semanticRunEvent(
      "interrupt.requested",
      { interruptId: row.id, title: row.title, type: row.type, expiresAt: row.expiresAt },
      { ts: now, sourceEventId: `interrupt:${row.id}:requested${key}` }
    )
  )
}

/** Ask the question of a voided approval again, at the same revision of its subject. */
async function renewQuestion(
  db: Db,
  row: ExecutionRunInterrupt,
  scope: Omit<DeliveryDecisionScope, "renews" | "opinions">,
  now: number
): Promise<void> {
  const { outcome: _outcome, ...asked } = row.deliveryDecision!
  const base = row.id.replace(/:scope-\d+$/, "")
  let suffix = scope.revision
  while (await db.executionRunInterrupts.get(`${base}:scope-${suffix}`)) suffix += 1
  const renewal: ExecutionRunInterrupt = {
    id: `${base}:scope-${suffix}`,
    runId: row.runId,
    ...(row.projectId ? { projectId: row.projectId } : {}),
    type: "delivery_decision",
    status: "pending",
    title: row.title,
    // As long as the requester gave the first time.
    expiresAt: now + Math.max(0, row.expiresAt - row.createdAt),
    // Strictly after the approval it replaces: the newest question decides.
    createdAt: Math.max(now, row.createdAt + 1),
    deliveryDecision: { ...asked, scope: { ...scope, opinions: 1, renews: row.id } },
  }
  await db.executionRunInterrupts.add(renewal)
  await announceQuestion(db, renewal, "", now)
}

/** The roots that deliver this issue and can still act on an acceptance. */
async function openRootsOf(db: Db, issue: Issue): Promise<ExecutionRun[]> {
  const ids = new Set<string>()
  if (issue.completionHold) ids.add(issue.completionHold.rootRunId)
  for (const run of await db.issueRuns.where("issueId").equals(issue.id).toArray()) {
    if (run.parentRunId) ids.add(run.parentRunId)
  }
  const roots = await db.executionRuns.bulkGet([...ids])
  return roots.filter(isOpenRoot)
}

/**
 * Apply one opinion. Runs inside the caller's transaction over
 * {@link acceptanceScopeTables}; answers the issue row to store, or `null`
 * when the opinion changes no acceptance.
 */
export async function applyAcceptanceOpinion(
  issue: Issue,
  opinion: AcceptanceOpinion
): Promise<Issue | null> {
  if (!isAcceptanceOpinion(opinion.source, opinion.by)) return null
  if (issue.status === "done" || issue.status === "canceled") return null
  const db = getDb()
  const now = opinion.now ?? Date.now()

  const pending: ExecutionRunInterrupt[] = []
  const approved: ExecutionRunInterrupt[] = []
  for (const root of await openRootsOf(db, issue)) {
    for (const row of await currentQuestions(db, root.id)) {
      if (row.status === "pending") pending.push(row)
      else if (isApproved(row)) approved.push(row)
    }
  }
  const runs = await db.issueRuns.where("issueId").equals(issue.id).toArray()
  const accepted = runs.filter((run) =>
    run.artifacts.some(({ delivery }) => delivery?.acceptedAt !== undefined)
  )
  if (pending.length + approved.length + accepted.length === 0 && !issue.completionHold?.accepted) {
    return null
  }

  const revision = (issue.acceptanceScope?.revision ?? 0) + 1
  for (const row of pending) {
    const scope = row.deliveryDecision!.scope
    await db.executionRunInterrupts.update(row.id, {
      // An answer being recorded right now was given without this opinion.
      decidingClaim: undefined,
      deliveryDecision: {
        ...row.deliveryDecision!,
        scope: { ...scope, issueId: issue.id, revision, opinions: (scope?.opinions ?? 0) + 1 },
      },
    })
    await announceQuestion(db, row, `:${issue.id}:${revision}`, now)
  }
  for (const row of approved) await renewQuestion(db, row, { issueId: issue.id, revision }, now)
  for (const run of accepted) {
    await db.issueRuns.put({
      ...run,
      artifacts: run.artifacts.map((artifact) => {
        if (artifact.delivery?.acceptedAt === undefined) return artifact
        const { acceptedAt: _acceptedAt, ...delivery } = artifact.delivery
        return { ...artifact, delivery: { ...delivery, acceptanceVoidedAt: now } }
      }),
      updatedAt: now,
    })
  }

  const next: Issue = {
    ...issue,
    acceptanceScope: { revision, changedAt: now, source: opinion.source },
    updatedAt: now,
  }
  const voided =
    approved.length > 0 || accepted.length > 0 || Boolean(issue.completionHold?.accepted)
  if (next.completionHold?.accepted) {
    const { accepted: _accepted, ...hold } = next.completionHold
    next.completionHold = hold
  }
  if (voided) {
    await appendIssueEvent({
      issueId: issue.id,
      payload: {
        kind: "acceptance_scope_changed",
        revision,
        source: opinion.source,
        ...(opinion.url ? { url: opinion.url } : {}),
        by: opinion.by,
      },
    })
  }
  return next
}

/** The issue a delivery root works on, when it works on one. */
export async function findIssueOfRoot(runId: string): Promise<Issue | undefined> {
  const db = getDb()
  const root = await db.executionRuns.get(runId)
  const issues = root?.projectId
    ? db.issues.where("projectId").equals(root.projectId)
    : db.issues.toCollection()
  const held = await issues.filter((issue) => issue.completionHold?.rootRunId === runId).first()
  if (held) return held
  const runs = root?.projectId
    ? db.issueRuns.where("projectId").equals(root.projectId)
    : db.issueRuns.toCollection()
  const run = await runs.filter((entry) => entry.parentRunId === runId).first()
  return run ? db.issues.get(run.issueId) : undefined
}

/**
 * Bind a question just asked to the scope of the issue its root works on, in
 * one transaction, so an opinion is either already in the revision it records
 * or moves the question like any other one waiting.
 */
export async function bindAcceptanceScope(interruptId: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.issues, db.issueRuns, db.executionRuns, db.executionRunInterrupts],
    async () => {
      const row = await db.executionRunInterrupts.get(interruptId)
      if (!row?.deliveryDecision || row.status !== "pending" || row.deliveryDecision.scope) return
      const issue = await findIssueOfRoot(row.runId)
      await db.executionRunInterrupts.update(interruptId, {
        deliveryDecision: {
          ...row.deliveryDecision,
          scope: {
            ...(issue ? { issueId: issue.id } : {}),
            revision: issue?.acceptanceScope?.revision ?? 0,
          },
        },
      })
    }
  )
}

/**
 * The scope revision an answer to `row` has to cover now, or `undefined` when
 * no issue scopes it. A question asked before scopes existed counts as asked
 * at revision 0 of whatever issue its root works on.
 */
export async function currentScopeRevision(
  row: ExecutionRunInterrupt
): Promise<number | undefined> {
  const scope = row.deliveryDecision?.scope
  if (scope && !scope.issueId) return undefined
  const issue = scope?.issueId
    ? await getDb().issues.get(scope.issueId)
    : await findIssueOfRoot(row.runId)
  return issue ? (issue.acceptanceScope?.revision ?? 0) : undefined
}

/**
 * Void one approved acceptance because of an opinion found outside the issue
 * (a pull request comment read right before the merge) and ask again. False
 * when that approval had already stopped being the current answer.
 */
export async function voidAcceptance(
  interruptId: string,
  opinion: AcceptanceOpinion
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", acceptanceScopeTables(db), async () => {
    const row = await db.executionRunInterrupts.get(interruptId)
    if (!row || !isApproved(row)) return false
    const isCurrent = async () =>
      (await currentQuestions(db, row.runId)).some((entry) => entry.id === row.id)
    if (!(await isCurrent())) return false
    const scope = row.deliveryDecision?.scope
    const issue = scope?.issueId
      ? await db.issues.get(scope.issueId)
      : await findIssueOfRoot(row.runId)
    if (issue) {
      const next = await applyAcceptanceOpinion(issue, opinion)
      if (next) await db.issues.put(next)
    }
    // No issue scopes this root, or a person already completed it.
    if (await isCurrent()) {
      const { issueId } = scope ?? {}
      await renewQuestion(
        db,
        row,
        {
          ...(issueId ? { issueId } : {}),
          revision: issueId ? (scope?.revision ?? 0) : (scope?.revision ?? 0) + 1,
        },
        opinion.now ?? Date.now()
      )
    }
    return true
  })
}
