/**
 * Whether a run may act on the target one of its steps names (ADR-0285).
 *
 * A plugin that drives a device or an account used to keep the approval in its
 * own memory, bound to the panel where it was given. Runs started from the
 * editor, by a schedule or after a restart had no such approval and no way to
 * get one. Here the run carries it:
 *
 *  - **Somebody is there.** They are asked once for each target of the run. The
 *    answer is a durable waitpoint, so later steps and a restarted Host read it.
 *  - **Nobody is there.** The target must have been allowed beforehand for the
 *    published version that runs. If not, the step fails, says so, and leaves a
 *    row the person can allow for the next run.
 *
 * This does not depend on the workflow's risk gating, and an approval step
 * upstream does not count: neither names the target.
 */

import type {
  VisualWorkflow,
  WorkflowNode,
  WorkflowRunOrigin,
  WorkflowStepTarget,
} from "@cognia/plugin-contract/types/workflow/visual"

import { askDuringRun } from "./run-question"
import { isTargetGranted, recordTarget } from "./target-grants"

export const TARGET_CHECKPOINT_KEY = "target"

const MAX_ID = 200
const MAX_TEXT = 200

export class TargetNotAuthorizedError extends Error {
  /** Asking again would only repeat the answer. */
  readonly retryable = false

  constructor(
    readonly code:
      "target-not-allowed-unattended" | "target-rejected" | "target-unanswered" | "target-invalid",
    message: string
  ) {
    super(message)
    this.name = "TargetNotAuthorizedError"
  }
}

/**
 * The question's id. It must not be one that `approvalId` can produce: a step
 * id is free text, so an authored approval step could otherwise carry the id of
 * a target's question, and a yes to its harmless title would answer that too.
 */
export function targetApprovalId(runId: string, pluginId: string, targetId: string): string {
  return `target_${runId}_${JSON.stringify([pluginId, targetId])}`
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT)

/** The target as the Host keeps it. Throws when the plugin did not name one properly. */
export function checkedTarget(value: unknown, node: WorkflowNode): WorkflowStepTarget | null {
  if (value === null || value === undefined) return null
  const { id, label, action } = value as Partial<Record<keyof WorkflowStepTarget, unknown>>
  if (typeof id !== "string" || !id.trim() || id.length > MAX_ID)
    throw new TargetNotAuthorizedError(
      "target-invalid",
      `Step ${node.id} (${node.type}) named a target without a usable id (1 to ${MAX_ID} characters)`
    )
  if (typeof label !== "string" || !oneLine(label))
    throw new TargetNotAuthorizedError(
      "target-invalid",
      `Step ${node.id} (${node.type}) named the target ${id} without a label`
    )
  return {
    id,
    label: oneLine(label),
    ...(typeof action === "string" && oneLine(action) ? { action: oneLine(action) } : {}),
  }
}

export interface AuthorizeTargetInput {
  workflow: Pick<VisualWorkflow, "id" | "name">
  node: WorkflowNode
  runId: string
  pluginId: string
  target: WorkflowStepTarget
  origin: WorkflowRunOrigin | undefined
  signal?: AbortSignal
}

/** Returns when the run may act on the target; throws {@link TargetNotAuthorizedError} otherwise. */
export async function authorizeTarget(input: AuthorizeTargetInput): Promise<void> {
  const { workflow, node, runId, pluginId, target, origin } = input
  const versionId = origin?.versionId
  const granted =
    versionId !== undefined && (await isTargetGranted({ versionId, pluginId, targetId: target.id }))
  // A run without an origin was admitted by nobody the Host knows.
  const refused = !granted && origin?.attended !== true
  if (versionId !== undefined) {
    try {
      await recordTarget({
        workflowId: workflow.id,
        versionId,
        pluginId,
        target,
        ...(refused ? { refusedRunId: runId } : {}),
      })
    } catch (error) {
      // The list a person answers from is missing a row; the answer here stands.
      console.warn("workflow target: could not be recorded", error)
    }
  }
  if (granted) return
  if (refused) {
    throw new TargetNotAuthorizedError(
      "target-not-allowed-unattended",
      `Step ${node.id} (${node.type}) acts on "${target.label}", and nobody was there to allow it. ` +
        (versionId === undefined
          ? "Publish the workflow and allow this target for the published version, or run it yourself."
          : "Allow this target for the published version in the workflow's publish settings, or run it yourself.")
    )
  }

  const answer = await askDuringRun({
    approvalId: targetApprovalId(runId, pluginId, target.id),
    runId,
    workflowId: workflow.id,
    stepId: node.id,
    title: `Let "${oneLine(workflow.name)}" use ${target.label}?`,
    message:
      `${target.action ? `${target.action}. ` : ""}The plugin ${pluginId} asks for it at step ` +
      `${node.data.label ?? node.id}. The answer holds for this run.`,
    checkpointKey: TARGET_CHECKPOINT_KEY,
    signal: input.signal,
  })
  if (answer.outcome === "approved") return
  if (answer.outcome === "rejected")
    throw new TargetNotAuthorizedError(
      "target-rejected",
      `Step ${node.id} (${node.type}) was not allowed to act on "${target.label}" (answered by ${answer.respondedBy})`
    )
  throw new TargetNotAuthorizedError(
    "target-unanswered",
    `Nobody answered whether step ${node.id} (${node.type}) may act on "${target.label}"`
  )
}
