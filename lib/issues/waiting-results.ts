/**
 * The results that wait for a person (ADR-0288 §3), whether the work belongs to
 * an issue or to an agent's own board. Read through the status indexes: it
 * costs what is in review, not what was ever finished.
 */

import type { Issue } from "@cognia/plugin-contract/types/issues/index"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import { getDb } from "@/lib/db/schema"
import { awaitsVerdict, deliveredIssueRun, latestIssueRun } from "./result-verdict"

/** A result a person has not judged (ADR-0288), named by where it is judged. */
export type WaitingResult = {
  title: string
  /** The start of what was handed back. */
  preview?: string
  /** When it was handed back, epoch ms. */
  since: number
} & (
  | { kind: "issue"; issueId: string; runId: string }
  | { kind: "agent_task"; taskId: string; agentId: string }
)

/**
 * Results that wait for a verdict. Work an issue started is one result with two
 * rows, and is listed as the issue. The card of an earlier run keeps asking on
 * the board once a later run delivered. What runs under a delivery is accepted
 * with that delivery, and an issue somebody finished asks for nothing more.
 */
export async function listWaitingResults(): Promise<WaitingResult[]> {
  const db = getDb()
  const [issuesInReview, tasksInReview] = await Promise.all([
    db.issues.where("status").equals("in_review").toArray(),
    db.agentTasks.where("status").equals("review").toArray(),
  ])
  const taskRuns = await db.issueRuns
    .where("targetId")
    .anyOf(tasksInReview.map((task) => task.id))
    .toArray()
  // An issue somebody moved out of review still has its task's result.
  const issueIds = [
    ...new Set([...issuesInReview.map((issue) => issue.id), ...taskRuns.map((run) => run.issueId)]),
  ]
  const [issues, issueRuns] = await Promise.all([
    db.issues.bulkGet(issueIds),
    db.issueRuns.where("issueId").anyOf(issueIds).toArray(),
  ])

  const results: WaitingResult[] = []
  const issueById = new Map<string, Issue>()
  /** The runs an issue asks about. */
  const asked = new Set<string>()
  for (const issue of issues) {
    if (!issue) continue
    issueById.set(issue.id, issue)
    if (isFinished(issue)) continue
    const runs = issueRuns.filter((run) => run.issueId === issue.id)
    const run = deliveredIssueRun(runs)
    if (!run || !awaitsVerdict(run)) continue
    if (runs.some((other) => isActiveIssueRunStatus(other.status))) continue
    asked.add(run.id)
    results.push({
      kind: "issue",
      issueId: issue.id,
      runId: run.id,
      title: `${issue.identifier}: ${issue.title}`,
      ...(run.summary ? { preview: run.summary } : {}),
      since: run.endedAt ?? run.updatedAt,
    })
  }

  for (const task of tasksInReview) {
    const run = latestIssueRun(taskRuns.filter((row) => row.targetId === task.id))
    if (task.parentRunId || run?.parentRunId || (run && asked.has(run.id))) continue
    const issue = run && issueById.get(run.issueId)
    if (issue && isFinished(issue)) continue
    results.push({
      kind: "agent_task",
      taskId: task.id,
      agentId: task.agentId,
      title: task.title,
      ...(task.resultPreview ? { preview: task.resultPreview } : {}),
      since: task.updatedAt,
    })
  }
  return results
}

function isFinished(issue: Pick<Issue, "statusCategory">): boolean {
  return issue.statusCategory === "completed" || issue.statusCategory === "canceled"
}
