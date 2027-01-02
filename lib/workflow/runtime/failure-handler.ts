/**
 * Terminal-failure safety net (run-fallback, A1/A2).
 *
 * When a run fails terminally (retries exhausted / errorPolicy resolves to
 * stop with no handled branch), the orchestrator calls {@link runCatchHandlers}
 * to execute every top-level `flow.catch` node + its downstream as a recovery
 * phase. Each catch node runs as its OWN sub-run (`startStepId`), so the
 * recovery path reuses the full step machinery (retry, events, secrets) without
 * re-implementing orchestration. The error envelope is injected through the
 * synthetic trigger's `$catch` payload; the `flow.catch` executor surfaces it
 * as its output so downstream nodes can branch / notify on it.
 *
 * The spawned sub-runs carry `suppressCatch` so a failing recovery path never
 * recurses into its own catch handlers.
 */

import type {
  VisualWorkflow,
  WorkflowNode,
  WorkflowRunLineage,
  WorkflowRunOrigin,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowEnvironment } from "@cognia/plugin-contract/types/workflow/deployment"
import { nanoid } from "nanoid"
import { createGraphScope } from "@/lib/workflow/definition/graph-scope"
import type { SecretResolver } from "./secret-resolver"
import { runWorkflow } from "./orchestrator"

export interface RunFailureError {
  /** Node id that originated the terminal failure. */
  stepId: string
  message: string
  /** Optional discriminator (e.g. "timeout", "circuit_open"). */
  code?: string
}

export interface CatchPhaseResult {
  /** Number of catch nodes that were run. */
  handlersRun: number
  /** The sub-run ids spawned (one per catch node). */
  runIds: string[]
}

/**
 * Top-level `flow.catch` nodes. Those in a loop's body are excluded: they
 * belong to a container subgraph, not the run-level safety net.
 */
export function findCatchNodes(workflow: VisualWorkflow): WorkflowNode[] {
  return createGraphScope(workflow.nodes).topLevel.filter((n) => n.type === "flow.catch")
}

export async function runCatchHandlers(input: {
  workflow: VisualWorkflow
  error: RunFailureError
  secretResolver?: SecretResolver
  signal?: AbortSignal
  /** The failed run's own origin and project: its handler works in its place. */
  origin?: WorkflowRunOrigin
  projectId?: string
  /** The failed run's own. What led to that run also led to its handler. */
  lineage?: WorkflowRunLineage
  /** The environment it was published in. */
  environment?: WorkflowEnvironment
}): Promise<CatchPhaseResult> {
  const catches = findCatchNodes(input.workflow)
  const runIds: string[] = []
  const { chainDepth, preview } = input.lineage ?? {}
  const { environment } = input
  for (const node of catches) {
    const runId = `run_${nanoid(12)}`
    const result = await runWorkflow({
      runId,
      lineage: {
        rootRunId: runId,
        ...(chainDepth ? { chainDepth } : {}),
        ...(preview ? { preview } : {}),
        ...(environment ? { environment } : {}),
      },
      workflow: input.workflow,
      startStepId: node.id,
      trigger: {
        workflowId: input.workflow.id,
        kind: "trigger.manual",
        payload: { $catch: input.error },
        originAt: Date.now(),
      },
      secretResolver: input.secretResolver,
      signal: input.signal,
      suppressCatch: true,
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
    })
    runIds.push(result.runId)
  }
  return { handlersRun: catches.length, runIds }
}
