/**
 * Runtime pause overrides for PUBLISHED workflow triggers.
 *
 * The Scheduler's pause used to flip `node.data.disabled` on the DRAFT and
 * then register that draft natively. Both halves were wrong: a draft is not
 * what runs (admission pins the deployment), and the next publish or boot
 * reconcile re-registered the deployed version — whose node was still
 * enabled — so a paused schedule silently resumed.
 *
 * A pause is now an operator override, not an edit. It lives on the workflow
 * row as `triggerPauses` (trigger node id → when it was paused), outside the
 * graph: versions never carry it, editor saves keep it, and every trigger
 * projection (`projectWorkflowTriggerRegistrations`) registers a paused
 * trigger disabled. An occurrence already on its way when the pause landed is
 * refused at admission (`WORKFLOW_TRIGGER_PAUSED_CODE`), unless a person
 * started it. The row is synced to paired phones, so their pause /
 * resume button reads the same state.
 */

import { captureDatabaseScope, getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowTriggerProjectionResult } from "./reconcile-trigger-registrations"

/** Trigger ids paused on this workflow row. */
export function pausedTriggerIdsOf(
  workflow: Pick<VisualWorkflow, "triggerPauses"> | undefined
): ReadonlySet<string> {
  return new Set(Object.keys(workflow?.triggerPauses ?? {}))
}

/** Whether one trigger of this workflow is paused. */
export function isWorkflowTriggerPaused(
  workflow: Pick<VisualWorkflow, "triggerPauses"> | undefined,
  triggerId: string
): boolean {
  return Object.prototype.hasOwnProperty.call(workflow?.triggerPauses ?? {}, triggerId)
}

/** `WorkflowAdmissionError.code` for an automatic occurrence of a paused trigger. */
export const WORKFLOW_TRIGGER_PAUSED_CODE = "trigger-paused"

export class WorkflowTriggerPauseError extends Error {
  constructor(
    readonly code: "workflow-not-found",
    message: string
  ) {
    super(message)
    this.name = "WorkflowTriggerPauseError"
  }
}

/**
 * Pause or resume one trigger and re-project the workflow's registrations so
 * the native daemon follows at once. `updatedAt` moves so companion sync
 * carries the new state to paired devices; the graph is untouched, so the
 * draft and every version keep their content.
 */
export async function setWorkflowTriggerPaused(
  workflowId: string,
  triggerId: string,
  paused: boolean,
  at: number = Date.now()
): Promise<WorkflowTriggerProjectionResult> {
  const { assertActive } = captureDatabaseScope()
  const { extractWorkflowCronConfig, workflowCronScheduleKey } = await import("./cron-catchup")
  assertActive()
  const db = getDb()
  const updated = await db.transaction(
    "rw",
    [db.workflows, db.workflowDeployments, db.workflowVersions],
    async () => {
      const row = await db.workflows.get(workflowId)
      assertActive()
      if (!row) return undefined
      const pauses = { ...(row.triggerPauses ?? {}) }
      if (paused) pauses[triggerId] = pauses[triggerId] ?? at
      else delete pauses[triggerId]
      // A pause ends the trigger's claim on every slot up to now: the ones still
      // owed are dropped, and on resume the ones that passed meanwhile are not
      // replayed as unplanned downtime.
      let nextCronState = row.triggerCronState
      let cronState = row.triggerCronState?.[triggerId]
      const resuming = !paused && isWorkflowTriggerPaused(row, triggerId)
      if (resuming) {
        const deployment = await resolveWorkflowDeployment(workflowId)
        const node = deployment?.workflow.nodes.find((item) => item.id === triggerId)
        const config = node && extractWorkflowCronConfig(node)
        if (config) {
          const scheduleKey = workflowCronScheduleKey(config)
          if (cronState?.scheduleKey !== scheduleKey) cronState = { watermarkAt: at, scheduleKey }
        }
      }
      if (cronState && (paused || resuming)) {
        const { owedSlots: _dropped, ...settled } = cronState
        void _dropped
        nextCronState = {
          ...row.triggerCronState,
          [triggerId]: { ...settled, watermarkAt: Math.max(settled.watermarkAt, at) },
        }
      }
      const next: VisualWorkflow = {
        ...row,
        triggerPauses: Object.keys(pauses).length > 0 ? pauses : undefined,
        ...(nextCronState ? { triggerCronState: nextCronState } : {}),
        updatedAt: Math.max(at, row.updatedAt + 1),
      }
      if (next.triggerPauses === undefined) delete next.triggerPauses
      await db.workflows.put(next)
      assertActive()
      return next
    }
  )
  if (!updated) {
    throw new WorkflowTriggerPauseError("workflow-not-found", `Workflow ${workflowId} not found`)
  }
  const { projectWorkflowTriggerRegistrations } = await import("./reconcile-trigger-registrations")
  assertActive()
  const controller = new AbortController()
  const unsubscribe = onActiveDatabaseChange(() => controller.abort())
  try {
    const result = await projectWorkflowTriggerRegistrations(updated, { signal: controller.signal })
    assertActive()
    return result ?? { ok: true }
  } finally {
    unsubscribe()
  }
}
