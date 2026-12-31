/**
 * The one door for a person's verdict on a result (ADR-0288 §3–§6). An
 * assistant can only send back the board tasks it supervises, never accept or
 * end one (§13).
 *
 * A result is judged once. Work an issue started has two rows that carry the
 * verdict, the board task's attempt and the issue run, and both are written
 * here in one transaction with the issue's column. A Squad and the GitHub loop
 * have only the issue run. A task nobody started from an issue has only the
 * attempt.
 */

import type {
  Issue,
  IssueActor,
  IssueRun,
  ResultVerdictOutcome,
  WorkContinuationKind,
} from "@cognia/plugin-contract/types/issues/index"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import {
  getAttemptInReview,
  judgeAgentTaskAttempt,
  listAgentTaskAttempts,
  prepareNextAgentTaskAttempt,
  resultReasonOf,
  resultVerdictOf,
  type ResultVerdictDenial,
} from "@/lib/db/agent-tasks"
import { loggers } from "@cognia/logging"
import { workBrief } from "@/lib/agent-tasks/continuation"
import { appendIssueEvent } from "@/lib/db/issue-events"
import {
  getIssueRun,
  hasActiveIssueRun,
  isUnboundIssueRun,
  type ClaimIssueRunInput,
} from "@/lib/db/issue-runs"
import { handBackTarget, moveIssue } from "@/lib/db/issues"
import { getDb } from "@/lib/db/schema"
import { isAcceptancePending } from "./state-machine"
import {
  acceptedResultWait,
  awaitsVerdict,
  deliveredIssueRun,
  holdsAcceptance,
  latestIssueRun,
  type AcceptedResultWait,
} from "./result-verdict"
import type { IssueRunRefusalReason } from "./run/types"

export interface ResultVerdictInput {
  /** `rework` starts more work: see {@link continueIssueWork}. */
  outcome: Exclude<ResultVerdictOutcome, "rework">
  /** Must be a person. */
  by: IssueActor
  /** Why the result is not accepted. Required to end the work. */
  reason?: string
  now?: number
}

export type JudgeResultDenial = ResultVerdictDenial | "delivery-owned"

export type JudgeResultOutcome =
  | {
      ok: true
      /** Present when the result belongs to an issue: what still keeps it open, if anything. */
      issue?: { id: string; wait: AcceptedResultWait | null }
    }
  | { ok: false; reason: JudgeResultDenial }

/** Judge the result a board task's attempt handed back. */
export async function judgeTaskResult(
  input: ResultVerdictInput & { taskId: string; attemptId: string }
): Promise<JudgeResultOutcome> {
  const run = await runAwaitingTask(input.taskId)
  if (run) return judgeRun(run.id, input, input.attemptId)
  const judged = await judgeAgentTaskAttempt(input)
  if (!judged.ok) return judged
  await (await import("@/lib/agent-tasks/runtime")).announceTaskVerdict(input.taskId)
  return { ok: true }
}

/** Judge the result an issue run handed back, whatever engine ran it. */
export function judgeIssueRunResult(
  input: ResultVerdictInput & { runId: string }
): Promise<JudgeResultOutcome> {
  return judgeRun(input.runId, input)
}

/**
 * Give an issue run the verdict its task already has. A person can judge the
 * card before the run bridge read that the work ended, and the run it settles
 * after that would ask for the same decision again.
 */
export async function adoptTaskVerdict(runId: string): Promise<void> {
  const run = await getDb().issueRuns.get(runId)
  if (!run || run.kind !== "agent-task" || !awaitsVerdict(run)) return
  const verdict = (await listAgentTaskAttempts(run.targetId)).at(-1)?.verdict
  // One that was sent back goes on in a run of its own.
  if (!verdict || verdict.outcome === "rework") return
  await judgeRun(runId, {
    outcome: verdict.outcome,
    by: verdict.by,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    now: verdict.at,
  })
}

