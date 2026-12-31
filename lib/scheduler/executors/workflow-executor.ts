/**
 * `workflow` scheduled-task executor.
 *
 * Runs a published visual workflow through the canonical admission ingress
 * (`executeDeployedWorkflow`, ADR-0011 / ADR-0090) — the same path every other
 * published surface (HTTP, MCP, portal, skill, CLI) uses — so a timed run
 * pins an immutable deployment, honours the input schema, the risk gate and
 * the run ledger exactly like a human-initiated one. Nothing here reaches
 * into the orchestrator directly.
 *
 * Provenance: `entrypoint: "schedule"` + `triggeredBy.source: "schedule"` +
 * `caller: "scheduler:task:<taskId>"` so run history can tell a scheduled
 * run apart. `WorkflowTriggeredFrom.source === "schedule"` is a
 * NON-interactive source: a workflow with risk gating enabled fails a gated
 * step instead of waiting for a human (see `lib/workflow/runtime/risk-gate.ts`).
 *
 * Host neutrality: `executeDeployedWorkflow` itself is host-neutral (Dexie +
 * orchestrator); individual steps may still require host capabilities and
 * fail per step. This executor therefore declares no host requirement in
 * `TASK_TYPE_HOST_REQUIREMENTS`.
 *
 * The execution ends when the run ends. A run that was admitted and waits, in
 * its workflow's queue or for a person, is still going, also after the
 * scheduler restarted (`../followed-run.ts`). A retry is a new run that does
 * the workflow's steps again, so only a run that is known to have failed, and
 * did not say that its work must not be repeated, gets one.
 *
 * Note this is distinct from the workflow's OWN cron trigger nodes (Rust
 * cron daemon → `workflow:trigger` → `dispatchTrigger`): those are surfaced
 * on the scheduler page as the unified `workflow` kind. A `workflow` TASK is
 * for scheduling any published workflow from the app scheduler with the
 * scheduler's own trigger / retry / overlap / notification model.
 */

import { liveQuery } from "dexie"
import type { ScheduledTask, TaskExecution, TaskExecutorResult } from "@/types/scheduler"
import type { RunStatus, WorkflowRunError } from "@cognia/plugin-contract/types/workflow/visual"
import type { ExecuteDeployedWorkflowResult } from "@/lib/workflow/runtime/execution-authority"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import {
  hasWorkflowTriggerBinding,
  InvalidWorkflowVersionError,
} from "@/lib/db/workflow-deployments"
import { normalizeWorkflowTaskPayload } from "../task-wire"
import { SCHEDULER_STOPPED_REASON, followedRunHost, type FollowedRunHost } from "../followed-run"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

export async function prepareWorkflowTargetCheck(db: ReturnType<typeof getDb>, accountId: string) {
  const [{ createWorkflowDeploymentGraph, WorkflowDependencyError }, { validateStartInputs }] =
    await Promise.all([
      import("@/lib/workflow/runtime/run-admission"),
      import("@/lib/workflow/runtime/start-inputs"),
    ])
  const graphs = new Map<string, ReturnType<typeof createWorkflowDeploymentGraph>>()
  return async (task: ScheduledTask): Promise<boolean> => {
    const normalized = normalizeWorkflowTaskPayload(task.payload)
    if (!normalized.ok) return false
    const { workflowId, environment = "production", triggerId, inputs } = normalized.payload
    let graph = graphs.get(environment)
    if (!graph) {
      graph = createWorkflowDeploymentGraph(db, accountId, environment)
      graphs.set(environment, graph)
    }
    try {
      const resolved = await graph.resolve(workflowId)
      if (
        !resolved ||
        (triggerId && !hasWorkflowTriggerBinding(resolved.workflow, triggerId, "trigger.cron")) ||
        !validateStartInputs(inputs ?? {}, resolved.version.interface.inputSchema).ok
      )
        return false
      await graph.lock(resolved.version)
      return true
    } catch (error) {
      if (error instanceof InvalidWorkflowVersionError || error instanceof WorkflowDependencyError)
        return false
      throw error
    }
  }
}

/** Statuses of a run that does nothing until a slot opens or a person acts. */
const STANDING_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(["pending", "waiting", "paused"])

/** Refusals that say the workflow is full now, not that it cannot run. */
const FULL_WORKFLOW_CODES: ReadonlySet<string> = new Set([
  "workflow-concurrency-limit",
  "workflow-queue-full",
])

