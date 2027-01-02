/**
 * The end of a published workflow's run is owed to whatever waits for it: the
 * workflows that listen (`trigger.workflow.completed`), Bots and scheduled
 * tasks. The debt is a row of the durable dispatch queue, written in the
 * transaction that ends the run, so a process that stops in between still owes
 * it when it starts again.
 *
 * Telling twice does no harm. Every listener knows the event by the run that
 * ended: a workflow through its occurrence key, a Bot through the source record
 * and a scheduled task through the root execution.
 */

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { enqueueHostDispatch } from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import {
  HostDispatchDeliveryError,
  registerHostDispatchDelivery,
  type HostDispatchDelivery,
} from "@/lib/placement/host-dispatch-delivery"
import { createHostDispatchRunner } from "@/lib/placement/host-dispatch-runner"
import { heldAsLeftOver } from "@/lib/runtime/boot-replay"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { isFormalProductionWorkflowRun } from "./event-log"

/** Nothing leaves this Host; the listeners decide for themselves where they run. */
const THIS_HOST = "local"
/** The queue's deadline of a day ends the attempts, not their number. */
const MAX_ATTEMPTS = 1_000

const deliveryId = (runId: string) => `workflow-completion:${runId}`

/**
 * Owe the end of `run`. Call it in the transaction that ends the run, which
 * also covers the invocations and the dispatch queue. A run that is not the
 * published workflow at work owes nothing, and neither does one that started in
 * the middle of it (ADR-0081).
 */
export async function oweWorkflowCompletion(run: WorkflowRunRow): Promise<void> {
  if (run.status !== "succeeded" && run.status !== "failed") return
  if (!isFormalProductionWorkflowRun(run)) return
  const invocationId = run.executionBinding?.invocationId
  const invocation = invocationId && (await getDb().workflowInvocations.get(invocationId))
  if (invocation && invocation.startStepId) return
  await enqueueHostDispatch({
    id: deliveryId(run.id),
    idempotencyKey: deliveryId(run.id),
    accountId: getActiveAccountId(),
    domain: "workflow-completion",
    targetRef: THIS_HOST,
    kind: "workflow.completed",
    // The run's own row holds what there is to tell.
    payload: {},
    runId: run.id,
    label: run.workflowId,
    maxAttempts: MAX_ATTEMPTS,
  })
}

const deliver: HostDispatchDelivery = async (job) => {
  if (heldAsLeftOver(job.createdAt))
    throw new HostDispatchDeliveryError("boot_replay_held", true, "left-over work is held")
  const run = job.runId ? await getDb().workflowRuns.get(job.runId) : undefined
  // Without its history there is nothing left to tell.
  if (run?.status !== "succeeded" && run?.status !== "failed") return "succeeded"
  const { emitWorkflowCompletedFanout } = await import("./workflow-completion-fanout")
  await emitWorkflowCompletedFanout(run)
  return "succeeded"
}

/** Tell about one run at once, instead of when the queue gets to it. */
export async function deliverWorkflowCompletion(runId: string): Promise<void> {
  await createHostDispatchRunner({
    accountId: getActiveAccountId(),
    jobId: deliveryId(runId),
    deliver,
  }).kick()
}

/** Let the queue tell about the runs that ended before the process stopped. */
export function registerWorkflowCompletionDelivery(): () => void {
  return registerHostDispatchDelivery("workflow-completion", deliver)
}