/**
 * The issue run whose result this task holds. A run that is still being polled
 * is settled first: the task reached review a moment before the bridge read it.
 */
async function runAwaitingTask(taskId: string): Promise<IssueRun | undefined> {
  const read = async () =>
    latestIssueRun(await getDb().issueRuns.where("targetId").equals(taskId).toArray())
  let run = await read()
  if (run && isActiveIssueRunStatus(run.status)) {
    const { reconcileIssueRuns } = await import("./run/registry")
    await reconcileIssueRuns()
    run = await read()
  }
  return run && awaitsVerdict(run) ? run : undefined
}

async function judgeRun(
  runId: string,
  input: ResultVerdictInput,
  attemptId?: string
): Promise<JudgeResultOutcome> {
  const judged = await recordRunVerdict(runId, input, attemptId)
  if (judged.ok) await announceRunVerdict(runId)
  return judged
}

/** Tell the schedules that wait for this work that a person decided about it (ADR-0288 §9). */
async function announceRunVerdict(runId: string): Promise<void> {
  const run = await getIssueRun(runId)
  if (run?.kind === "agent-task") {
    await (await import("@/lib/agent-tasks/runtime")).announceTaskVerdict(run.targetId)
  } else if (run) {
    await (await import("./run/registry")).announceSquadRunOf(run)
  }
}

async function recordRunVerdict(
  runId: string,
  input: ResultVerdictInput,
  attemptId?: string
): Promise<JudgeResultOutcome> {
  const now = input.now ?? Date.now()
  const decided = resultVerdictOf(input, now)
  if (!decided.ok) return decided
  const db = getDb()
  return db.transaction(
    "rw",
    [db.issueRuns, db.issues, db.issueEvents, db.agentTasks, db.agentTaskAttempts],
    async (): Promise<JudgeResultOutcome> => {
      const run = await db.issueRuns.get(runId)
      const issue = run && (await db.issues.get(run.issueId))
      if (!run || !issue) return { ok: false, reason: "not-found" }
      if (run.parentRunId) return { ok: false, reason: "delivery-owned" }
      if (run.verdict?.outcome === input.outcome) {
        return { ok: true, issue: { id: issue.id, wait: await waitOf(issue) } }
      }
      const runs = await db.issueRuns.where("issueId").equals(issue.id).toArray()
      const newest = deliveredIssueRun(runs)?.id === run.id
      const busy = runs.some((row) => isActiveIssueRunStatus(row.status))
      // The issue asks about its newest result, and not beside work that is
      // about to replace it. A card keeps asking about its own.
      if (!awaitsVerdict(run) || (!attemptId && (!newest || busy))) {
        return { ok: false, reason: "expired" }
      }
      if (run.kind === "agent-task") {
        const waiting = attemptId ?? (await getAttemptInReview(run.targetId))?.id
        // A task whose policy asks nobody has completed; only the run is left to judge.
        if (waiting) {
          const judged = await judgeAgentTaskAttempt({
            ...input,
            taskId: run.targetId,
            attemptId: waiting,
            now,
          })
          if (!judged.ok) return judged
        }
      }
      await db.issueRuns.put({ ...run, verdict: decided.verdict, updatedAt: now })
      await appendIssueEvent({
        issueId: issue.id,
        payload: {
          kind: "result_judged",
          runId: run.id,
          outcome: input.outcome,
          ...(decided.verdict.reason ? { reason: decided.verdict.reason } : {}),
          by: input.by,
        },
      })
      // An older card is settled by itself: the issue follows its newest result.
      if (!newest) return { ok: true }
      if (busy) {
        if (input.outcome === "accepted") await holdAcceptance(issue, run, input.by, now)
        return { ok: true }
      }
      const wait =
        input.outcome === "accepted"
          ? await completeOrWait(issue, run, input.by, now)
          : await returnIssue(issue, run, input.by)
      return { ok: true, issue: { id: issue.id, wait } }
    }
  )
}