/** Error codes of a run that ended before its first step: there is nothing to repeat. */
const UNSTARTED_RUN_CODES: ReadonlySet<string> = new Set([
  "workflow_dispatch_failed",
  "workflow_concurrency_limit",
  "workflow_queue_full",
])

/** Gives the run's slot and time back to the scheduler while the run stands still. */
function parkWhileStanding(runId: string, host: FollowedRunHost): () => void {
  let release: (() => void) | undefined
  const goOn = () => {
    release?.()
    release = undefined
  }
  const runs = getDb().workflowRuns
  const subscription = liveQuery(() => runs.get(runId)).subscribe({
    next: (run) => {
      if (run && STANDING_RUN_STATUSES.has(run.status)) release ??= host.park()
      else goOn()
    },
    error: goOn,
  })
  return () => {
    subscription.unsubscribe()
    goOn()
  }
}

/**
 * Whether the workflow may be done again after this failure. A failure outside
 * a step is the engine's own: the same definition would fail the same way, or
 * nobody can say how far the steps got.
 */
function isRepeatable(error: WorkflowRunError | undefined): boolean {
  if (error?.code && UNSTARTED_RUN_CODES.has(error.code)) return true
  return error?.nodeId !== undefined && error.retryable !== false
}

export async function waitForWorkflowDrain(runId: string): Promise<void> {
  const home = captureDatabaseScope()
  const { isRunSettled, waitForRunEnd } = await import("@/lib/workflow/runtime/await-run")
  home.assertActive()
  const runs = getDb().workflowRuns
  const run = await runs.get(runId)
  if (!run || isRunSettled(run)) return
  home.assertActive()
  const controller = new AbortController()
  if (run.cancelRequestedAt === undefined) controller.abort("user-cancelled")
  try {
    await waitForRunEnd(runId, controller.signal, undefined, "await-end")
  } catch (error) {
    if (controller.signal.aborted && error === controller.signal.reason) return
    home.assertActive()
    if (await runs.get(runId)) throw error
  }
}

