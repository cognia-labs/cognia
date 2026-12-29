/**
 * Ask a person something while a run waits for the answer.
 *
 * The question is `action.approval.request`'s own machinery: a durable
 * waitpoint, a checkpoint in the run's log and a notice on every surface that
 * can answer. So it survives a restart, and the approval list, a phone and the
 * notification center all answer it without knowing what asked.
 */

import {
  registerPendingApproval,
  type ApprovalDecision,
  type PendingApproval,
} from "./approval-registry"
import { notifyApprovalRequested, notifyApprovalResolved } from "./approval-notify"
import { appendEvent, listRunEvents } from "./event-log"
import { findApprovalCheckpoint } from "./long-step-runner"
import { waitForWorkflowWaitpoint } from "./waitpoint-repository"

/** Wait budget before an unanswered question counts as a no. Mirrors the approval node. */
const DEFAULT_TIMEOUT_MS = 3_600_000

export interface RunQuestion {
  /** Stable for this question in this run, so that a resumed run finds its answer. */
  approvalId: string
  runId: string
  workflowId: string
  stepId: string
  title: string
  message: string
  /** Tells this question's checkpoint from the step's others. */
  checkpointKey: string
  signal?: AbortSignal
  /**
   * Withdraw the question when `signal` aborts. Leave it out when another step
   * of the run may be waiting for the same answer: the run's own end withdraws
   * every question it still has open.
   */
  withdrawOnAbort?: boolean
}

export interface RunAnswer {
  outcome: ApprovalDecision | "timed_out" | "cancelled" | "invalid"
  respondedBy: string
}

/** Questions this process is putting to people now, by approval id. */
const asking = new Set<string>()

export async function askDuringRun(question: RunQuestion): Promise<RunAnswer> {
  // Of several steps that come to the same question at once, one announces it.
  const first = !asking.has(question.approvalId)
  asking.add(question.approvalId)
  try {
    return await ask(question, first)
  } finally {
    if (first) asking.delete(question.approvalId)
  }
}

async function ask(question: RunQuestion, first: boolean): Promise<RunAnswer> {
  const { approvalId, runId, stepId, checkpointKey } = question

  let requestedAt = Date.now()
  let recorded = false
  let announced = !first
  try {
    const events = await listRunEvents(runId, "step.long_running.checkpoint")
    const own = findApprovalCheckpoint(events, stepId, checkpointKey, approvalId)
    const prior = own ?? findApprovalCheckpoint(events, undefined, checkpointKey, approvalId)
    recorded = own !== null
    if (prior) {
      requestedAt = prior.requestedAt
      announced = true
    }
  } catch {
    // No readable event log (unit-level runs) — treat as fresh.
  }

  const entry: PendingApproval = {
    approvalId,
    runId,
    workflowId: question.workflowId,
    stepId,
    title: question.title,
    message: question.message,
    requestedAt,
    timeoutAt: requestedAt + DEFAULT_TIMEOUT_MS,
    kind: "risk_gate",
  }

  await registerPendingApproval(entry)
  if (!recorded) {
    try {
      await appendEvent({
        runId,
        stepId,
        type: "step.long_running.checkpoint",
        payload: { checkpointKey, state: { approvalId, requestedAt } },
      })
    } catch (err) {
      console.warn(`${checkpointKey}: checkpoint persistence failed`, err)
    }
  }
  if (!announced) await notifyApprovalRequested(entry)

  // The durable row decides, even past the deadline: a decision persisted in
  // time stands after a late resume, and a still-pending row past its
  // deadline is expired by the wait itself (an unanswered question is a no,
  // never a silent pass).
  const waitpoint = await waitForWorkflowWaitpoint(approvalId, {
    signal: question.signal,
    cancelOnAbort: question.withdrawOnAbort === true,
  })
  if (waitpoint.status === "timed_out" || waitpoint.status === "cancelled") {
    // Tell foreground devices the question is gone before the run moves on.
    void notifyApprovalResolved(entry, waitpoint.status)
    return { outcome: waitpoint.status, respondedBy: waitpoint.resolution?.respondedBy ?? "system" }
  }
  const respondedBy = waitpoint.resolution?.respondedBy ?? "unknown"
  const outcome = waitpoint.resolution?.outcome
  if (outcome !== "approved" && outcome !== "rejected") return { outcome: "invalid", respondedBy }
  void notifyApprovalResolved(entry, outcome)
  return { outcome, respondedBy }
}