/** An earlier run of an issue that another one goes on from (ADR-0288 §4). */
export interface IssueContinuation {
  runId: string
  kind: WorkContinuationKind
  /** A person, or the agent that supervises a board task (ADR-0288 §13). */
  by: IssueActor
  /** A person confirmed what the agent asked for. */
  confirmed?: true
  /** Required to rework a result and to open accepted work again. */
  reason?: string
  /** A board task's attempt the person had in front of them. Default: its latest. */
  attemptId?: string
}

export type IssueWorkDenial =
  | JudgeResultDenial
  /** The issue has another assignee than the agent whose work was to go on. */
  | "assignee-changed"

/** What the person had in front of them cannot go on this way. Nothing was written. */
export class IssueWorkDeniedError extends Error {
  constructor(readonly reason: IssueWorkDenial) {
    super(`The earlier run cannot go on: ${reason}`)
    this.name = "IssueWorkDeniedError"
  }
}

export type ContinueIssueWorkOutcome =
  | { ok: true; start: "running" | "queued" }
  /** `not-started`: the decision is kept, its engine did not take the start. */
  | { ok: false; reason: IssueWorkDenial | "not-started" }
  /** The issue cannot run now, for the reason in `refusal`. */
  | { ok: false; reason: "issue-refused"; refusal: IssueRunRefusalReason; detail?: string }

/**
 * Go on from an earlier run of an issue: send its result back, open its
 * accepted work again, or take up what stopped. Always another run of the
 * issue, by the same engine. A board task goes on in its own conversation; a
 * Squad and the GitHub loop start over and are told what has to change.
 *
 * A run whose engine never took it did nothing: going on from that one is
 * trying again what it was to do.
 */
