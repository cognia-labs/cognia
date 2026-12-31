/**
 * Rules about a person's verdict on what an issue run handed back (ADR-0288).
 * Pure, so the store, the run bridge and every surface agree on them. The
 * writes are in `lib/issues/verdict.ts`.
 */

import type { Issue, IssueRun } from "@cognia/plugin-contract/types/issues/index"
import { linkedPullRequests } from "./pull-requests"

/**
 * Whether a run's result waits for a person. A run under a delivery is
 * accepted with that delivery (ADR-0264), and a check-in handed nothing over.
 */
export function awaitsVerdict(
  run: Pick<IssueRun, "status" | "verdict" | "parentRunId" | "checkedIn">
): boolean {
  return run.status === "succeeded" && !run.verdict && !run.parentRunId && !run.checkedIn
}

/** The newest of `runs`, whatever became of it. */
export function latestIssueRun(runs: readonly IssueRun[]): IssueRun | undefined {
  return runs.reduce<IssueRun | undefined>(
    (latest, run) => (!latest || run.startedAt > latest.startedAt ? run : latest),
    undefined
  )
}

/**
 * The newest start that was to go on from an earlier run and that its engine
 * did not take. What the person asked for is still to be done.
 */
export function refusedContinuation(runs: readonly IssueRun[]): IssueRun | undefined {
  const latest = latestIssueRun(runs)
  return latest?.status === "failed" && latest.targetId === "" && latest.continues
    ? latest
    : undefined
}

/**
 * The run a verdict on the issue is about: the newest that handed something
 * over. One that failed, was cancelled or only checked in after it left the
 * earlier result as it was, still waiting for its verdict or accepted.
 */
export function deliveredIssueRun(runs: readonly IssueRun[]): IssueRun | undefined {
  return latestIssueRun(runs.filter((run) => run.status === "succeeded" && !run.checkedIn))
}

/** Whether what a person accepted is still the issue's newest result. */
export function holdsAcceptance(
  issue: Pick<Issue, "acceptedResult">,
  runs: readonly IssueRun[]
): boolean {
  return (
    issue.acceptedResult !== undefined && deliveredIssueRun(runs)?.id === issue.acceptedResult.runId
  )
}

/**
 * What still keeps an accepted issue open.
 *
 *   merge                a linked pull request is open
 *   merge-unknown        a linked pull request's state could not be read
 *   pull-request-closed  every linked pull request was closed without merging
 *   sub-issues           a sub-issue is not finished
 */
export type AcceptedResultWait = "merge" | "merge-unknown" | "pull-request-closed" | "sub-issues"

/** `null` when nothing is left and the accepted issue is done. */
export function acceptedResultWait(
  issue: Pick<Issue, "externalRefs">,
  hasOpenSubIssues: boolean
): AcceptedResultWait | null {
  const pulls = linkedPullRequests(issue)
  if (pulls.some((pull) => pull.state === "open")) return "merge"
  if (pulls.some((pull) => pull.state === undefined)) return "merge-unknown"
  if (pulls.length > 0 && pulls.every((pull) => pull.state === "closed")) {
    return "pull-request-closed"
  }
  return hasOpenSubIssues ? "sub-issues" : null
}
