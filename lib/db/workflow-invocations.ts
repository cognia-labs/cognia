/** The admission ledger's half of a run's end. */

import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { getDb } from "./schema"

/**
 * Settle the invocation that admitted a run which has now ended, inside the
 * caller's transaction on `workflowInvocations`. It keeps how the run ended: a
 * later request with the same idempotency key is answered from here once the
 * run's own history is gone. An invocation that is settled already is left alone.
 */
export async function settleRunInvocation(
  run: Pick<WorkflowRunRow, "status" | "executionBinding">,
  now: number
): Promise<void> {
  const id = run.executionBinding?.invocationId
  if (!id) return
  const { workflowInvocations } = getDb()
  const invocation = await workflowInvocations.get(id)
  if (invocation?.status !== "admitted" && invocation?.status !== "running") return
  await workflowInvocations.update(id, { status: "completed", outcome: run.status, updatedAt: now })
}