export async function continueIssueWork(
  input: IssueContinuation
): Promise<ContinueIssueWorkOutcome> {
  const asked = await getIssueRun(input.runId)
  const refused = asked && isUnboundIssueRun(asked) ? asked.continues : undefined
  const run = refused ? await getIssueRun(refused.runId) : asked
  if (!run) return { ok: false, reason: "not-found" }
  const kind = refused?.kind ?? input.kind
  const given = resultReasonOf(input.reason)
  const decided = refused?.reason ?? run.verdict?.reason ?? run.continues?.reason
  const reason = given ?? (kind === "continue" ? undefined : decided)
  // An engine that starts over was not there for what was said before.
  const changes = [...new Set([decided, given])].filter(Boolean).join("\n\n")
  const { startIssueRun, IssueRunRefusedError } = await import("./run/registry")
  try {
    const started = await startIssueRun({
      issueId: run.issueId,
      adapterId: run.adapterId,
      by: input.by,
      origin: input.by.kind === "human" || input.confirmed ? "interactive" : "agent",
      brief: workBrief({
        kind,
        by: input.by,
        ...(changes ? { reason: changes } : {}),
        ...(run.summary ? { result: run.summary } : {}),
      }),
      // Where the GitHub loop's pull request goes stays as the person chose it.
      ...(run.kind === "github-loop" && run.targetRef
        ? { options: { base: run.targetRef.base, stackOn: run.targetRef.stackedOn } }
        : {}),
      continues: { ...input, runId: run.id, kind, ...(reason ? { reason } : {}) },
    })
    return { ok: true, start: started.status === "running" ? "running" : "queued" }
  } catch (error) {
    if (error instanceof IssueWorkDeniedError) return { ok: false, reason: error.reason }
    if (error instanceof IssueRunRefusedError) {
      return {
        ok: false,
        reason: "issue-refused",
        refusal: error.reason,
        ...(error.detail ? { detail: error.detail } : {}),
      }
    }
    loggers.app.warn("issues: the next run of an issue did not start", {
      issueId: run.issueId,
      runId: run.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return { ok: false, reason: "not-started" }
  } finally {
    // The result was sent back with the claim, whatever became of the start.
    if (kind === "rework") await announceRunVerdict(run.id)
  }
}

/**
 * Write what a person decided about the earlier run, with the claim of the run
 * that goes on from it: its verdict, the board task made ready for another
 * attempt, and a completed issue opened again. Runs inside the claim's
 * transaction, so none of it stands without the claim. Answers what the claim
 * carries on. Throws {@link IssueWorkDeniedError} when that run has nothing to
 * go on from any more.
 */
export async function admitIssueContinuation(
  issueId: string,
  continues: IssueContinuation,
  now = Date.now()
): Promise<Pick<ClaimIssueRunInput, "continues" | "statusBefore">> {
  const db = getDb()
  const { kind, by, confirmed } = continues
  const reason = resultReasonOf(continues.reason)
  const deny = (denial: JudgeResultDenial): never => {
    throw new IssueWorkDeniedError(denial)
  }
  const runs = await db.issueRuns.where("issueId").equals(issueId).toArray()
  const run = runs.find((row) => row.id === continues.runId)
  if (!run) return deny("not-found")
  // An assistant supervises board tasks. A Squad or a GitHub loop is a person's to send back.
  if (by.kind !== "human" && run.kind !== "agent-task") return deny("person-required")
  if (run.parentRunId) return deny("delivery-owned")
  // A newer result, or work that is about to bring one, comes first.
  const newer = runs.some(
    (row) =>
      row.startedAt > run.startedAt &&
      (isActiveIssueRunStatus(row.status) || (row.status === "succeeded" && !row.checkedIn))
  )
  if (newer || !goesOnFrom(run, kind)) return deny("expired")
  if (kind !== "continue" && !reason) return deny("reason-required")

  if (run.kind === "agent-task") {
    const attemptId =
      continues.attemptId ?? (await listAgentTaskAttempts(run.targetId)).at(-1)?.id ?? ""
    const prepared = await prepareNextAgentTaskAttempt({
      taskId: run.targetId,
      attemptId,
      kind,
      by,
      ...(confirmed ? { confirmed } : {}),
      now,
      ...(reason ? { reason } : {}),
    })
    if (!prepared.ok) return deny(prepared.reason)
  }
  if (kind === "rework" && awaitsVerdict(run)) {
    const decided = resultVerdictOf(
      { outcome: "rework", by, ...(confirmed ? { confirmed } : {}), reason },
      now
    )
    if (!decided.ok) return deny(decided.reason)
    await db.issueRuns.put({ ...run, verdict: decided.verdict, updatedAt: now })
    await appendIssueEvent({
      issueId,
      payload: {
        kind: "result_judged",
        runId: run.id,
        outcome: "rework",
        ...(reason ? { reason } : {}),
        by,
      },
    })
  }
  const statusBefore = run.statusBefore ?? run.wakeup?.statusBefore
  const issue = await db.issues.get(issueId)
  if (kind !== "continue" && issue?.statusCategory === "completed") {
    // Open again whether or not the engine takes the start.
    await moveIssue({ id: issueId, to: handBackTarget(statusBefore) ?? "in_progress", by })
  } else if (kind === "reopen" && issue?.acceptedResult) {
    // The issue no longer completes by itself once its pull request is merged.
    const { acceptedResult: _acceptedResult, ...open } = issue
    await db.issues.put({ ...open, updatedAt: now })
  }
  return {
    continues: {
      runId: run.id,
      kind,
      by,
      ...(confirmed ? { confirmed } : {}),
      at: now,
      ...(reason ? { reason } : {}),
    },
    ...(statusBefore ? { statusBefore } : {}),
  }
}

/** Whether a settled run can be gone on from this way. */
function goesOnFrom(run: IssueRun, kind: WorkContinuationKind): boolean {
  if (isActiveIssueRunStatus(run.status)) return false
  if (run.status === "succeeded") {
    if (run.checkedIn) return false
    if (awaitsVerdict(run)) return kind !== "continue"
    // `rework` again: decided before, and the run that followed never started.
    return run.verdict?.outcome === "accepted"
      ? kind === "reopen"
      : kind === "continue" || run.verdict?.outcome === kind
  }
  // An attempt that sent nothing keeps what it was to go on from, by its own name.
  return kind === "continue" || run.kind === "agent-task"
}

/** What still keeps an accepted issue open. `null` when nothing does, or nothing was accepted. */
export async function acceptedIssueWait(issueId: string): Promise<AcceptedResultWait | null> {
  const issue = await getDb().issues.get(issueId)
  return issue?.acceptedResult && issue.status === "in_review" ? waitOf(issue) : null
}

async function waitOf(issue: Issue): Promise<AcceptedResultWait | null> {
  const open = await getDb()
    .issues.where("parentId")
    .equals(issue.id)
    .filter((child) => !isFinished(child))
    .count()
  return acceptedResultWait(issue, open > 0)
}

function isFinished(issue: Pick<Issue, "statusCategory">): boolean {
  return issue.statusCategory === "completed" || issue.statusCategory === "canceled"
}

/** Complete an issue whose result was accepted, or keep it in review with what is left. */
async function completeOrWait(
  issue: Issue,
  run: IssueRun,
  by: IssueActor,
  now: number
): Promise<AcceptedResultWait | null> {
  // Another root's acceptance is not this verdict's to give (ADR-0264 §2).
  if (isFinished(issue) || isAcceptancePending(issue.completionHold)) return null
  const wait = await waitOf(issue)
  if (!wait) {
    await moveIssue({ id: issue.id, to: "done", by })
    return null
  }
  if (issue.status !== "in_review") await moveIssue({ id: issue.id, to: "in_review", by })
  await holdAcceptance(issue, run, by, now)
  return wait
}

/** Remember the accepted result until nothing keeps the issue open. */
async function holdAcceptance(
  issue: Issue,
  run: IssueRun,
  by: IssueActor,
  now: number
): Promise<void> {
  const current = await getDb().issues.get(issue.id)
  if (!current || isFinished(current)) return
  await getDb().issues.put({
    ...current,
    acceptedResult: { runId: run.id, by, at: now },
    updatedAt: now,
  })
}

/** The work ended without a result: the issue goes back to where the run took it from. */
async function returnIssue(issue: Issue, run: IssueRun, by: IssueActor): Promise<null> {
  if (issue.status !== "in_review") return null
  const to = handBackTarget(run.statusBefore ?? run.wakeup?.statusBefore) ?? "in_progress"
  await moveIssue({ id: issue.id, to, by })
  return null
}

/** Open issues with an accepted result, which complete once nothing is left. */
export async function listAcceptedIssues(): Promise<Issue[]> {
  const db = getDb()
  const issues = await db.issues
    .where("status")
    .equals("in_review")
    .filter((issue) => issue.acceptedResult !== undefined)
    .toArray()
  const runs = await db.issueRuns
    .where("issueId")
    .anyOf(issues.map((issue) => issue.id))
    .toArray()
  return issues.filter((issue) =>
    holdsAcceptance(
      issue,
      runs.filter((run) => run.issueId === issue.id)
    )
  )
}

/**
 * Complete every accepted issue nothing holds open any more: its pull request
 * was merged, or its last sub-issue finished. In the name of the person who
 * accepted it. Returns the completed ids.
 */
export async function completeAcceptedIssues(): Promise<string[]> {
  const db = getDb()
  const completed: string[] = []
  for (const { id } of await listAcceptedIssues()) {
    const done = await db.transaction("rw", db.issues, db.issueEvents, db.issueRuns, async () => {
      const issue = await db.issues.get(id)
      if (!issue?.acceptedResult || issue.status !== "in_review") return false
      if (isAcceptancePending(issue.completionHold) || (await waitOf(issue))) return false
      // A run somebody started since then keeps the issue open.
      if (await hasActiveIssueRun(id)) return false
      return (await moveIssue({ id, to: "done", by: issue.acceptedResult.by })) === null
    })
    if (done) completed.push(id)
  }
  return completed
}
