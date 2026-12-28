/**
 * The placement ref that names THIS Host.
 *
 * `runOn: { mode: "pinned", ref }` names one machine. Two spellings mean "this
 * one": the literal `"local"` the Run Policy field writes for "this device",
 * and the Host's own identity (`COGNIA_HOST_ID`, the id a paired Host is known
 * by). Placement and trigger registration must agree on that answer — a file
 * watch that registered only for unpinned workflows refused a pin to this
 * very Host, so the watch never armed anywhere.
 */

import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"

/** This Host's placement ref; `"local"` when it has no published identity. */
export function localWorkflowHostRef(): string {
  return process.env.COGNIA_HOST_ID?.trim() || "local"
}

/** Whether `ref` names this Host. */
export function isLocalWorkflowHostRef(
  ref: string,
  localHostRef: string = localWorkflowHostRef()
): boolean {
  return ref === "local" || ref === localHostRef
}

/** Whether a task of this Host's scheduler can run the workflow. */
export type WorkflowTaskReadiness = "ready" | "not-published" | "pinned-elsewhere"

/**
 * A scheduled task waits for the result of the run it starts, so the run stays
 * on the Host whose scheduler starts it. A workflow whose published version is
 * pinned to another Host must not quietly run on this one instead: its own
 * triggers are handed over, a task here cannot be.
 */
export async function workflowTaskReadiness(
  workflowId: string,
  environment = "production"
): Promise<WorkflowTaskReadiness> {
  const resolved = await resolveWorkflowDeployment(workflowId, environment)
  if (!resolved) return "not-published"
  const { runOn } = resolved.workflow.settings
  return runOn?.mode === "pinned" && !isLocalWorkflowHostRef(runOn.ref)
    ? "pinned-elsewhere"
    : "ready"
}
