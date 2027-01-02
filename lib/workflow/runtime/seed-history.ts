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
import type { StepRouting } from "@/lib/durable/idempotency"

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

/** What a run takes over, as `RunWorkflowInput` wants it. */
export interface SeedHistory {
  seedOutputs: Record<string, unknown>
  /** The way each of those steps led on, so that the run does not go where the earlier one did not. */
  seedRouting: Record<string, StepRouting>
}

/**
 * The results `seedRunId` left for a run starting at `startStepId`. Throws
 * {@link SeedHistoryIncompleteError} when a step that feeds the part being run
 * has neither a result nor a record of having been skipped.
 */
export async function readSeedHistory(input: SeedHistoryInput): Promise<SeedHistory> {
  const { workflow, startStepId, seedRunId } = input
  const seedOutputs: SeedHistory["seedOutputs"] = {}
  const seedRouting: SeedHistory["seedRouting"] = {}
  const settled = new Set<string>()
  for (const runId of [seedRunId, ...(input.runId ? [input.runId] : [])]) {
    const [completed, skipped] = await Promise.all([
      listRunEvents(runId, "step_completed"),
      listRunEvents(runId, "step_skipped"),
    ])
    const leftOut = new Set(skipped.filter((event) => !stepResultOf(event)).map((it) => it.stepId))
    for (const event of [...skipped, ...completed]) {
      const { stepId } = event
      if (!stepId) continue
      settled.add(stepId)
      const result = stepResultOf(event)
      if (!result) continue
      const { output, decision, route } = result
      seedOutputs[stepId] = output
      // A step that finished although its run had already left it out, such as
      // the loser of a race, led nowhere.
      seedRouting[stepId] = leftOut.has(stepId)
        ? { route: "halt" }
        : { ...(decision !== undefined ? { decision } : {}), ...(route ? { route } : {}) }
    }
  }

  const missing = missingSources(workflow, startStepId, settled)
  if (missing.length > 0) throw new SeedHistoryIncompleteError(seedRunId, missing)
  return { seedOutputs, seedRouting }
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
