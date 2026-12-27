/**
 * Stop everything one workflow has going, wherever it runs. For the end of the
 * workflow itself: a person cancelling one run uses `cancel-run.ts`.
 */

import { cancelHostDispatch } from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import type { WorkflowInvocation } from "@cognia/plugin-contract/types/workflow/deployment"

import { cancelWorkflowRun } from "./cancel-run"
import { ACTIVE_WORKFLOW_RUN_STATUSES } from "./run-admission"

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** App runs this Host admitted and another one runs. They have no run row here. */
async function placedInvocations(workflowId: string): Promise<WorkflowInvocation[]> {
  const db = getDb()
  const deploymentIds = await db.workflowDeployments
    .where("workflowId")
    .equals(workflowId)
    .primaryKeys()
  return db.workflowInvocations
    .where("deploymentId")
    .anyOf(deploymentIds)
    .filter(
      ({ placement }) => placement?.state === "dispatching" || placement?.state === "accepted"
    )
    .toArray()
}

/** Trigger events of the workflow still waiting to be handed to another Host. */
async function undeliveredTriggerIds(workflowId: string): Promise<string[]> {
  const jobs = await getDb().hostDispatchQueue.where("status").equals("pending").toArray()
  return jobs
    .filter(({ kind, payload }) => {
      if (kind !== "workflow.trigger") return false
      const { trigger } = payload as { trigger?: { workflowId?: string } }
      return trigger?.workflowId === workflowId
    })
    .map(({ id }) => id)
}

async function stopPlacedRun(invocation: WorkflowInvocation): Promise<void> {
  const {
    cancelPlacedWorkflowAppRun,
    enqueueWorkflowAppRunCancel,
    WorkflowAppRunHostUnavailableError,
  } = await import("@/lib/workflow/apps/app-run-placement")
  try {
    await cancelPlacedWorkflowAppRun(invocation)
  } catch (error) {
    if (!(error instanceof WorkflowAppRunHostUnavailableError)) throw error
    // Its Host is out of reach now; the queue tells it once it is back.
    await enqueueWorkflowAppRunCancel({
      invocationId: invocation.id,
      runId: invocation.placement!.remoteRunId ?? invocation.runId!,
      hostRef: invocation.placement!.hostRef,
      localAccountId: invocation.accountId,
    })
  }
}

/** Resolves once every run has been told to stop, not once it has stopped. */
export async function stopWorkflowRuns(workflowId: string, reason: string): Promise<void> {
  const failures: unknown[] = []
  const settle = async (stops: Promise<unknown>[]) => {
    for (const result of await Promise.allSettled(stops)) {
      if (result.status === "rejected") failures.push(result.reason)
    }
  }
  // Queued runs first: a run that ends gives its slot to the next one waiting.
  for (const status of ACTIVE_WORKFLOW_RUN_STATUSES) {
    const runIds = await getDb()
      .workflowRuns.where("[workflowId+status]")
      .equals([workflowId, status])
      .primaryKeys()
    await settle(runIds.map((runId) => cancelWorkflowRun(runId, reason)))
  }
  const undelivered = await undeliveredTriggerIds(workflowId)
  await settle(undelivered.map((id) => cancelHostDispatch(id)))
  await settle((await placedInvocations(workflowId)).map(stopPlacedRun))
  if (failures.length > 0) {
    throw new AggregateError(failures, [...new Set(failures.map(reasonOf))].join("; "))
  }
}