export async function executeWorkflowTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<TaskExecutorResult> {
  const normalized = normalizeWorkflowTaskPayload(task.payload)
  if (!normalized.ok) return { success: false, error: normalized.error, retryable: false }
  const payload = normalized.payload

  const host = followedRunHost(signal)
  if (signal.aborted && !host.runId) {
    return { success: false, error: "Workflow task aborted before start" }
  }
  const home = captureDatabaseScope()

  // Lazy import keeps the workflow runtime graph out of the scheduler
  // executor module graph at load time (and out of test hoisting order).
  const [
    { executeDeployedWorkflow, WorkflowAdmissionError },
    { scheduledOccurrenceIdempotencyKey },
    { isRunSettled, waitForRunEnd },
    { workflowTaskReadiness },
  ] = await Promise.all([
    import("@/lib/workflow/runtime/execution-authority"),
    import("@/lib/workflow/runtime/trigger-idempotency"),
    import("@/lib/workflow/runtime/await-run"),
    import("@/lib/workflow/runtime/local-host-ref"),
  ])

  const startedAt = execution.startedAt.getTime()
  home.assertActive()
  let runId = host.runId
  // Whether the next scheduler finds this run again if this one stops.
  let followed = runId !== undefined
  const letsGo = (reason: unknown) =>
    (followed || host.runId !== undefined) && reason === SCHEDULER_STOPPED_REASON
  const runAbort = new AbortController()
  let leave!: (reason: unknown) => void
  const left = new Promise<never>((_resolve, reject) => {
    leave = reject
  })
  left.catch(() => undefined)
  let ending: ReturnType<typeof waitForRunEnd> | undefined
  const onAbort = () => {
    if (letsGo(signal.reason)) {
      leave(new Error("The scheduler stopped following the run"))
      return
    }
    const admitted = runId ?? host.runId
    if (admitted && !ending && home.isActive()) {
      ending = waitForRunEnd(admitted, signal, letsGo, "await-end")
      void ending.catch(() => undefined)
    }
    runAbort.abort(signal.reason)
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })

  const facts: Record<string, unknown> = { workflowId: payload.workflowId }
  let stopParking: (() => void) | undefined
  try {
    let ended: ExecuteDeployedWorkflowResult["result"] | undefined
    if (!runId) {
      const readiness = await workflowTaskReadiness(payload.workflowId, payload.environment)
      if (readiness === "pinned-elsewhere") {
        throw new WorkflowAdmissionError(
          "workflow-pinned-elsewhere",
          "The workflow is set to run on another Host. Schedule it there, or give it a schedule trigger of its own."
        )
      }
      const admitting = executeDeployedWorkflow({
        workflowId: payload.workflowId,
        environment: payload.environment,
        entrypoint: "schedule",
        caller: `scheduler:task:${task.id}`,
        idempotencyKey: scheduledOccurrenceIdempotencyKey({
          taskId: task.id,
          key: payload.idempotencyKey,
          once: task.trigger.type === "once",
          ...(execution.scheduledFor ? { scheduledFor: execution.scheduledFor.getTime() } : {}),
          fallbackExecutionId: execution.id,
          attempt: execution.retryAttempt,
        }),
        triggerKind: payload.triggerId ? "trigger.cron" : "trigger.manual",
        triggerId: payload.triggerId,
        triggerOriginAt: execution.scheduledFor?.getTime() ?? startedAt,
        payload: payload.inputs ?? {},
        signal: runAbort.signal,
        triggeredBy: {
          source: "schedule",
          ...(execution.cause ? { cause: execution.cause } : {}),
        },
        reserveScheduledRun: host.reserve,
        // The workspace the task was made for, not the one open when it fires.
        ...(task.projectId ? { projectId: task.projectId } : {}),
        onAdmitted: async (admittedRunId) => {
          runId = admittedRunId
          followed = true
          followed = await host.follow(admittedRunId)
          // Stopped during that write, with nobody to take the run over.
          if (!followed && signal.aborted) runAbort.abort(signal.reason)
        },
      })
      try {
        const admitted = await Promise.race([admitting, left])
        Object.assign(facts, {
          invocationId: admitted.invocationId,
          reused: admitted.reused,
          versionId: admitted.version.id,
          environment: payload.environment ?? "production",
        })
        runId = admitted.runId
        if (isRunSettled({ status: admitted.result.status as RunStatus })) ended = admitted.result
      } catch (error) {
        // An admitted run answers for itself, whatever broke around it.
        if (!runId || letsGo(signal.reason)) throw error
        log.warn("Scheduler workflow task lost its admitted run's driver", {
          taskId: task.id,
          runId,
          error: String(error),
        })
      }
    }
    facts.runId = runId
    if (!ended) {
      home.assertActive()
      stopParking = parkWhileStanding(runId!, host)
      ending ??= waitForRunEnd(runId!, signal, letsGo, "await-end")
      ended = await ending
    }

    const { status, error } = ended
    const output: Record<string, unknown> = {
      ...facts,
      status,
      durationMs: Date.now() - startedAt,
      ...(ended.output !== undefined ? { result: ended.output } : {}),
      ...(error ? { error } : {}),
    }
    log.info("Scheduler workflow task settled", {
      taskId: task.id,
      executionId: execution.id,
      workflowId: payload.workflowId,
      runId,
      status,
    })

    if (status === "succeeded") return { success: true, output }
    if (status === "cancelled") {
      return {
        success: false,
        output,
        error: "Workflow run was cancelled",
        terminalReason: "user-cancelled",
      }
    }
    return {
      success: false,
      output,
      error: error?.message ?? `Workflow run ended with status "${status}"`,
      retryable: isRepeatable(error),
    }
  } catch (err) {
    const output: Record<string, unknown> = { ...facts, ...(runId ? { runId } : {}) }
    if (err instanceof WorkflowAdmissionError) {
      log.warn("Scheduler workflow task refused at admission", {
        taskId: task.id,
        workflowId: payload.workflowId,
        code: err.code,
      })
      output.admissionCode = err.code
      return {
        success: false,
        output,
        error: `${err.code}: ${err.message}`,
        retryable: FULL_WORKFLOW_CODES.has(err.code),
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    log.error("Scheduler workflow task failed", { taskId: task.id, error: message })
    // How an admitted run ended is not known here, so it must not be repeated.
    return { success: false, output, error: message, ...(runId ? { retryable: false } : {}) }
  } finally {
    stopParking?.()
    signal.removeEventListener("abort", onAbort)
  }
}
