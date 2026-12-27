/**
 * What a run that starts in the middle of a workflow takes over from an earlier
 * run: the recorded results of every step it does not run again.
 *
 * The earlier run's log is the only place those results exist, and retention
 * deletes it. Starting without one of them would hand the next step nothing
 * where it had data before, so an incomplete log refuses the start.
 */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { createGraphScope, reachableFrom } from "@/lib/workflow/definition/graph-scope"
import { listRunEvents, stepResultOf } from "./event-log"

export const SEED_HISTORY_INCOMPLETE_CODE = "seed_history_incomplete"

export class SeedHistoryIncompleteError extends Error {
  readonly code = SEED_HISTORY_INCOMPLETE_CODE

  constructor(
    readonly seedRunId: string,
    /** The steps whose results are gone, by label. */
    readonly missingSteps: readonly string[]
  ) {
    super(
      `Run ${seedRunId} no longer has the results of: ${missingSteps.join(", ")}. ` +
        `Run the workflow from the start instead.`
    )
    this.name = "SeedHistoryIncompleteError"
  }
}

export interface SeedHistoryInput {
  workflow: VisualWorkflow
  /** The run starts here: this step and everything after it run again. */
  startStepId: string
  seedRunId: string
  /** The run being started, when it may already have recorded what it reused. */
  runId?: string
}

/**
 * The outputs `seedRunId` left for a run starting at `startStepId`. Throws
 * {@link SeedHistoryIncompleteError} when a step that feeds the part being run
 * has neither a result nor a record of having been skipped.
 */
export async function readSeedOutputs(input: SeedHistoryInput): Promise<Record<string, unknown>> {
  const { workflow, startStepId, seedRunId } = input
  const outputs: Record<string, unknown> = {}
  const settled = new Set<string>()
  for (const runId of [seedRunId, ...(input.runId ? [input.runId] : [])]) {
    const [completed, skipped] = await Promise.all([
      listRunEvents(runId, "step_completed"),
      listRunEvents(runId, "step_skipped"),
    ])
    for (const event of [...skipped, ...completed]) {
      if (!event.stepId) continue
      settled.add(event.stepId)
      const result = stepResultOf(event)
      if (result) outputs[event.stepId] = result.output
    }
  }

  const missing = missingSources(workflow, startStepId, settled)
  if (missing.length > 0) throw new SeedHistoryIncompleteError(seedRunId, missing)
  return outputs
}

/** Labels of the steps that feed the part being run and never settled. */
function missingSources(
  workflow: VisualWorkflow,
  startStepId: string,
  settled: ReadonlySet<string>
): string[] {
  const topLevel = new Map(
    createGraphScope(workflow.nodes).topLevel.map((node) => [node.id, node] as const)
  )
  const rerun = reachableFrom([startStepId], workflow.edges)
  const missing = new Set<string>()
  for (const id of rerun) {
    const node = topLevel.get(id)
    if (!node) continue
    const sources = workflow.edges
      .filter((edge) => edge.target === id && topLevel.has(edge.source))
      .map((edge) => edge.source)
    const absent = sources.filter((source) => !rerun.has(source) && !settled.has(source))
    // A join that takes the first branch to arrive is content with any of them.
    const policy = node.type === "flow.join" ? node.data.params.joinPolicy : undefined
    const oneIsEnough = policy === "any" || policy === "race"
    if (oneIsEnough && absent.length < sources.length) continue
    for (const source of absent) missing.add(source)
  }
  return workflow.nodes
    .filter((node) => missing.has(node.id))
    .map((node) => node.data.label || node.id)
}
