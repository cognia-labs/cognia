import type { IssueRun } from "@cognia/plugin-contract/types/issues/index"

export type IssueRunDispatchOutcome = "started" | "cancelled" | "stopping"

/**
 * What a dispatch came to, read off the row `startIssueRun` returned. A cancel
 * can land while the engine is still accepting: the call resolves all the same,
 * with the run already cancelled, or still held until its engine confirms the
 * stop. A door that reports "started" from the call alone tells the person the
 * opposite of what happened.
 */
export function issueRunDispatchOutcome(
  run: Pick<IssueRun, "status" | "stopUnconfirmed">
): IssueRunDispatchOutcome {
  if (run.status === "cancelled") return "cancelled"
  return run.stopUnconfirmed?.stopRequested ? "stopping" : "started"
}
