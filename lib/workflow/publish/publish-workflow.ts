/**
 * Publish a workflow as a typed callable unit — the n8n `ToolWorkflow` /
 * Dify `WORKFLOW` provider pattern.
 *
 * The declared interface (input/output JSON Schemas) is authored on the canvas:
 * the `trigger.manual` node's `inputSchema` param and the `io.output` node's
 * `outputSchema` param. Publishing derives `workflow.interface` from those,
 * stamps `workflow.published`, and registers a skill-catalog entry of
 * `kind:"workflow"` whose body points the model at the typed agent tool
 * (`wf_run_workflow_typed`). The same interface lets a typed `flow.subworkflow`
 * validate calls.
 *
 * Interface (schema) is declared separately from implementation (the graph);
 * callers see only the interface.
 */

import type { WorkflowTriggerProjectionResult } from "@/lib/workflow/runtime/reconcile-trigger-registrations"
import { WORKFLOW_RUNNER_TOOL_NAME } from "./runner-tool"
import {
  promoteWorkflowVersionLifecycle,
  publishWorkflowLifecycle,
  publishWorkflowToStagingLifecycle,
  rollbackWorkflowLifecycle,
  toolNameForWorkflow,
  unpublishWorkflowLifecycle,
  workflowSkillCanonicalId,
  type DraftRevisionStep,
  type PromoteWorkflowVersionOptions,
  type PromoteWorkflowVersionResult,
  type PublishOptions,
  type PublishToProductionOptions,
  type PublishWorkflowResult,
  type PublishWorkflowToStagingResult,
  type SeenPublication,
} from "./publication-lifecycle"

export { WORKFLOW_RUNNER_TOOL_NAME }
export { toolNameForWorkflow, workflowSkillCanonicalId }
export type PublishResult = PublishWorkflowResult
export type PublishToStagingResult = PublishWorkflowToStagingResult
export type PromoteToProductionResult = PromoteWorkflowVersionResult

/** A publication change that is committed, and what came of registering its triggers. */
export type WithTriggerRegistration<T> = T & {
  /**
   * `ok: false` means the change stands and some trigger is not armed for it.
   * {@link registerDeployedTriggers} tries again; so does the next start.
   */
  triggerRegistration?: WorkflowTriggerProjectionResult
}

/**
 * Publish (or re-publish) the workflow. Idempotent: re-publishing refreshes the
 * derived interface, the publication timestamp, and the skill entry.
 */
export async function publishWorkflow(
  workflowId: string,
  at: number,
  options: PublishToProductionOptions = {}
): Promise<WithTriggerRegistration<PublishResult>> {
  return withTriggers(workflowId, await publishWorkflowLifecycle(workflowId, at, options))
}

async function withTriggers<T>(
  workflowId: string,
  committed: T
): Promise<WithTriggerRegistration<T>> {
  const triggerRegistration = await registerDeployedTriggers(workflowId)
  return { ...committed, ...(triggerRegistration ? { triggerRegistration } : {}) }
}

/**
 * Register the active version's triggers, or drop them all when no version is.
 * The operator's pauses hold: a publish or a rollback must not silently resume
 * a schedule the Scheduler paused. The registration health records a failure
 * per trigger.
 */
export async function registerDeployedTriggers(
  workflowId: string
): Promise<WorkflowTriggerProjectionResult | undefined> {
  const [{ getWorkflow }, { projectWorkflowTriggerRegistrations }] = await Promise.all([
    import("@/lib/db/workflows"),
    import("@/lib/workflow/runtime/reconcile-trigger-registrations"),
  ])
  const draft = await getWorkflow(workflowId)
  return draft && projectWorkflowTriggerRegistrations(draft)
}

/** Unpublish: clear the publication and drop the backing skill entry. */
export async function unpublishWorkflow(
  workflowId: string,
  seen?: SeenPublication
): Promise<WithTriggerRegistration<{ draft?: DraftRevisionStep }>> {
  const draft = await unpublishWorkflowLifecycle(workflowId, seen)
  return withTriggers(workflowId, draft ? { draft } : {})
}

/** Publish the saved draft to the `staging` channel without altering production. */
export async function publishWorkflowToStaging(
  workflowId: string,
  at: number,
  options: PublishOptions = {}
): Promise<PublishToStagingResult> {
  return publishWorkflowToStagingLifecycle(workflowId, at, options)
}

/** Check a version against the promotion gate and put it into `production`. */
export async function promoteWorkflowVersion(
  workflowId: string,
  at: number,
  options: PromoteWorkflowVersionOptions = {}
): Promise<WithTriggerRegistration<PromoteToProductionResult>> {
  return withTriggers(workflowId, await promoteWorkflowVersionLifecycle(workflowId, at, options))
}

/** Point production back at a version it has selected before. */
export async function rollbackWorkflow(
  workflowId: string,
  versionId: string,
  at: number,
  seen?: SeenPublication
): Promise<WithTriggerRegistration<PublishResult>> {
  return withTriggers(workflowId, await rollbackWorkflowLifecycle(workflowId, versionId, at, seen))
}
