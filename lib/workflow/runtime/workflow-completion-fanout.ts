/**
 * Workflow-completed chain trigger (ADR-0081) — the "run B when A finishes"
 * linkage `flow.subworkflow` can't express (that node embeds the child INSIDE
 * the parent run; this fanout decouples the two graphs entirely).
 *
 * `workflow-completion-delivery` calls {@link emitWorkflowCompletedFanout} for
 * every run of a published workflow that ended. Matching
 * `trigger.workflow.completed` nodes are resolved through the trigger index and
 * dispatched through the canonical trigger bridge, so a chained run is
 * indistinguishable from any other triggered run (event log, plugin hooks, IM
 * fan-out all behave).
 *
 * Loop / storm protection, mirroring `flow.subworkflow`'s depth guard:
 *  - the chain depth rides the trigger payload, and a workflow that is called
 *    takes over its caller's; a chain longer than
 *    {@link MAX_WORKFLOW_CHAIN_DEPTH} stops fanning out (logged, not thrown).
 *  - A workflow never triggers ITSELF (A completed → A would re-run forever;
 *    rejected per match, even when the node's filter is unscoped).
 *
 * A scheduled task that listens for `workflow:completed` hears of the same end,
 * and of a cancelled run too, through {@link tellWorkflowRunEnded}.
 *
 * All workflow-runtime imports are lazy — the trigger bridge imports the
 * orchestrator, which imports the delivery, so a static import would be a cycle.
 */

