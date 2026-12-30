/**
 * The one door for a person's verdict on a result (ADR-0288 §3–§6).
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
} from "@cognia/plugin-contract/types/issues/index"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import {
  getAttemptInReview,
  judgeAgentTaskAttempt,
  listAgentTaskAttempts,
  resultVerdictOf,
  type ResultVerdictDenial,
} from "@/lib/db/agent-tasks"
import { appendIssueEvent } from "@/lib/db/issue-events"
import { hasActiveIssueRun } from "@/lib/db/issue-runs"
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

export interface ResultVerdictInput {
  outcome: ResultVerdictOutcome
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
  return judged.ok ? { ok: true } : judged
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
  if (!verdict) return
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
