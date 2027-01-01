/**
 * May someone other than a person complete this issue right now?
 *
 * `moveIssue` refuses an issue whose completion hold nobody accepted
 * (ADR-0264 §2), but an acceptance can be stale: its root ended, the decision
 * was withdrawn, a person raised a new opinion, or the accepted head moved on. Every automated move to `done`
 * (a plugin, an agent, a workflow, a tracker sync) asks here first. A person's
 * own move is their decision and is never questioned.
 */

import type { IssueActor, IssueStatus } from "@cognia/plugin-contract/types/issues/index"
import { getIssue, resetIssueCompletionHoldAcceptance } from "@/lib/db/issues"
import { getIssueRun } from "@/lib/db/issue-runs"
import { CHANGESET_DECISION_SUBJECT } from "@/lib/execution/decision-subjects"

/** `null` when the move may go to `moveIssue`, which still applies its own rules. */
export async function completionDenial(
  issueId: string,
  to: IssueStatus,
  by: IssueActor
): Promise<"acceptance-required" | null> {
  if (to !== "done" || by.kind === "human") return null
  return (await acceptanceStands(issueId)) ? null : "acceptance-required"
}

/**
 * Whether the hold's recorded acceptance still holds. A hold nobody accepted
 * is left to `moveIssue`. Fails closed when the holding root is missing, ended
 * or already closed. An acceptance found superseded is cleared, so the issue
 * asks for a new one instead of offering the old receipt again.
 */
async function acceptanceStands(issueId: string): Promise<boolean> {
  const hold = (await getIssue(issueId))?.completionHold
  const accepted = hold?.accepted
  if (!hold || !accepted) return true

  const [{ getExecutionRun }, { isTerminalRunStatus }] = await Promise.all([
    import("@/lib/db/execution-runs"),
    import("@cognia/plugin-contract/types/execution/run"),
  ])
  // Read directly: the root may belong to any plugin, or to none.
  const root = await getExecutionRun(hold.rootRunId)
  if (!root || isTerminalRunStatus(root.status) || root.completionObligation?.closed) return false

  const stands = accepted.deliveryId.startsWith("delivery:")
    ? await deliverableStillAccepted(issueId, accepted)
    : await decisionStillApproved(hold.rootRunId, accepted)
  if (!stands) {
    await resetIssueCompletionHoldAcceptance(issueId, hold.rootRunId).catch(() => undefined)
  }
  return stands
}

type Acceptance = NonNullable<
  NonNullable<NonNullable<Awaited<ReturnType<typeof getIssue>>>["completionHold"]>["accepted"]
>

/** A person accepted this exact delivered version on one of the issue's runs. */
async function deliverableStillAccepted(issueId: string, accepted: Acceptance): Promise<boolean> {
  const run = await getIssueRun(accepted.runId)
  return Boolean(
    run &&
    run.issueId === issueId &&
    run.artifacts.some(
      ({ delivery }) =>
        delivery?.id === accepted.deliveryId &&
        delivery.digest === accepted.digest &&
        delivery.acceptedAt !== undefined
    )
  )
}

/** The acceptance decision still stands and its changeset is at the approved revision. */
async function decisionStillApproved(rootId: string, accepted: Acceptance): Promise<boolean> {
  const { listDeliveryDecisions } = await import("@/lib/execution/delivery-decision")
  const { standingAcceptance } = await import("@/lib/execution/acceptance-scope")
  const row = await standingAcceptance(await listDeliveryDecisions(rootId), {
    decisionId: accepted.deliveryId,
    subjectRevision: accepted.digest,
  })
  const decision = row?.deliveryDecision
  if (!decision) return false
  if (decision.subject.kind !== CHANGESET_DECISION_SUBJECT) return true
  const { loadPort } = await import("@/lib/modules/ports")
  const verifier = await loadPort("changeset-acceptance")
  return Boolean(
    verifier &&
    (await verifier.matchesRevision({
      changesetId: decision.subject.id,
      rootId,
      expectedRevision: accepted.digest,
    }))
  )
}