import type {
  RunStatus,
  WorkflowRunError,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { loggers } from "@cognia/logging"
import { loadPort } from "@/lib/modules/ports"
import { chainDepthOfRun } from "./event-cause"
import { appendEvent } from "./event-log"
import type { SubscribedTrigger } from "./trigger-subscriptions"
import type { BotEventProvenanceV1 } from "@cognia/plugin-contract/types/bot/event"

const log = loggers.scheduler

/** Hard ceiling on chained-trigger depth (A → B → C → …). */
export const MAX_WORKFLOW_CHAIN_DEPTH = 10

/** Payload delivered to the chained workflow as `$trigger.payload`. */
export interface WorkflowCompletedPayload {
  /** Source workflow that finished. */
  workflowId: string
  workflowName: string
  runId: string
  status: Extract<RunStatus, "succeeded" | "failed">
  /** Terminal output (succeeded runs). */
  output?: unknown
  /** Terminal error envelope (failed runs). */
  error?: WorkflowRunError
  /** Depth of THIS link in the trigger chain (1 = first chained hop). */
  chainDepth: number
  botProvenance?: BotEventProvenanceV1
  securityContext?: import("@cognia/plugin-contract/types/workflow/visual").WorkflowRunSecurityContext
}

/**
 * Tell the scheduled tasks that listen that a run of a published workflow ended
 * (ADR-0288 §9). A run a schedule started is announced by the scheduler, with
 * that task's own result; a draft, partial or recovery run by nobody.
 */
export async function tellWorkflowRunEnded(
  runId: string,
  outcome: import("@/types/scheduler").TaskEventOutcome
): Promise<void> {
  const [{ getDb }, { isFormalProductionWorkflowRun }] = await Promise.all([
    import("@/lib/db/schema"),
    import("./event-log"),
  ])
  const run = await getDb().workflowRuns.get(runId)
  if (!run || !isFormalProductionWorkflowRun(run) || run.triggeredBy?.source === "schedule") return
  const [{ emitRunCompleted }, { schedulesBehind }] = await Promise.all([
    import("@/lib/scheduler/event-integration"),
    import("@/lib/scheduler/run-cause"),
  ])
  await emitRunCompleted({
    type: "workflow:completed",
    runId,
    outcome,
    source: "workflow",
    cause: {
      rootExecutionId: runId,
      ancestors: await schedulesBehind({ executionRunId: `execution:workflow:${runId}` }),
    },
    data: { workflowId: run.workflowId },
  })
}

/**
 * Fan the end of a run out to every matching `trigger.workflow.completed`
 * subscription, and tell the Bots and the scheduled tasks. Resolves once every
 * listening workflow has answered: it was started, or it refused for a reason
 * that the finished run's log then names. Rejects when one could not be asked,
 * after the others have been; asking them again finds the runs they started.
 */
export async function emitWorkflowCompletedFanout(run: WorkflowRunRow): Promise<void> {
  const { id: runId, workflowId, error } = run
  const status = run.status as WorkflowCompletedPayload["status"]
  void tellWorkflowRunEnded(runId, status === "succeeded" ? "success" : "failure").catch((err) =>
    log.warn?.("workflow-completion-fanout: scheduled tasks were not told", {
      runId,
      error: err instanceof Error ? err.message : String(err),
    })
  )
  // Ordinary workflow chains carry the same host-produced lineage as their
  // Bot-started ancestor.
  const { securityContext } = run
  const botProvenance = securityContext?.botProvenance
  const depth = chainDepthOfRun(run) + 1
  if (depth > MAX_WORKFLOW_CHAIN_DEPTH) {
    log.warn?.("workflow-completion-fanout: chain depth cap reached; not fanning out", {
      workflowId,
      runId,
      depth,
      cap: MAX_WORKFLOW_CHAIN_DEPTH,
    })
    return
  }

  const ended = {
    workflowId,
    workflowName: run.workflowSnapshot.name,
    runId,
    status,
    ...(run.output !== undefined ? { output: run.output } : {}),
  }
  // Bots are a second consumer of the same terminal state (`bot-dispatch`),
  // and the weakest of the two: routed best-effort, never able to hold up the
  // workflow fan-out beside it.
  void (async () => {
    const bots = await loadPort("bot-dispatch")
    await bots?.workflowCompleted({
      ...ended,
      ...(botProvenance ? { provenance: botProvenance } : {}),
    })
  })().catch(() => undefined)

  const { ensureTriggerSubscriptions, findMatchingWorkflows } =
    await import("./trigger-subscriptions")
  await ensureTriggerSubscriptions()
  const matches = findMatchingWorkflows("trigger.workflow.completed", {
    sourceWorkflowId: workflowId,
    status,
  })
  if (matches.length === 0) return

  const payload: WorkflowCompletedPayload = {
    ...ended,
    ...(error
      ? {
          error: {
            message: error.message,
            ...(error.nodeId ? { nodeId: error.nodeId } : {}),
            ...(error.code ? { code: error.code } : {}),
          },
        }
      : {}),
    chainDepth: depth,
    ...(botProvenance ? { botProvenance } : {}),
    ...(securityContext ? { securityContext } : {}),
  }
  const originAt = run.completedAt ?? Date.now()
  const asked = await Promise.allSettled(
    matches.map((match) => startListener(run, match, payload, originAt))
  )
  const unasked = asked.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
  if (unasked.length > 0)
    throw new AggregateError(
      unasked,
      `${unasked.length} workflow(s) could not be told that run ${runId} ended: ` +
        unasked.map((reason) => (reason instanceof Error ? reason.message : reason)).join("; ")
    )
}

/** Start one listening workflow. Settles when it was admitted, not when it ends. */
async function startListener(
  run: WorkflowRunRow,
  match: SubscribedTrigger,
  payload: WorkflowCompletedPayload,
  originAt: number
): Promise<void> {
  // Self-trigger protection: a workflow listening for its own completion is an
  // unconditional infinite loop — reject the match outright.
  if (match.workflowId === run.workflowId) {
    log.warn?.("workflow-completion-fanout: self-trigger rejected", {
      workflowId: run.workflowId,
      nodeId: match.nodeId,
    })
    return
  }
  const [{ dispatchTrigger }, { WorkflowAdmissionError }] = await Promise.all([
    import("./trigger-bridge"),
    import("./execution-authority"),
  ])
  try {
    const refusal = await new Promise<string | undefined>((resolve, reject) => {
      void dispatchTrigger(
        {
          workflowId: match.workflowId,
          kind: "trigger.workflow.completed",
          triggerId: match.nodeId,
          payload,
          originAt,
          occurrenceKey: run.id,
        },
        { onAdmitted: () => resolve(undefined) }
      ).then((outcome) => resolve(outcome.kind === "ignored" ? outcome.reason : undefined), reject)
    })
    if (refusal) await recordRefusal(run, match, refusal)
  } catch (err) {
    if (!(err instanceof WorkflowAdmissionError)) throw err
    // It was told before, ran, and its own history is gone since.
    if (err.code === "invocation-history-deleted") return
    await recordRefusal(run, match, err.code, err.message)
  }
}

/** A listener that said no is final; the finished run's log is where to look for it. */
async function recordRefusal(
  run: WorkflowRunRow,
  match: SubscribedTrigger,
  code: string,
  detail = code
): Promise<void> {
  const data = { workflowId: match.workflowId, triggerId: match.nodeId, code }
  log.warn?.("workflow-completion-fanout: a listening workflow was not started", {
    sourceRunId: run.id,
    ...data,
  })
  await appendEvent({
    runId: run.id,
    type: "run_log",
    level: "warn",
    payload: {
      message: `Workflow ${match.workflowId}, which waits for this one, was not started: ${detail}`,
      data,
    },
  })
}
