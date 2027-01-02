/**
 * Shared projection entry point for database saves, publish/rollback, the
 * Scheduler's pause/resume and both runtime roots. What gets registered is the
 * ACTIVE DEPLOYMENT's version; the draft row only contributes its runtime
 * pause overrides (`triggerPauses`), never its graph.
 */
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { listWorkflows } from "@/lib/db/workflows"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { syncWorkflowTriggers, unsyncWorkflowTriggers } from "./webhook-bridge"
import { recordTriggerRegistration, retryTriggerListener } from "./trigger-registration-health"
import { hasNativeWorkflowPlane } from "./tauri-bridge"
import { pausedTriggerIdsOf } from "./trigger-pauses"
import { reconcileWorkflowCronTriggers } from "./cron-catchup"

export type WorkflowTriggerProjectionResult = { ok: true } | { ok: false; error: string }

interface ReconcileOptions {
  signal?: AbortSignal
  log?: (level: "info" | "warn", message: string) => void
}

/**
 * @param workflow the workflow's current DRAFT row: its id selects the
 *   deployment, its `triggerPauses` say which deployed triggers stay disabled.
 */
export async function projectWorkflowTriggerRegistrations(
  workflow: VisualWorkflow,
  options: ReconcileOptions = {}
): Promise<WorkflowTriggerProjectionResult | undefined> {
  if (options.signal?.aborted) return
  let deploymentResolved = false
  await retryTriggerListener()
  if (options.signal?.aborted) return
  try {
    const deployed = await resolveWorkflowDeployment(workflow.id)
    if (options.signal?.aborted) return
    deploymentResolved = true
    if (deployed) {
      const registeredTriggerIds = new Set<string>()
      try {
        await syncWorkflowTriggers(deployed.workflow, {
          signal: options.signal,
          pausedTriggerIds: pausedTriggerIdsOf(workflow),
          onCronRegistered: (triggerId) => registeredTriggerIds.add(triggerId),
        })
      } finally {
        if (!options.signal?.aborted && hasNativeWorkflowPlane()) {
          try {
            await reconcileWorkflowCronTriggers(deployed.workflow, {
              signal: options.signal,
              registeredTriggerIds,
            })
          } catch (catchupError) {
            const catchupMsg =
              catchupError instanceof Error ? catchupError.message : String(catchupError)
            const note = `workflow cron catch-up reconciliation failed for ${workflow.id}: ${catchupMsg}`
            if (options.log) options.log("warn", note)
            else console.warn(note)
          }
        }
      }
    } else await unsyncWorkflowTriggers(workflow, options.signal)
    if (options.signal?.aborted) return
    return { ok: true }
  } catch (error) {
    if (options.signal?.aborted) return
    const message = error instanceof Error ? error.message : String(error)
    // Lookup can fail before the bridge sees any trigger; bridge failures
    // already retain each sibling's independent registration outcome.
    if (!deploymentResolved) {
      for (const node of workflow.nodes.filter((node) => node.type.startsWith("trigger."))) {
        recordTriggerRegistration({
          workflowId: workflow.id,
          triggerId: node.id,
          status: "failed",
          error: message,
        })
      }
    }
    return { ok: false, error: message }
  }
}

/** Workflows registered at once. A plugin source may take half a minute to start. */
const WORKFLOWS_AT_ONCE = 8

export async function reconcileWorkflowTriggerRegistrations(options: ReconcileOptions = {}) {
  if (options.signal?.aborted) return []
  const workflows = (await listWorkflows()).filter((it) => !it.isTemplate && !it.isBuiltIn)
  const outcomes: Array<WorkflowTriggerProjectionResult | undefined> = []
  await runWithConcurrency(workflows, WORKFLOWS_AT_ONCE, async (workflow, index) => {
    if (options.signal?.aborted) return
    outcomes[index] = await projectWorkflowTriggerRegistrations(workflow, options)
  })
  const results = workflows.flatMap(({ id: workflowId }, index) => {
    const outcome = outcomes[index]
    return outcome ? [{ workflowId, ...outcome }] : []
  })
  if (!options.signal?.aborted) {
    const failedIds = results.filter((result) => !result.ok).map((result) => result.workflowId)
    const message = `workflow trigger reconciliation: ${results.length} workflows, ${failedIds.length} failed; failed workflow ids: ${failedIds.join(", ") || "none"}`
    if (options.log) options.log(failedIds.length ? "warn" : "info", message)
    else if (failedIds.length) console.warn(message)
    else console.info(message)
  }
  return results
}
