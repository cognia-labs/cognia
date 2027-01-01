/**
 * Workflow orchestrator — top-level entry point for executing a visual workflow.
 *
 *     const result = await runWorkflow({ workflow, trigger })
 *
 * Execution pipeline:
 *   1. Clone the workflow definition into an immutable run snapshot.
 *   2. Validate the schema (Zod) and graph integrity.
 *   3. Resolve secrets and credentials at the execution boundary.
 *   4. Topologically sort the graph and identify back-edges for loop/wait nodes.
 *   5. Schedule ready nodes concurrently up to `maxConcurrency` (defaulting to
 *      `DEFAULT_MAX_CONCURRENCY` when unset; ADR-0022).
 *   6. Persist the `WorkflowRunRow` and every `WorkflowRunEventRow` to Dexie.
 *   7. Mirror run state to the Rust SQLite store on desktop (web mode relies on
 *      Dexie alone for crash recovery).
 *
 * Typed step events are emitted via `event-log.ts` so the editor and Runs views
 * stay live through `useLiveQuery`. On app startup, `resumeInFlightRuns()` finds
 * runs still marked `running` in Dexie and re-invokes the orchestrator with the
 * existing `runId`, rebuilding the idempotency cache from the event log to skip
 * already-completed steps.
 */

import { syncWorkflowExecutionRun, workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { RunAuthorityError } from "@/lib/execution/run-authority"

import { nanoid } from "nanoid"
import Dexie from "dexie"
import { generateTraceId } from "@cognia/logging"
import { getDb } from "@/lib/db/schema"
import { settleRunInvocation } from "@/lib/db/workflow-invocations"
import { cancelRunWaitpoints } from "@/lib/db/workflow-waitpoints"
import { announceRunWaitsEnded } from "./approval-notify"
import { setDeadlineTimer } from "@/lib/utils/long-timer"
import { decisionInOutput } from "@/lib/workflow/editor/node-handles"
import type { WorkflowWaitpoint } from "@cognia/plugin-contract/types/workflow/waitpoint"
import {
  archivedWorkspaceRunMessage,
  findArchivedWorkspace,
  WORKSPACE_ARCHIVED_CODE,
} from "@/lib/workspace/archived-workspace"
import { isAttendedStart, resolveRunOrigin } from "./run-origin"
import { DEFAULT_MAX_CONCURRENCY } from "@cognia/plugin-contract/types/workflow/visual"
import type { PersistRunStateInput } from "@cognia/plugin-contract/types/workflow/visual"
import { validateWorkflow, type ValidatedVisualWorkflow } from "@/lib/workflow/definition/validate"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import type { WorkflowHookRun } from "@cognia/plugin-contract/types/plugin/index"
import { generateWorkflowRunTitle } from "@/lib/workflow/runtime/run-title"
import type {
  VisualWorkflow,
  WorkflowNode,
  WorkflowRunDraftScope,
  WorkflowRunLease,
  WorkflowRunRow,
  WorkflowRunLineage,
  WorkflowRunSecurityContext,
} from "@cognia/plugin-contract/types/workflow/visual"
// Importing the built-ins triggers their registration side effect.
import "@/lib/workflow/nodes/built-ins"
import {
  appendEvent,
  createRunLogger,
  isFormalProductionWorkflowRun,
  type AppendEventInput,
} from "./event-log"
import { releaseRegisteredRunResources } from "./run-resources"
import { declareRunBudget, RunBudgetError } from "@/lib/execution/run-ledger"
import { BUDGET_EXHAUSTED_CODE, type RunBudgetLogData } from "@/lib/workflow/runs/budget-summary"
import { dependencyLockFields } from "@/lib/workflow/versioning/locked-versions"
import {
  CAPABILITY_MISSING_CODE_PREFIX,
  formatPreflightFailures,
  preflightCapabilities,
  preflightDesktopSessions,
  remoteCapabilityUnion,
} from "./capability-preflight"
import { IdempotencyCache } from "./idempotency"
import { createWorkflowGraphIndex, topoSort } from "./topo-sort"
import {
  isRepeatableFailure,
  recordCompletion,
  runStep,
  stepExecutionMetaOf,
  StepOutcomeUnknownError,
  type StepExecution,
} from "./step-executor"
import { endsRun, isBudgetStop, needsHuman, StepRecordError } from "./run-stop"
import { applyNodeRiskGate } from "./risk-gate"
import { TargetNotAuthorizedError } from "./target-authorization"
import { runLoopContainer } from "./loop-container"
import { withStartInputs } from "./start-inputs"
import { completionFollowsEdge, handleNodeFailure, isErrorEdge } from "./node-failure"
import { loadModuleWorkflowNodes } from "@/lib/workflow/nodes/module-nodes"
import { isJoinCancel, JoinCancelError, losingBranchScope } from "./branch-scope"
import { createEdgeFlow } from "./edge-flow"
import { observationsToRepeat, outdatedObservations, type GraphLevel } from "./observations"
import { createJoinWaits, joinTimeoutMs, JoinTimeoutError } from "./join-wait"
import {
  createGraphScope,
  reachableFrom,
  stepsOfFullRun,
} from "@/lib/workflow/definition/graph-scope"
import { describeStepError } from "./step-event-payload"
import { storedKeyResolver } from "./stored-key-resolver"
import { recordMirrorPersistFailure } from "./trigger-registration-health"
import { ackRunCompleted, persistRunState } from "./tauri-bridge"
import { ownRunMark } from "./own-runs"
import {
  isRunLive,
  registerRun,
  unregisterRun,
  WorkflowRunCancelledError,
} from "./run-cancel-registry"
import {
  claimRunLeaseFence,
  getExecutorId,
  isLeaseLostError,
  matchesLeaseFence,
  releaseRunLease,
  startLeaseHeartbeat,
  stopLeaseHeartbeat,
  WorkflowLeaseLostError,
} from "./run-lease"
import { createConcurrencyController } from "./concurrency-controller"
import { recordWorkflowBranchGovernance } from "@/lib/governance/producers/workflow"
import { reportGovernanceProjectionFailure } from "@/lib/db/governance-ledger"
import {
  evaluateWorkflowCapacity,
  WorkflowRunCapacityError,
  WorkflowRunQueueFullError,
} from "./run-admission"
import { drainWorkflowRunQueue, failUnstartedWorkflowRun, isQueuedWorkflowRun } from "./run-queue"
import type {
  RunWorkflowInput,
  RunWorkflowResult,
} from "@cognia/plugin-contract/lib/workflow/runtime/orchestrator"
export type {
  RunWorkflowInput,
  RunWorkflowResult,
} from "@cognia/plugin-contract/lib/workflow/runtime/orchestrator"

/** `error.code` a run fails with when `endsRun(stop)` ended it. */
function runStopCode(stop: unknown): string | undefined {
  if (stop instanceof StepRecordError) return stop.code
  if (!isBudgetStop(stop)) return undefined
  return stop.reason === "budget_exhausted" ? BUDGET_EXHAUSTED_CODE : stop.reason
}

/** Settles each live run's budget declaration, logging what it spent. */
const runBudgetReleases = new Map<string, () => Promise<void>>()

async function releaseRunBudget(runId: string): Promise<void> {
  const release = runBudgetReleases.get(runId)
  runBudgetReleases.delete(runId)
  await release?.().catch(() => undefined)
}

/**
 * Release run-scoped resources, then drop the cancel-registry entry.
 * Resources a module's node family opened (the terminal module's sessions,
 * so a run can never leak a PTY) are released through the releasers those
 * families registered (`./run-resources`), regardless of how the run ended.
 * Cleanup failures are swallowed: they must never mask the run's result.
 */
async function releaseRunResources(
  runId: string,
  leaseFence?: WorkflowRunLease,
  drainWorkflowId?: string
): Promise<void> {
  try {
    const { defaultMcpRuntimeGateway } = await import("@/lib/mcp/runtime-gateway")
    await defaultMcpRuntimeGateway.closeScope(`run:${runId}`)
  } catch {
    // best-effort MCP scope cleanup
  }
  await releaseRegisteredRunResources(runId)
  try {
    // A browser family is multi-step over one page, so its remote session
    // outlives a step. Without this it would outlive the run too.
    const { closeRunBrowserSessions } =
      await import("@/lib/workflow/nodes/browser/session-registry")
    await closeRunBrowserSessions(runId)
  } catch {
    // best-effort cleanup
  }
  await releaseRunBudget(runId)
  // Lease teardown (ADR 0061 P4) — stop renewing, then free the claim so a
  // resume/replay elsewhere isn't blocked for a full TTL. Pass the lease fence
  // when held so a superseded executor can never drop a newer owner's claim.
  stopLeaseHeartbeat(runId)
  if (leaseFence) {
    try {
      await releaseRunLease(runId, leaseFence.ownerId, leaseFence.claimedAt)
    } catch {
      // best-effort — an unreleased lease simply expires
    }
  }
  unregisterRun(runId)
  if (drainWorkflowId) {
    void drainWorkflowRunQueue(drainWorkflowId).catch(() => undefined)
  }
}

/** Error code of a run whose workflow snapshot no longer validates. */
export const INVALID_WORKFLOW_CODE = "workflow_invalid"

/** Error code of a run asked to start at a step it cannot start from. */
export const START_STEP_INVALID_CODE = "start_step_invalid"

/** Terminal run statuses — never re-enter execution for these. */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"])

/** Error code of a run whose executor broke, rather than one of its steps. */
export const RUN_EXECUTOR_ERROR_CODE = "run_executor_error"

/** Lets the entry point end a run its driver threw out of. */
interface RunDriver {
  /** Set once this process drives the run. */
  abandon?: (error: Error) => Promise<RunWorkflowResult>
}

/**
 * Run a workflow to its end, or until it waits.
 *
 * A failure of the engine itself (the run's log refused a write, a module did
 * not load) must not leave a row that says `running` with nobody driving it: it
 * ends the run as failed and frees what it held. When even that cannot be
 * recorded the error is thrown, and the row, without a lease, is taken over by
 * the next resume scan.
 */
export async function runWorkflow(input: RunWorkflowInput): Promise<RunWorkflowResult> {
  const runId = input.runId ?? "run_" + nanoid(12)
  const driver: RunDriver = {}
  try {
    return await driveWorkflowRun({ ...input, runId }, driver)
  } catch (thrown) {
    const error = thrown instanceof Error ? thrown : new Error(String(thrown))
    if (driver.abandon) return driver.abandon(error)
    const detail = { code: RUN_EXECUTOR_ERROR_CODE, message: error.message }
    const failed = await failUnstartedWorkflowRun(runId, detail).catch(() => undefined)
    if (!failed) throw thrown
    void drainWorkflowRunQueue(input.workflow.id).catch(() => undefined)
    return { runId, status: "failed", error: detail }
  }
}

async function driveWorkflowRun(
  input: RunWorkflowInput & { runId: string },
  driver: RunDriver
): Promise<RunWorkflowResult> {
  const { workflow, trigger, runId } = input
  const persistMirror = async (state: PersistRunStateInput): Promise<void> => {
    try {
      await persistRunState(state)
    } catch (error) {
      if (recordMirrorPersistFailure(state.runId, state.workflowId, error)) {
        console.warn(`Workflow ${state.runId} crash-resume mirror is behind`, error)
      }
    }
  }

  const logger = createRunLogger(runId)
  let completionBotProvenance = input.securityContext?.botProvenance
  let completionSecurityContext = input.securityContext
  // The run's formal binding. A re-entered run (crash resume, pending
  // recovery) keeps the binding its row was admitted with even when the
  // caller passes none, so it can never silently degrade to a draft run.
  let executionBinding = input.executionBinding
  // The run's bounds. A re-entered draft run keeps the bounds it started with
  // (see `WorkflowRunRow.draftScope`), so resuming "run this step" never turns
  // into a run of the whole graph.
  let scope: WorkflowRunDraftScope = draftScopeOf(input)

  // Chained triggers (ADR-0081): announce terminal states to any
  // `trigger.workflow.completed` subscription (and the bot dispatch port).
  // Fire-and-forget — a chained run must never block or fail THIS run. Only a
  // FORMAL run (one admitted against an immutable deployment) is a completion
  // of the workflow: draft and editor runs — full previews included — must
  // never start published downstream workflows. Catch sub-runs (internal
  // recovery) and partial runs ("run from here" / "run this step") are
  // suppressed too. Depth cap + self-trigger rejection live in the fanout
  // module.
  const emitCompletionFanout = (
    status: "succeeded" | "failed",
    detail: { output?: unknown; error?: { message: string; nodeId?: string; code?: string } } = {}
  ): void => {
    if (!executionBinding) return
    if (scope.suppressCatch || scope.restrictToStepIds || scope.startStepId) return
    void import("./workflow-completion-fanout")
      .then((m) =>
        m.emitWorkflowCompletedFanout({
          workflow: { id: workflow.id, name: workflow.name },
          runId,
          status,
          ...detail,
          trigger,
          ...(completionBotProvenance ? { botProvenance: completionBotProvenance } : {}),
          ...(completionSecurityContext ? { securityContext: completionSecurityContext } : {}),
        })
      )
      .catch(() => {
        // best-effort — never surfaces into the finished run
      })
  }

  // Which run and attempt a plugin hook event belongs to. The attempt is
  // counted on the run row at admission; until then it is the next one.
  let attempt = 1
  const hookRun = (
    source: WorkflowHookRun["source"] = "native",
    outcome?: WorkflowHookRun["outcome"]
  ): WorkflowHookRun => ({ runId, attempt, source, ...(outcome ? { outcome } : {}) })

  // 1. Validate the workflow.
  const validation = validateWorkflow(workflow)
  if (!validation.ok) {
    const message = `Invalid workflow: ${validation.errors.join("; ")}`
    // A run admitted earlier (a boot replay, a promoted queued run) already
    // has a row, which would otherwise stay active and hold its concurrency
    // slot on every boot. A fresh run has none to fail.
    const failedRow = await failUnstartedWorkflowRun(
      runId,
      {
        code: INVALID_WORKFLOW_CODE,
        message,
      },
      { emitFailureEvent: false }
    )
    if (!failedRow) {
      const existing = await getDb().workflowRuns.get(runId)
      if (existing) {
        // Another writer already settled this run or holds a live lease on it:
        // do not emit a duplicate terminal failure event or fanout (WT-01, WTA-12).
        if (TERMINAL_RUN_STATUSES.has(existing.status)) {
          await ackRunCompleted(runId)
          return {
            runId,
            status: existing.status,
            output: existing.output,
            error: existing.error,
          }
        }
        return { runId, status: existing.status }
      }
    }
    const effectiveBinding = executionBinding ?? failedRow?.executionBinding
    logger.configureTelemetry({
      emitProductTelemetry: isFormalProductionWorkflowRun({
        executionBinding: effectiveBinding,
        draftScope: !effectiveBinding && !isEmptyScope(scope) ? scope : failedRow?.draftScope,
      }),
      startedAt: failedRow?.startedAt ?? Date.now(),
    })
    if (failedRow) {
      await persistMirror({ runId, workflowId: workflow.id, status: "failed" })
      await ackRunCompleted(runId)
      void drainWorkflowRunQueue(workflow.id).catch(() => undefined)
    }
    await logger.runFailed({ message, code: INVALID_WORKFLOW_CODE })
    // Notify plugins that this workflow tried to start but failed validation.
    attempt = ((await getDb().workflowRuns.get(runId))?.attempt ?? 0) + 1
    getPluginEventHooks().dispatchWorkflowStart(workflow.id, workflow.name, hookRun())
    getPluginEventHooks().dispatchWorkflowError(workflow.id, new Error(message), hookRun())
    getPluginEventHooks().dispatchWorkflowComplete(
      workflow.id,
      false,
      undefined,
      hookRun("native", "failed")
    )
    emitCompletionFanout("failed", { error: { message, code: INVALID_WORKFLOW_CODE } })
    return { runId, status: "failed", error: { message, code: INVALID_WORKFLOW_CODE } }
  }
  const validated = validation.workflow as ValidatedVisualWorkflow
  const stepTrigger = withStartInputs(trigger, validated as VisualWorkflow)

  // 2a. Ownership guards (ADR 0061 P4), repeated atomically at admission.
  //   - A terminal row (soft-cancelled from a companion, or already
  //     finished) must never be resurrected by a resume replay: ack the
  //     mirror so Rust stops offering it, and report the terminal state.
  //   - A live lease held by another executor process means the run is
  //     already being driven — back off instead of double-executing.
  const existingRow = await getDb().workflowRuns.get(runId)
  attempt = (existingRow?.attempt ?? 0) + 1
  executionBinding = input.executionBinding ?? existingRow?.executionBinding
  if (!executionBinding && isEmptyScope(scope) && existingRow?.draftScope) {
    scope = existingRow.draftScope
  }
  const triggeredBy = input.triggeredBy ?? existingRow?.triggeredBy
  const traceId = input.traceId ?? existingRow?.traceId ?? generateTraceId()
  const lineage: WorkflowRunLineage = input.lineage ?? existingRow?.lineage ?? { rootRunId: runId }
  const securityContext: WorkflowRunSecurityContext = input.securityContext ??
    existingRow?.securityContext ?? {
      piiEgressRequired:
        executionBinding !== undefined &&
        (trigger.kind === "trigger.connector.inbound" ||
          trigger.kind === "trigger.connector.system"),
      sourceTriggerKind: trigger.kind,
    }
  completionBotProvenance = securityContext.botProvenance
  completionSecurityContext = securityContext
  if (existingRow && TERMINAL_RUN_STATUSES.has(existingRow.status)) {
    await ackRunCompleted(runId)
    return {
      runId,
      status: existingRow.status,
      output: existingRow.output,
      error: existingRow.error,
    }
  }
  if (
    existingRow &&
    (isRunLive(runId) ||
      (existingRow.lease &&
        existingRow.lease.expiresAt > Date.now() &&
        existingRow.lease.ownerId !== getExecutorId()))
  ) {
    return { runId, status: existingRow.status }
  }

  // 2. Persist the WorkflowRunRow up front so the UI can render it as
  // "running" immediately. We freeze the workflow snapshot here. A re-entered
  // run keeps the start time it was admitted with.
  const startedAt = existingRow?.startedAt ?? Date.now()
  logger.configureTelemetry({
    emitProductTelemetry: isFormalProductionWorkflowRun({
      executionBinding,
      draftScope: !executionBinding && !isEmptyScope(scope) ? scope : existingRow?.draftScope,
    }),
    startedAt,
  })
  // Workflow definitions are shared; a run belongs to one workspace and works in
  // one place. A re-entered run keeps those it was admitted with.
  const placed = existingRow?.origin
    ? { origin: existingRow.origin, projectId: existingRow.projectId }
    : await resolveRunOrigin({
        origin: input.origin,
        projectId: existingRow?.projectId ?? input.projectId,
        triggeredBy,
        entrypoint: executionBinding?.entrypoint,
        versionId: executionBinding?.versionId,
        payload: trigger.payload,
      })
  const { origin, projectId } = placed
  // Archived workspaces accept no new background runs (webhooks, issue
  // events, memory triggers, IM/API/bot/schedule triggers). Runs already running
  // finish, with the runs they start; so do runs a person starts.
  const isFreshOrPending = !existingRow || existingRow.status === "pending"
  const startedByNobody = !isAttendedStart(triggeredBy, executionBinding?.entrypoint)
  if (isFreshOrPending && startedByNobody && projectId) {
    const archived = await findArchivedWorkspace([projectId])
    if (archived) {
      const message = archivedWorkspaceRunMessage(archived)
      const failedRow = await failUnstartedWorkflowRun(runId, {
        code: WORKSPACE_ARCHIVED_CODE,
        message,
      })
      if (failedRow) {
        await persistMirror({ runId, workflowId: workflow.id, status: "failed" })
        await ackRunCompleted(runId)
        void drainWorkflowRunQueue(workflow.id).catch(() => undefined)
      }
      return {
        runId,
        status: "failed",
        error: { message, code: WORKSPACE_ARCHIVED_CODE },
      }
    }
  }
  let runRow: WorkflowRunRow = {
    ...(await ownRunMark()),
    id: runId,
    workflowId: workflow.id,
    ...(executionBinding
      ? {
          versionId: executionBinding.versionId,
          deploymentId: executionBinding.deploymentId,
          deploymentRevision: executionBinding.deploymentRevision,
          executionBinding,
          ...dependencyLockFields(executionBinding.dependencyLock),
        }
      : {}),
    traceId,
    lineage,
    securityContext,
    projectId,
    origin,
    status: "running",
    triggerKind: trigger.kind,
    ...(trigger.triggerId ? { triggerId: trigger.triggerId } : {}),
    triggerPayload: trigger.payload,
    triggerBinding: trigger.binding,
    triggerOriginAt: trigger.originAt,
    startedAt,
    workflowSnapshot: validated as VisualWorkflow,
    ...(triggeredBy ? { triggeredBy } : {}),
    ...(!executionBinding && !isEmptyScope(scope) ? { draftScope: scope } : {}),
    // Denormalised indexed column (Dexie v91) so the IM progress-runner can
    // query `.where("triggeredBySource").equals("im")` instead of scanning the
    // whole table. "ui" is the default origin for non-IM/non-API runs.
    triggeredBySource: triggeredBy?.source ?? "ui",
  }
  // Admission and insertion share one write transaction so parallel editor
  // tools cannot all observe the same free slot. Existing pending/resumed rows
  // already own capacity and must not count themselves as new admissions.
  let blockedAdmission: WorkflowRunRow | undefined
  // This admission wrote the run's end: a cancel landed before it started.
  let cancelledAtAdmission = false
  let queuedAtAdmission = false
  try {
    const db = getDb()
    blockedAdmission = await Dexie.ignoreTransaction(() =>
      db.transaction("rw", db.workflowRuns, db.workflowInvocations, async () => {
        const current = await db.workflowRuns.get(runId)
        if (
          current?.cancelRequestedAt !== undefined &&
          !TERMINAL_RUN_STATUSES.has(current.status)
        ) {
          const now = Date.now()
          const cancelled: WorkflowRunRow = {
            ...current,
            status: "cancelled" as const,
            completedAt: now,
          }
          delete cancelled.queuedAt
          delete cancelled.lease
          await db.workflowRuns.put(cancelled)
          await settleRunInvocation(cancelled, now)
          cancelledAtAdmission = true
          return cancelled
        }
        if (
          current &&
          (TERMINAL_RUN_STATUSES.has(current.status) ||
            isRunLive(runId) ||
            (current.lease &&
              current.lease.expiresAt > Date.now() &&
              current.lease.ownerId !== getExecutorId()))
        )
          return current
        if (current && isQueuedWorkflowRun(current)) {
          // A queued row must wait for `promoteNextQueuedRun` to claim a free
          // slot and clear `queuedAt` (WTA-05).
          queuedAtAdmission = true
          return undefined
        }
        if (!current) {
          const capacity = await evaluateWorkflowCapacity(
            workflow.id,
            validated.settings.concurrency,
            validated.settings.overflow
          )
          if (capacity.outcome === "queue") {
            queuedAtAdmission = true
            // Queued draft runs must persist as `pending` + `queuedAt` (and no
            // attempt count yet) so `promoteNextQueuedRun` can discover them
            // and active capacity is not consumed before promotion (WTA-04).
            const queuedRow: WorkflowRunRow = {
              ...runRow,
              status: "pending",
              queuedAt: startedAt,
            }
            delete queuedRow.attempt
            await db.workflowRuns.put(queuedRow)
            return undefined
          }
        }
        // Preserve the durable `attempt` counter here; `claimRunLeaseFence`
        // atomically increments `attempt` and decides `firstStart` when this
        // executor wins the lease, preventing double/zero `run_started` races
        // between concurrent entries (WT-02). The previous lease and the time
        // already spent stay too: the claim books the one into the other.
        const admittedRow: WorkflowRunRow = {
          ...runRow,
          ...(current?.attempt !== undefined ? { attempt: current.attempt } : {}),
          ...(current?.lease ? { lease: current.lease } : {}),
          ...(current?.drivenMs !== undefined ? { drivenMs: current.drivenMs } : {}),
        }
        runRow = admittedRow
        await db.workflowRuns.put(admittedRow)
        return undefined
      })
    )
  } catch (error) {
    if (
      !(error instanceof WorkflowRunCapacityError) &&
      !(error instanceof WorkflowRunQueueFullError)
    ) {
      throw error
    }
    const detail = { code: error.code, message: error.message }
    const failedAt = Date.now()
    const db = getDb()
    const tables = [db.workflowRuns, db.workflowInvocations, db.workflowRunEvents]
    await db.transaction("rw", tables, async () => {
      await db.workflowRuns.put({
        ...runRow,
        status: "failed",
        completedAt: failedAt,
        error: detail,
      })
      await appendEvent({ runId, type: "run_failed", level: "error", payload: detail })
      await settleRunInvocation({ ...runRow, status: "failed" }, failedAt)
    })
    logger.reportOutcome("failed", detail.code)
    getPluginEventHooks().dispatchWorkflowError(workflow.id, error, hookRun())
    getPluginEventHooks().dispatchWorkflowComplete(
      workflow.id,
      false,
      undefined,
      hookRun("native", "failed")
    )
    return { runId, status: "failed", error: detail }
  }
  if (queuedAtAdmission) {
    void drainWorkflowRunQueue(workflow.id).catch(() => undefined)
    input.onPersisted?.(runId)
    return { runId, status: "pending" }
  }
  if (blockedAdmission) {
    if (cancelledAtAdmission) {
      // Cancelled before the executor ever ran: emit formal terminal
      // telemetry without writing synthetic step/run events.
      logger.reportOutcome("cancelled")
      getPluginEventHooks().dispatchWorkflowComplete(
        workflow.id,
        false,
        undefined,
        hookRun("native", "cancelled")
      )
    }
    if (TERMINAL_RUN_STATUSES.has(blockedAdmission.status)) await ackRunCompleted(runId)
    return {
      runId,
      status: blockedAdmission.status,
      output: blockedAdmission.output,
      error: blockedAdmission.error,
    }
  }
  // Canonical authority must exist before a node can perform opaque egress.
  try {
    await syncWorkflowExecutionRun(runRow, [], [])
  } catch (error) {
    if (!(error instanceof RunAuthorityError)) throw error
    const detail = { code: error.reason, message: error.message }
    const failedAt = Date.now()
    const db = getDb()
    const authorityOutcome = await db.transaction(
      "rw",
      [db.workflowRuns, db.workflowInvocations, db.workflowRunEvents],
      async () => {
        const current = await db.workflowRuns.get(runId)
        if (!current) return { kind: "missing" as const }
        if (TERMINAL_RUN_STATUSES.has(current.status)) {
          return { kind: "already-terminal" as const, row: current }
        }
        const isCancelled = current.cancelRequestedAt !== undefined
        const settled: WorkflowRunRow = isCancelled
          ? {
              ...current,
              status: "cancelled",
              completedAt: failedAt,
              output: undefined,
              error: undefined,
            }
          : {
              ...current,
              status: "failed",
              completedAt: failedAt,
              error: detail,
            }
        delete settled.lease
        await db.workflowRuns.put(settled)
        if (!isCancelled)
          await appendEvent({ runId, type: "run_failed", level: "error", payload: detail })
        await settleRunInvocation(settled, failedAt)
        return { kind: isCancelled ? ("cancelled" as const) : ("failed" as const), row: settled }
      }
    )
    if (authorityOutcome.kind === "already-terminal") {
      await ackRunCompleted(runId)
      return {
        runId,
        status: authorityOutcome.row.status,
        output: authorityOutcome.row.output,
        error: authorityOutcome.row.error,
      }
    }
    if (authorityOutcome.kind === "missing") {
      return { runId, status: "running" }
    }
    runRow = authorityOutcome.row
    if (authorityOutcome.kind === "cancelled") {
      logger.reportOutcome("cancelled")
      await persistMirror({ runId, workflowId: workflow.id, status: "cancelled" })
      await ackRunCompleted(runId)
      await releaseRunResources(runId, undefined, workflow.id)
      getPluginEventHooks().dispatchWorkflowComplete(
        workflow.id,
        false,
        undefined,
        hookRun("native", "cancelled")
      )
      return { runId, status: "cancelled" }
    }
    logger.reportOutcome("failed", detail.code)
    await persistMirror({ runId, workflowId: workflow.id, status: "failed" })
    await ackRunCompleted(runId)
    await releaseRunResources(runId, undefined, workflow.id)
    getPluginEventHooks().dispatchWorkflowError(workflow.id, error, hookRun())
    getPluginEventHooks().dispatchWorkflowComplete(
      workflow.id,
      false,
      undefined,
      hookRun("native", "failed")
    )
    emitCompletionFanout("failed", { error: detail })
    return { runId, status: "failed", error: detail }
  }
  // Register before any asynchronous startup work. A cancellation between the
  // admission commit and registration is caught by the durable re-read below.
  const ac = new AbortController()
  // A second entry for the same run may have got this far first. One of them
  // drives it; the other reports what the first is doing.
  if (!registerRun(runId, ac)) return { runId, status: runRow.status }
  /** Cancels the run's time limit. */
  let timeoutHandle: (() => void) | undefined
  const externalAbort = () => {
    // The caller was replaced, not cancelled: its successor waits for this run.
    if (isLeaseLostError(input.signal?.reason)) return
    ac.abort(new WorkflowRunCancelledError("Workflow run aborted"))
  }
  if (input.signal) {
    if (input.signal.aborted) externalAbort()
    else input.signal.addEventListener("abort", externalAbort, { once: true })
  }
  // This executor's own commit turned the run's end into a cancellation; a
  // terminal state another writer recorded reports nothing here.
  let cancelledHere = false
  const leaseFenceRef: { current?: WorkflowRunLease } = {}
  let leaseLost = false
  const finishLeaseLost = async (): Promise<RunWorkflowResult> => {
    timeoutHandle?.()
    if (input.signal) input.signal.removeEventListener("abort", externalAbort)
    await releaseRunResources(runId, leaseFenceRef.current)
    // If the takeover owner already committed a terminal outcome while we were
    // draining, return that authoritative result rather than stale `running` (WTA-12).
    const current = await getDb().workflowRuns.get(runId)
    if (current && TERMINAL_RUN_STATUSES.has(current.status)) {
      return { runId, status: current.status, output: current.output, error: current.error }
    }
    return { runId, status: "running" }
  }
  const finishExistingTerminal = async (row: WorkflowRunRow): Promise<RunWorkflowResult> => {
    timeoutHandle?.()
    if (input.signal) input.signal.removeEventListener("abort", externalAbort)
    if (cancelledHere && row.status === "cancelled") {
      getPluginEventHooks().dispatchWorkflowComplete(
        workflow.id,
        false,
        undefined,
        hookRun("native", "cancelled")
      )
      void import("./workflow-completion-fanout")
        .then((m) => m.tellWorkflowRunEnded(runId, "cancelled"))
        .catch(() => undefined)
    }
    await persistMirror({ runId, workflowId: workflow.id, status: row.status })
    await ackRunCompleted(runId)
    await releaseRunResources(runId, leaseFenceRef.current, workflow.id)
    return { runId, status: row.status, error: row.error, output: row.output }
  }
  /**
   * Commit how the run ended, or that it waits. The row, the event that says so,
   * the invocation and whatever the run still waited for change together: a run
   * can never read as ended in one place and as running in another.
   *
   * `logged: false` leaves the event out for a run nothing ever started.
   */
  const commitOutcome = async (
    candidate: WorkflowRunRow,
    options: { logged?: boolean } = {}
  ): Promise<
    | { outcome: "fenced" }
    | { outcome: "already-terminal"; row: WorkflowRunRow }
    | { outcome: "committed"; row: WorkflowRunRow }
  > => {
    const db = getDb()
    let endedWaits: WorkflowWaitpoint[] = []
    const tables = [
      db.workflowRuns,
      db.workflowInvocations,
      db.workflowRunEvents,
      db.workflowWaitpoints,
    ]
    const committed = await db.transaction("rw", tables, async () => {
      const current = await db.workflowRuns.get(runId)
      if (!current) {
        leaseLost = true
        return { outcome: "fenced" as const }
      }
      if (TERMINAL_RUN_STATUSES.has(current.status)) {
        // Another writer already committed the authoritative terminal outcome
        // (WTA-12). Surface it distinctly so this executor neither emits a
        // duplicate terminal event nor returns stale output.
        return { outcome: "already-terminal" as const, row: current }
      }
      // Atomic lease fence (ADV-01): verify this executor still holds the exact
      // lease generation inside the commit transaction so a stale executor
      // finishing before its next heartbeat cannot commit a terminal status or
      // overwrite the new owner's lease.
      const leaseFence = leaseFenceRef.current
      if (leaseFence && !matchesLeaseFence(current.lease, leaseFence)) {
        leaseLost = true
        return { outcome: "fenced" as const }
      }
      const isCancelled =
        current.cancelRequestedAt !== undefined ||
        ac.signal.reason instanceof WorkflowRunCancelledError
      const now = Date.now()
      const outcome: WorkflowRunRow = isCancelled
        ? {
            ...current,
            ...(candidate.lastCompletedStepId !== undefined
              ? { lastCompletedStepId: candidate.lastCompletedStepId }
              : {}),
            status: "cancelled" as const,
            completedAt: now,
            output: undefined,
            error: undefined,
          }
        : {
            ...current,
            ...(candidate.lastCompletedStepId !== undefined
              ? { lastCompletedStepId: candidate.lastCompletedStepId }
              : {}),
            status: candidate.status,
            completedAt: candidate.completedAt,
            output: candidate.output,
            error: candidate.error,
          }
      if (TERMINAL_RUN_STATUSES.has(outcome.status)) {
        delete outcome.lease
      }
      await db.workflowRuns.put(outcome)
      if (TERMINAL_RUN_STATUSES.has(outcome.status)) {
        if (options.logged !== false) await appendEvent(outcomeEvent(outcome, ac.signal.reason))
        endedWaits = await cancelRunWaitpoints(runId, now)
        await settleRunInvocation(outcome, now)
      }
      return { outcome: "committed" as const, row: outcome }
    })
    if (committed.outcome === "committed" && TERMINAL_RUN_STATUSES.has(committed.row.status)) {
      const { status, error } = committed.row
      if (status === "cancelled") cancelledHere = true
      logger.reportOutcome(status, error?.code)
      await announceRunWaitsEnded(endedWaits)
    }
    return committed
  }
  /** End the run as failed outside of its schedule, and report it like any other failure. */
  const finishFailed = async (
    error: NonNullable<WorkflowRunRow["error"]>,
    cause: Error = new Error(error.message)
  ): Promise<RunWorkflowResult> => {
    const committed = await commitOutcome({
      ...runRow,
      status: "failed",
      completedAt: Date.now(),
      error,
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    if (committed.outcome === "already-terminal" || committed.row.status !== "failed") {
      return finishExistingTerminal(committed.row)
    }
    timeoutHandle?.()
    if (input.signal) input.signal.removeEventListener("abort", externalAbort)
    await persistMirror({ runId, workflowId: workflow.id, status: "failed" })
    getPluginEventHooks().dispatchWorkflowError(workflow.id, cause, hookRun())
    getPluginEventHooks().dispatchWorkflowComplete(
      workflow.id,
      false,
      undefined,
      hookRun("native", "failed")
    )
    emitCompletionFanout("failed", { error })
    await releaseRunResources(runId, leaseFenceRef.current, workflow.id)
    return { runId, status: "failed", error }
  }
  /** Settles once no step of this run is executing any more. */
  let stepsStopped: () => Promise<unknown> = async () => undefined
  driver.abandon = async (error) => {
    ac.abort(error)
    await stepsStopped()
    if (leaseLost) return finishLeaseLost()
    try {
      return await finishFailed({ message: error.message, code: RUN_EXECUTOR_ERROR_CODE }, error)
    } catch {
      // Its end cannot be recorded either. Let go of the run, so that whoever
      // resumes it finds a row nobody holds.
      await releaseRunResources(runId, leaseFenceRef.current, workflow.id)
      throw error
    }
  }
  const admitted = await getDb().workflowRuns.get(runId)
  if (admitted && TERMINAL_RUN_STATUSES.has(admitted.status)) {
    return finishExistingTerminal(admitted)
  }
  input.onPersisted?.(runId)

  // If the caller's signal was already aborted prior to claiming the lease,
  // settle cleanly to `cancelled` without claiming a lease or emitting a bogus
  // `run_started` event (WT-01).
  if (ac.signal.reason instanceof WorkflowRunCancelledError) {
    const committed = await commitOutcome(
      { ...runRow, status: "cancelled", completedAt: Date.now() },
      { logged: false }
    )
    if (committed.outcome === "fenced") return finishLeaseLost()
    return finishExistingTerminal(committed.row)
  }

  // 2a′. Claim the execution lease (ADR 0061 P4). The transaction serialises
  // racing claimants, rejects terminal rows, and atomically increments
  // `attempt` to decide `firstStart` (WT-01, WT-02). Renewed by the heartbeat
  // below, released with the run's resources on every terminal path.
  const claim = await claimRunLeaseFence(runId)
  if (claim.outcome === "terminal") {
    return finishExistingTerminal(claim.row)
  }
  if (claim.outcome !== "claimed") {
    if (input.signal) input.signal.removeEventListener("abort", externalAbort)
    unregisterRun(runId)
    return { runId, status: "running" }
  }
  const leaseFence = claim.lease
  leaseFenceRef.current = leaseFence
  attempt = claim.attempt
  runRow = { ...runRow, attempt }

  await persistMirror({
    runId,
    workflowId: workflow.id,
    status: "running",
    snapshot: validated as VisualWorkflow,
  })
  if (claim.firstStart) {
    await logger.runStarted({ trigger })
  } else {
    await logger.log("info", "Workflow run resumed", { attempt })
  }
  // Plugin host hook: this executor admitted the run and holds its lease, and
  // no step has executed yet. Once per attempt.
  getPluginEventHooks().dispatchWorkflowStart(workflow.id, workflow.name, hookRun())

  // 2b. Capability preflight (ADR 0060): fail the run at t=0 — one structured,
  // recoverable failure — when this runtime lacks a capability some node
  // requires, instead of an executor-internal throw after earlier steps ran
  // with side effects. Re-runs on resume by design (the resuming device must
  // also hold the caps).
  //
  // A run of the whole graph never enters steps no trigger leads to, so what
  // those would need cannot stop it.
  const graphScope = createGraphScope(validated.nodes as WorkflowNode[])
  const topLevelIds = new Set(graphScope.topLevel.map((node) => node.id))
  const workflowGraph = createWorkflowGraphIndex(validated as VisualWorkflow)
  const topLevel: GraphLevel = {
    steps: graphScope.topLevel,
    graph: workflowGraph,
    allNodes: validated.nodes as WorkflowNode[],
  }
  await loadModuleWorkflowNodes()
  const bounded = Boolean(scope.startStepId || scope.restrictToStepIds)
  const fullRunSteps = bounded ? undefined : stepsOfFullRun(validated as VisualWorkflow, graphScope)
  // A workflow may expose multiple trigger roots. An event with an explicit
  // triggerId must activate only that root; without an id, activate all roots
  // of the matching kind for backward compatibility with older producers.
  // When no root matches the event kind, preserve the legacy/manual behavior
  // and do not prune the graph (external callers historically used a cron
  // envelope to run manual-only workflows). A run bounded to part of the graph
  // only considers the triggers inside it: "Run from here" below a cron trigger
  // starts manually, and a manual trigger elsewhere must not empty it.
  const activates = (node: Pick<WorkflowNode, "id" | "type">): boolean =>
    trigger.triggerId ? node.id === trigger.triggerId : node.type === trigger.kind
  const inactiveTriggers = (triggers: readonly WorkflowNode[]): WorkflowNode[] =>
    triggers.some(activates) || (trigger.triggerId && !bounded)
      ? triggers.filter((node) => !activates(node))
      : []
  const triggerNodes = graphScope.topLevel.filter((node) => node.type.startsWith("trigger."))
  // "Run from here": the start step, everything after it, and the observations
  // it uses. What they returned last time must not stand in for running them now.
  const rerunSteps = scope.startStepId
    ? reachableFrom([scope.startStepId], validated.edges)
    : undefined
  const repeatedObservations = rerunSteps
    ? observationsToRepeat(topLevel, rerunSteps, (id) => !rerunSteps.has(id))
    : new Map<string, Set<string>>()
  for (const id of repeatedObservations.keys()) rerunSteps?.add(id)
  // The branch of a trigger that did not start this run needs nothing either.
  const otherTriggers = new Set(inactiveTriggers(triggerNodes).map((node) => node.id))
  const enteredSteps =
    rerunSteps ??
    (fullRunSteps &&
      stepsOfFullRun(
        validated as VisualWorkflow,
        graphScope,
        (root) => !otherTriggers.has(root.id)
      ))
  const outermostStepOf = (nodeId: string): string => {
    const loopId = graphScope.loopOf(nodeId)
    return loopId === undefined ? nodeId : outermostStepOf(loopId)
  }
  const includedSteps = scope.restrictToStepIds
    ? new Set(scope.restrictToStepIds)
    : enteredSteps
      ? new Set(
          validated.nodes
            .filter((node) => enteredSteps.has(outermostStepOf(node.id)))
            .map((node) => node.id)
        )
      : undefined
  const seededSteps = Object.keys(scope.seedOutputs ?? {}).filter((id) => !rerunSteps?.has(id))
  const browserNode = validated.nodes.find(
    (node) =>
      node.type.startsWith("action.browser.") &&
      !node.data.disabled &&
      (!includedSteps || includedSteps.has(node.id)) &&
      !seededSteps.includes(node.id)
  )
  const preflightScope = {
    restrictToNodeIds: includedSteps && [...includedSteps],
    seededNodeIds: seededSteps,
  }
  const preflightFailures = preflightCapabilities(validated, undefined, {
    ...preflightScope,
    // ADR 0061 P3 — requirements satisfiable via a paired device pass here;
    // the mobile proxy executors own run-time reachability failures.
    remoteCapabilities: await remoteCapabilityUnion(
      Date.now(),
      projectId ?? "default",
      !!browserNode
    ),
  })
  if (preflightFailures.length === 0) {
    preflightFailures.push(...(await preflightDesktopSessions(validated, preflightScope)))
  }
  let approvalError: string | undefined
  if (browserNode && !preflightFailures.length && !ac.signal.aborted) {
    const { prepareRunBrowserApproval } =
      await import("@/lib/workflow/nodes/browser/session-registry")
    try {
      await prepareRunBrowserApproval(
        runId,
        // Someone at this device started it, at whichever trigger: a run that
        // names nobody counts only when it is a manual one.
        isFreshOrPending &&
          !startedByNobody &&
          (triggeredBy !== undefined || trigger.kind === "trigger.manual")
      )
    } catch (error) {
      approvalError = error instanceof Error ? error.message : String(error)
      preflightFailures.push({
        nodeId: browserNode.id,
        kind: browserNode.type,
        missing: ["browser"],
      })
    }
  }
  if (preflightFailures.length > 0 && !ac.signal.aborted) {
    const message = approvalError ?? formatPreflightFailures(preflightFailures)
    const code = CAPABILITY_MISSING_CODE_PREFIX + preflightFailures[0].missing[0]
    return finishFailed({ message, nodeId: preflightFailures[0].nodeId, code })
  }

  // 3. Start the cancellation heartbeat and idempotency machinery.
  // Lease heartbeat (ADR 0061 P4): keeps the claim fresh and observes
  // cross-executor cancel requests (`cancelRequestedAt` stamped by a
  // surface whose local abort couldn't reach this process).
  // A lost lease means another executor took the run over (this one stalled
  // past the TTL): stop driving it at once and leave its row to the new owner.
  startLeaseHeartbeat(runId, {
    ownerId: leaseFence.ownerId,
    claimedAt: leaseFence.claimedAt,
    onCancelRequested: () =>
      ac.abort(new WorkflowRunCancelledError("Workflow run cancelled by another device")),
    onLeaseLost: () => {
      leaseLost = true
      ac.abort(new WorkflowLeaseLostError("Workflow run lease was taken over by another executor"))
    },
  })
  // Time limit for the whole run. Step-level timeouts already exist; this
  // guards against scenarios where many short steps + retries collectively
  // run past the user's expectation. Set to 0 to disable. A resumed run has
  // what earlier attempts left of it, not a fresh limit.
  const wallClockTimeoutMs =
    typeof validated.settings.timeoutMs === "number" && validated.settings.timeoutMs > 0
      ? validated.settings.timeoutMs
      : 0
  let wallClockExpired = false
  if (wallClockTimeoutMs > 0) {
    const expire = () => {
      wallClockExpired = true
      ac.abort(new Error(`Workflow run exceeded ${wallClockTimeoutMs}ms wall-clock timeout`))
    }
    const remainingMs = wallClockTimeoutMs - claim.drivenMs
    if (remainingMs > 0) timeoutHandle = setDeadlineTimer(Date.now() + remainingMs, expire)
    else expire()
  }
  const cache = await IdempotencyCache.hydrate(runId)
  // Pre-seed reused outputs so their steps cache-hit instead of re-executing,
  // and leave the way they did when they ran.
  const reusedSteps = new Set<string>()
  for (const [id, output] of Object.entries(scope.seedOutputs ?? {})) {
    const node = workflowGraph.nodeById.get(id)
    if (!node || rerunSteps?.has(id)) continue
    reusedSteps.add(id)
    if (cache.has(id)) continue
    const decision = decisionInOutput({ kind: node.type, params: node.data.params }, output)
    cache.set(id, output, { decision })
    await logger.stepReused(id, { output, ...(decision !== undefined ? { decision } : {}) })
  }
  const secretResolver = input.secretResolver ?? storedKeyResolver

  // Dynamic concurrency cap (ADR-0022 §3.7). `validated.settings` always
  // carries maxConcurrency (zod backfills DEFAULT_MAX_CONCURRENCY); the `??`
  // is defense-in-depth for callers injecting hand-built snapshots in tests.
  const concurrency =
    input.concurrency ??
    createConcurrencyController(validated.settings.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)

  // Run budget (ADR-0254 §6, as ADR-0243 3B amends it): `maxCostUsd` is
  // declared on the run tree's ledger. Every model call a step makes reserves
  // there before it starts and settles on what it reports, so a sub-workflow
  // draws on what its parent has left, a resumed run keeps what it spent and
  // a manual retry starts a fresh budget. A spent budget fails the run.
  const maxCostUsd = validated.settings.maxCostUsd
  if (maxCostUsd !== undefined) {
    const release = await declareRunBudget(
      workflowExecutionRunId(runId),
      { costUsd: maxCostUsd },
      { fresh: lineage.retryOfRunId !== undefined, signal: ac.signal }
    ).catch((error: unknown) => {
      if (!(error instanceof RunBudgetError)) throw error
      ac.abort(error)
      return undefined
    })
    if (release)
      runBudgetReleases.set(runId, async () => {
        const spentUsd = (await release())?.costUsd
        if (spentUsd === undefined) return
        const data: RunBudgetLogData = { budget: "spent", limitUsd: maxCostUsd, spentUsd }
        await logger.log("info", "Run budget settled", data)
      })
  }

  // Steps in a loop's body belong to the loop runtime and annotations never
  // run; neither is ever scheduled here.

  // 4. Topo-sort. If sort throws (cycles snuck past validation), fail loudly.
  let order: string[]
  let backEdgeIds: Set<string>
  try {
    const sortResult = topoSort(validated as VisualWorkflow, workflowGraph)
    order = sortResult.order.filter((id) => topLevelIds.has(id))
    backEdgeIds = new Set(sortResult.backEdges.map((e) => e.id))
  } catch (err) {
    const cause = err instanceof Error ? err : new Error(String(err))
    return finishFailed({ message: cause.message }, cause)
  }

  // 5. Schedule.
  const skipped = new Set<string>()
  const completed = new Set<string>()
  const stepOutputs = new Map<string, unknown>()
  const retryPolicy = validated.settings.retryDefaults
  let executedStepIndex = -1
  let firstFailure: { stepId: string; err: unknown; code?: string } | undefined
  const orderIndex = new Map(order.map((stepId, index) => [stepId, index] as const))
  const pendingSkipLogs = new Map<string, string>()
  const markSkipped = (
    stepId: string,
    reason = "Skipped due to upstream branch decision or disabled flag"
  ): boolean => {
    if (completed.has(stepId) || skipped.has(stepId)) return false
    skipped.add(stepId)
    // The log already says what stood in for a step that reused a result.
    if (!reusedSteps.has(stepId)) pendingSkipLogs.set(stepId, reason)
    return true
  }

  // Forward-edge dependency map for cheap ready checks (top-level only —
  // body-internal edges are the loop runtime's concern).
  const topLevelForwardEdges = validated.edges.filter(
    (e) => !backEdgeIds.has(e.id) && topLevelIds.has(e.source) && topLevelIds.has(e.target)
  )
  const edgeFlow = createEdgeFlow(
    createWorkflowGraphIndex({ nodes: validated.nodes, edges: topLevelForwardEdges }),
    skipped,
    markSkipped
  )
  const stepDeps = new Map<string, Set<string>>()
  for (const id of topLevelIds) stepDeps.set(id, new Set())
  for (const edge of topLevelForwardEdges) {
    stepDeps.get(edge.target)?.add(edge.source)
  }
  // The steps between a repeated observation and the one that uses it may be
  // left out of this run, so no connection makes the user wait for it.
  for (const [observation, users] of repeatedObservations) {
    for (const user of users) stepDeps.get(user)?.add(observation)
  }

  // flow.join fan-in policy. "any"/"race" joins become ready on their
  // FIRST completed dependency; "race" additionally cancels the losing
  // branches. TOP-LEVEL joins only — a join inside a loop body falls back to
  // "all" (the loop runtime has its own readiness; documented limitation).
  const joinPolicyOf = (stepId: string): "any" | "race" | null => {
    const n = workflowGraph.nodeById.get(stepId)
    if (!n || n.type !== "flow.join" || n.data.disabled || !topLevelIds.has(stepId)) return null
    const policy = (n.data.params as { joinPolicy?: unknown }).joinPolicy
    return policy === "any" || policy === "race" ? policy : null
  }

  // Per-step abort controllers (children of the run-level `ac`) so a race
  // join can cancel ONLY the losing branches without touching siblings.
  const stepControllers = new Map<string, AbortController>()

  // `action.approval.request` nodes this run executed and a human approved.
  // The risk gate trusts an upstream approval only when it is in here.
  const approvedApprovals = new Set<string>()

  // "Run from here": skip everything outside the subgraph rooted at the start
  // step before stepping. Skipped steps emit `stepSkipped` events as usual.
  if (scope.startStepId && rerunSteps) {
    if (!topLevelIds.has(scope.startStepId)) {
      const loopId = graphScope.loopOf(scope.startStepId)
      return finishFailed({
        message: loopId
          ? `Step ${scope.startStepId} runs once per item of loop ${loopId}; start from the loop`
          : `startStepId ${scope.startStepId} not present in workflow`,
        code: START_STEP_INVALID_CODE,
      })
    }
    for (const stepId of order) {
      if (!rerunSteps.has(stepId)) markSkipped(stepId)
    }
  }

  // "Run this step" — bound the run to an explicit allow-list (target node +
  // its ancestors). Everything else is skipped before stepping.
  if (scope.restrictToStepIds) {
    const keep = new Set(scope.restrictToStepIds)
    for (const stepId of order) {
      if (!keep.has(stepId)) markSkipped(stepId)
    }
  }

  const inactiveTriggerIds = inactiveTriggers(
    triggerNodes.filter((node) => !skipped.has(node.id))
  ).map((node) => node.id)
  for (const id of inactiveTriggerIds) markSkipped(id)
  edgeFlow.leave(inactiveTriggerIds)

  // Steps no trigger leads to never run, as the editor says of them. Neither
  // does a catch path: the failure phase starts it on its own.
  if (fullRunSteps) {
    const outside = order.filter((stepId) => !fullRunSteps.has(stepId))
    for (const id of outside) markSkipped(id, "No trigger leads to this step")
    edgeFlow.leave(outside)
  }

  // A race a resumed run had already decided stays decided: skip what its losing
  // branches never completed BEFORE scheduling, instead of starting it again.
  // The winner is the arrived branch whose completion was recorded first.
  for (const joinId of order) {
    if (joinPolicyOf(joinId) !== "race" || skipped.has(joinId)) continue
    const winner = edgeFlow
      .incoming(joinId)
      .filter((edge) => {
        const source = workflowGraph.nodeById.get(edge.source)
        return (
          source !== undefined &&
          !skipped.has(edge.source) &&
          cache.has(edge.source) &&
          completionFollowsEdge(source, edge, cache.routing(edge.source) ?? {})
        )
      })
      .map((edge) => edge.source)
      .sort((a, b) => cache.completionOrder(a)! - cache.completionOrder(b)!)[0]
    if (!winner) continue
    for (const loser of stepDeps.get(joinId) ?? []) {
      if (loser === winner) continue
      const cancelled = [...losingBranchScope(topLevelForwardEdges, joinId, winner, loser)].filter(
        (id) => !cache.has(id)
      )
      for (const id of cancelled) markSkipped(id)
      edgeFlow.leave(cancelled)
    }
  }

  // What a resumed run saw before it stopped may be gone: look again before a
  // remaining step uses it.
  for (const id of outdatedObservations(topLevel, cache, skipped)) cache.forget(id)

  // Flush only newly-skipped steps. Sorting the small dirty set by topological
  // position preserves deterministic logs, while Promise.all lets the event
  // writer coalesce the batch into one IndexedDB bulkPut.
  const flushNewSkipLogs = async (): Promise<void> => {
    if (pendingSkipLogs.size === 0) return
    const batch = [...pendingSkipLogs.entries()].sort(
      ([left], [right]) => (orderIndex.get(left) ?? 0) - (orderIndex.get(right) ?? 0)
    )
    pendingSkipLogs.clear()
    await Promise.all(batch.map(([stepId, reason]) => logger.stepSkipped(stepId, reason)))
  }
  await flushNewSkipLogs()

  const inflight = new Map<string, Promise<void>>()
  const joinWaits = createJoinWaits()

  /** The step whose completion led the run into `stepId`, if one has. */
  const arrivedAt = (stepId: string): string | undefined =>
    edgeFlow.incoming(stepId).find((edge) => completed.has(edge.source) && edgeFlow.isLive(edge))
      ?.source

  const isReady = (stepId: string): boolean => {
    if (completed.has(stepId) || skipped.has(stepId)) return false
    if (inflight.has(stepId)) return false
    if (firstFailure) return false
    const deps = stepDeps.get(stepId)
    if (!deps) return false
    // "any"/"race" joins proceed on their FIRST arriving branch — late
    // arrivals drain (any) or get cancelled (race) afterwards.
    if (joinPolicyOf(stepId) && arrivedAt(stepId) !== undefined) return true
    if (joinWaits.expired(stepId)) return true
    for (const dep of deps) {
      if (!completed.has(dep) && !skipped.has(dep)) return false
    }
    return true
  }

  /** Start the clock of every waiting join a branch has reached. */
  const timedJoins = order.filter(
    (stepId) => joinTimeoutMs(workflowGraph.nodeById.get(stepId)) > 0 && !joinPolicyOf(stepId)
  )
  const startJoinWaits = (): void => {
    for (const stepId of timedJoins) {
      if (completed.has(stepId) || skipped.has(stepId) || arrivedAt(stepId) === undefined) continue
      joinWaits.start(stepId, joinTimeoutMs(workflowGraph.nodeById.get(stepId)))
    }
  }

  /**
   * The first branch to reach a race join decides it: from that moment abort the
   * in-flight steps and pre-skip the pending steps of every other branch.
   * Waiting for the join itself to run would let a free slot start a losing
   * step first. Cancelled steps land as `step_skipped` (see the JoinCancel
   * mapping in the catch below) and never write the idempotency cache.
   */
  const decidedRaces = new Set<string>()
  const decideRaces = (winner: string): void => {
    for (const edge of edgeFlow.outgoing(winner)) {
      const joinId = edge.target
      if (joinPolicyOf(joinId) !== "race" || !edgeFlow.isLive(edge)) continue
      if (skipped.has(joinId) || decidedRaces.has(joinId)) continue
      decidedRaces.add(joinId)
      for (const loser of stepDeps.get(joinId) ?? []) {
        if (loser === winner || completed.has(loser)) continue
        const cancelled = [
          ...losingBranchScope(topLevelForwardEdges, joinId, winner, loser),
        ].filter((id) => !completed.has(id))
        for (const id of cancelled) {
          markSkipped(id)
          stepControllers.get(id)?.abort(new JoinCancelError(joinId))
        }
        edgeFlow.leave(cancelled)
      }
    }
  }

  const scheduleOne = (stepId: string): Promise<void> => {
    const node = workflowGraph.nodeById.get(stepId)
    if (!node) {
      completed.add(stepId)
      return Promise.resolve()
    }
    if (node.data.disabled) {
      // A disabled node must not block the steps other nodes still feed.
      markSkipped(stepId, "Node is disabled")
      edgeFlow.leave([stepId])
      return Promise.resolve()
    }

    // Gather upstream outputs.
    const upstreamMap: Record<string, unknown> = {}
    for (const edge of workflowGraph.incomingEdgesByNode.get(stepId) ?? []) {
      const sourceId = edge.source
      // A skipped source still feeds downstream when its value is available in
      // the idempotency cache — i.e. it was explicitly seeded ("re-run from
      // this step" reuses the prior run's upstream outputs) or already computed
      // on a resume. Branch / disabled skips never populate the cache, so they
      // still collapse to `undefined` here, preserving "run from here" semantics.
      if (skipped.has(sourceId) && !cache.has(sourceId)) continue
      // A route not taken brings nothing along, though its step completed.
      if (edgeFlow.isAbandoned(edge)) continue
      if (stepOutputs.has(sourceId)) {
        upstreamMap[sourceId] = stepOutputs.get(sourceId)
      } else if (cache.has(sourceId)) {
        upstreamMap[sourceId] = cache.get(sourceId)
      }
    }

    // Global `$nodes['id']` scope, which `$node` also reads for ancestors that
    // are not direct predecessors: everything completed so far (fresh this run
    // OR hydrated from the resume cache), plus skipped steps with a seeded
    // output, as in the upstream map above. Best-effort: nodes not yet
    // completed simply resolve to undefined in expressions.
    const nodesScope: Record<string, unknown> = {}
    for (const id of [...completed, ...skipped]) {
      if (skipped.has(id) && !cache.has(id)) continue
      if (stepOutputs.has(id)) nodesScope[id] = stepOutputs.get(id)
      else if (cache.has(id)) nodesScope[id] = cache.get(id)
    }

    // Child abort controller — follows the run-level signal AND can be
    // aborted individually by a race join cancelling this branch.
    const stepAc = new AbortController()
    const onRunAbort = () => stepAc.abort(ac.signal.reason ?? new Error("Workflow run aborted"))
    if (ac.signal.aborted) onRunAbort()
    else ac.signal.addEventListener("abort", onRunAbort, { once: true })
    stepControllers.set(stepId, stepAc)

    return (async () => {
      try {
        // A step a resume restores from the run's record reports `replay`.
        getPluginEventHooks().dispatchWorkflowNodeStart(
          workflow.id,
          node.id,
          node.type,
          hookRun(cache.has(stepId) ? "replay" : "native")
        )
        // ── Pre-step risk gate (ADR-0070) ──
        // Ask a human before a risky node runs, unless the workflow already asks
        // one upstream. Low-risk nodes and non-gated workflows return
        // immediately; a rejection (or any headless risky node) throws and lands
        // on the normal step-failure path, so the run fails with a real reason
        // instead of hanging.
        // A step that already completed (resume) is replayed, never re-asked.
        if (!cache.has(stepId)) {
          await applyNodeRiskGate({
            workflow: validated as VisualWorkflow,
            node,
            runId,
            attended: origin.attended,
            ...(triggeredBy ? { triggeredBy } : {}),
            approvedApprovalIds: approvedApprovals,
            signal: stepAc.signal,
          })
        }
        const missing = [...(stepDeps.get(stepId) ?? [])].filter(
          (dep) => !completed.has(dep) && !skipped.has(dep)
        )
        if (joinWaits.expired(stepId) && missing.length > 0) {
          const error = new JoinTimeoutError(stepId, joinTimeoutMs(node), missing)
          await logger.stepFailed(stepId, { ...describeStepError(error), retryable: false })
          throw error
        }
        // Loop containers run their body subgraph through
        // the loop runtime; everything else goes through the plain step path.
        const result: StepExecution =
          node.type === "flow.loop"
            ? await runLoopContainer({
                workflow: validated as VisualWorkflow,
                node,
                trigger: stepTrigger,
                upstream: upstreamMap,
                inputs: upstreamMap,
                nodesOutputs: nodesScope,
                runId,
                signal: stepAc.signal,
                cache,
                retryPolicy,
                secretResolver,
                logger,
                honorPinData: scope.honorPinData,
                traceId,
                lineage,
                securityContext,
                origin,
                ...(projectId ? { projectId } : {}),
                ...(executionBinding ? { executionBinding } : {}),
                ...(triggeredBy ? { triggeredBy } : {}),
                approvedApprovalIds: approvedApprovals,
                hookRun: { runId, attempt },
              })
            : await runStep({
                workflow: validated as VisualWorkflow,
                node,
                trigger: stepTrigger,
                upstream: upstreamMap,
                nodesOutputs: nodesScope,
                runId,
                signal: stepAc.signal,
                cache,
                retryPolicy,
                secretResolver,
                logger,
                honorPinData: scope.honorPinData,
                traceId,
                lineage,
                securityContext,
                origin,
                ...(projectId ? { projectId } : {}),
                ...(executionBinding ? { executionBinding } : {}),
              })
        // A halted step was handled by dropping it: it has no output to pass on.
        if (result.route !== "halt") stepOutputs.set(stepId, result.output)
        completed.add(stepId)
        // A join-cancel may have raced this step's own completion — keep the
        // completed/skipped sets disjoint so progress counting stays exact.
        skipped.delete(stepId)
        // An approval node only gates its descendants when THIS run approved
        // it; a rejected, timed-out or never-executed approval gates nothing.
        if (node.type === "action.approval.request" && isApprovedDecision(result.decision)) {
          approvedApprovals.add(stepId)
        }
        // Skip the edges this completion does not follow before anything below
        // awaits: the step already counts as completed, so another step
        // settling meanwhile would schedule the branches not taken.
        edgeFlow.complete(node, result)
        decideRaces(stepId)
        runRow = { ...runRow, lastCompletedStepId: stepId }
        await persistMirror({
          runId,
          workflowId: workflow.id,
          status: "running",
          lastStepId: stepId,
        })
        // Plugin host hook: a step has completed. `executedStepIndex` counts
        // executed (non-skipped) steps so plugins see a monotonically
        // increasing 0-based counter even when branches skip nodes.
        executedStepIndex += 1
        const stepRun = hookRun(result.fromCache ? "replay" : "native")
        getPluginEventHooks().dispatchWorkflowStepComplete(
          workflow.id,
          executedStepIndex,
          result.output,
          stepRun
        )
        getPluginEventHooks().dispatchWorkflowNodeComplete(
          workflow.id,
          node.id,
          node.type,
          result.output,
          stepRun
        )

        if (result.decision !== undefined) {
          // A replayed decision was already recorded when it was first made.
          if (result.fromCache) return
          const outgoingEdges = edgeFlow.outgoing(stepId)
          const chosenEdgeIds = outgoingEdges
            .filter((edge) => !edgeFlow.isAbandoned(edge))
            .map((edge) => edge.id)
          const reasonCode =
            node.type === "flow.branch" || node.type === "flow.switch"
              ? "condition-evaluated"
              : "node-decision"
          const governanceInput = {
            workflowId: workflow.id,
            workflowVersionId: runRow.versionId,
            runId,
            stepId,
            traceId,
            attempt: 1,
            chosenRouteKeys: chosenEdgeIds,
            availableRouteKeys: outgoingEdges.map((edge) => edge.id),
            policySnapshot: {
              nodeType: node.type,
              nodeTypeVersion: node.typeVersion,
              params: node.data.params,
            },
            evaluationSnapshot: {
              decision: result.decision,
              output: result.output,
            },
            reasonCode,
            rationale: `${node.type}@${node.typeVersion} selected ${chosenEdgeIds.length} of ${outgoingEdges.length} routes after evaluating its frozen policy.`,
            decidedAt: Date.now(),
            projectId,
          }
          try {
            await recordWorkflowBranchGovernance(governanceInput)
          } catch (error) {
            await reportGovernanceProjectionFailure(
              {
                producer: "workflow-branch",
                operation: "record",
                subjectRef: {
                  namespace: "cognia",
                  type: "workflow-step",
                  id: `${runId}:${stepId}`,
                  ...(projectId ? { scope: { projectId } } : {}),
                },
                occurredAt: governanceInput.decidedAt,
                correlation: { runId, workflowId: workflow.id, stepId },
              },
              error
            )
          }
        }
      } catch (err) {
        // Race-join cancellation is NOT a failure: map to skipped, never
        // cache, never set firstFailure. (`skipped` already contains the id —
        // cancelLosingBranches adds it before aborting — but keep this
        // idempotent in case the abort raced the step's own completion.)
        if (isJoinCancel(stepAc.signal.reason) || isJoinCancel(err)) {
          markSkipped(stepId)
          return
        }
        const errorObj = err instanceof Error ? err : new Error(String(err))
        // The failure is the run's: the ledger refused more spending, a person
        // has to decide, or the log would not take a result. No error policy
        // may turn it into a handled failure, and nothing more may start.
        const runStop = endsRun(err) ? errorObj : ac.signal.reason
        if (endsRun(runStop)) {
          if (!firstFailure) firstFailure = { stepId, err: runStop, code: runStopCode(runStop) }
          ac.abort(runStop)
          return
        }
        getPluginEventHooks().dispatchWorkflowNodeError(workflow.id, stepId, errorObj, hookRun())
        // The run was stopped, and this step with it. That is no failure of
        // the step, so its error handling must not turn it into a result.
        if (ac.signal.aborted) {
          if (wallClockExpired && !firstFailure) firstFailure = { stepId, err: errorObj }
          return
        }

        // Handled failures emit a `step_completed` with the substituted
        // output AFTER the recorded `step_failed`: the data view shows what
        // downstream actually consumed, and the run summary derives the
        // "succeeded with handled failure" warning state from the pair.
        const handled = handleNodeFailure(node, errorObj, {
          errorPolicy: validated.settings.errorPolicy,
          hasErrorEdge: edgeFlow.outgoing(stepId).some(isErrorEdge),
        })
        if (handled) {
          const { output, routing } = handled
          if (routing.route !== "halt") stepOutputs.set(stepId, output)
          cache.set(stepId, output, routing)
          completed.add(stepId)
          edgeFlow.complete(node, routing)
          decideRaces(stepId)
          // The route is written WITH the completion: a resume replays it
          // instead of re-executing the failed step or both paths. The handled
          // output belongs to the execution instance that failed.
          await recordCompletion(node, () =>
            logger.stepCompleted(stepId, output, stepExecutionMetaOf(errorObj), routing)
          )
          return
        }

        // errorPolicy: "stop" (default) — abort the whole run so concurrent
        // siblings observing ac.signal cancel early. Subsequent throws after
        // firstFailure are ignored.
        if (!firstFailure)
          firstFailure = {
            stepId,
            err,
            ...(err instanceof TargetNotAuthorizedError || err instanceof StepOutcomeUnknownError
              ? { code: err.code }
              : {}),
          }
        ac.abort(errorObj)
      } finally {
        ac.signal.removeEventListener("abort", onRunAbort)
        stepControllers.delete(stepId)
      }
    })()
  }

  stepsStopped = () => Promise.allSettled(inflight.values())

  // Main scheduling loop. Continue while there is more work and no failure.
  while (completed.size + skipped.size < topLevelIds.size) {
    if (firstFailure) break
    // Stopped: start nothing more, and let the drain below settle what runs.
    if (ac.signal.aborted) break

    startJoinWaits()
    let scheduledThisTick = 0
    for (const stepId of order) {
      // A join that gave up only reports it, which needs no slot.
      if (inflight.size >= concurrency.get() && !joinWaits.expired(stepId)) continue
      if (!isReady(stepId)) continue
      const promise = scheduleOne(stepId).finally(() => {
        inflight.delete(stepId)
      })
      inflight.set(stepId, promise)
      scheduledThisTick += 1
    }

    if (inflight.size === 0) {
      // Nothing scheduled and nothing in flight while work remains means the
      // execution graph is stalled — UNLESS a gate temporarily holds
      // concurrency at 0 with ready work waiting for approval or abort.
      if (scheduledThisTick === 0) {
        if (
          concurrency.isHeld?.() === true &&
          concurrency.get() === 0 &&
          !ac.signal.aborted &&
          order.some(isReady)
        ) {
          await new Promise<void>((resolve) => {
            let unsub: () => void = () => {}
            const finish = () => {
              unsub()
              ac.signal.removeEventListener("abort", finish)
              resolve()
            }
            unsub = concurrency.subscribe(() => {
              if (!concurrency.isHeld?.() || concurrency.get() > 0) finish()
            })
            if (!concurrency.isHeld?.() || concurrency.get() > 0 || ac.signal.aborted) {
              finish()
              return
            }
            ac.signal.addEventListener("abort", finish, { once: true })
          })
          continue
        }
        const pendingStepIds = order.filter(
          (stepId) => !completed.has(stepId) && !skipped.has(stepId)
        )
        const stepId = pendingStepIds[0] ?? order[0] ?? "unknown"
        firstFailure = {
          stepId,
          err: new Error(
            `Workflow orchestration stalled with unresolved steps: ${pendingStepIds.join(", ")}`
          ),
          code: "orchestration_stalled",
        }
        break
      }
      // Disabled-only schedule that resolved synchronously without awaiting —
      // loop again to pick up newly-skipped descendants.
      await flushNewSkipLogs()
      continue
    }

    await Promise.race([...inflight.values(), joinWaits.nextExpiry()])
    await flushNewSkipLogs()
  }
  joinWaits.dispose()

  // Drain any still-pending tasks so we don't leak unresolved promises.
  await stepsStopped()

  // Fenced: the run belongs to the executor that took the lease. Writing a
  // terminal status, firing completion fan-out or running catch handlers here
  // would overwrite its progress, so release only this process's resources
  // and report the run as still running (elsewhere).
  if (leaseLost) {
    return finishLeaseLost()
  }
  await flushNewSkipLogs()

  if (ac.signal.reason instanceof WorkflowRunCancelledError && !wallClockExpired) {
    const committed = await commitOutcome({
      ...runRow,
      status: "cancelled",
      completedAt: Date.now(),
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    return finishExistingTerminal(committed.row)
  }

  // The ledger refused the run's own declaration, or a step it stopped
  // aborted the run before reporting: the run fails either way.
  const runStop: unknown = endsRun(ac.signal.reason) ? ac.signal.reason : undefined
  if (runStop && !firstFailure) {
    const pendingStepId = order.find((stepId) => !completed.has(stepId) && !skipped.has(stepId))
    firstFailure = {
      stepId: pendingStepId ?? "unknown",
      err: runStop,
      code: runStopCode(runStop),
    }
  }

  // Time ran out between two steps: none was running to report it.
  if (wallClockExpired && !firstFailure) {
    const pendingStepId = order.find((stepId) => !completed.has(stepId) && !skipped.has(stepId))
    if (pendingStepId) firstFailure = { stepId: pendingStepId, err: ac.signal.reason }
  }

  if (firstFailure) {
    timeoutHandle?.()
    const { stepId, err, code } = firstFailure
    if (needsHuman(err)) {
      const error = { message: err.message, nodeId: stepId, code: "needs_human" }
      // Nothing drives the run once it waits: a cancel from here on settles the
      // row itself instead of asking this executor to.
      unregisterRun(runId)
      const committed = await commitOutcome({ ...runRow, status: "waiting", error })
      if (committed.outcome === "fenced") return finishLeaseLost()
      runRow = committed.row
      if (runRow.status !== "waiting") return finishExistingTerminal(runRow)
      await logger.log("warn", "Workflow run requires input", error, stepId)
      await persistMirror({
        runId,
        workflowId: workflow.id,
        status: "waiting",
        lastStepId: stepId,
      })
      if (input.signal) input.signal.removeEventListener("abort", externalAbort)
      await releaseRunResources(runId, leaseFence)
      return { runId, status: "waiting", error }
    }
    const baseMessage = err instanceof Error ? err.message : String(err)
    // The wall clock only names the failure when it stopped the run.
    const timedOut = wallClockExpired && !runStop
    const message = timedOut
      ? `Wall-clock timeout (${wallClockTimeoutMs}ms) exceeded — aborted at ${stepId}`
      : baseMessage
    // `RunStatus` does not (yet) carry a dedicated "timed_out" variant — we
    // surface the wall-clock expiry through `error.code` so consumers can
    // discriminate without parsing the message string.
    const errorCode = timedOut ? "timeout" : code
    // The steps cut short by the clock were stopped halfway through their work.
    const repeatable = !timedOut && isRepeatableFailure(err)
    const runError = {
      message,
      nodeId: stepId,
      code: errorCode,
      ...(repeatable ? {} : { retryable: false }),
    }
    const committed = await commitOutcome({
      ...runRow,
      status: "failed",
      completedAt: Date.now(),
      error: runError,
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    runRow = committed.row
    if (committed.outcome === "already-terminal" || runRow.status !== "failed") {
      return finishExistingTerminal(runRow)
    }
    // Small-model "work content" title for this run — fire-and-forget. A failed
    // run still describes real work, so it gets a title too.
    void generateWorkflowRunTitle(runId)
    await persistMirror({
      runId,
      workflowId: workflow.id,
      status: "failed",
      lastStepId: stepId,
    })
    // Plugin host hook: workflow failed. Fire both onWorkflowError
    // (error variant) and onWorkflowComplete with success=false so
    // plugins that listen to either get the same signal.
    const failureError = err instanceof Error ? err : new Error(message)
    getPluginEventHooks().dispatchWorkflowError(workflow.id, failureError, hookRun())
    getPluginEventHooks().dispatchWorkflowComplete(
      workflow.id,
      false,
      undefined,
      hookRun("native", "failed")
    )

    // Terminal-failure safety net. Skipped when this IS a catch sub-run
    // (`suppressCatch`) so a failing recovery path can't recurse. Best-effort:
    // a thrown handler must never mask the original failure or leak the run.
    if (!scope.suppressCatch) {
      const onFailure = validated.settings.onFailure
      const runCatch = onFailure?.runCatchNodes !== false
      try {
        const { runCatchHandlers, findCatchNodes } = await import("./failure-handler")
        if (runCatch && findCatchNodes(validated as VisualWorkflow).length > 0) {
          await runCatchHandlers({
            workflow: validated as VisualWorkflow,
            error: { stepId, message, code: errorCode },
            secretResolver: input.secretResolver,
            signal: input.signal,
            origin,
            ...(projectId ? { projectId } : {}),
          })
        }
      } catch {
        // recovery path failed — original failure already recorded
      }
      if (onFailure?.notify) {
        await logger.log(
          "error",
          "Workflow run failed",
          { notify: true, error: message, nodeId: stepId, code: errorCode },
          stepId
        )
      }
    }

    emitCompletionFanout("failed", { error: { message, nodeId: stepId, code: errorCode } })
    await releaseRunResources(runId, leaseFence, workflow.id)
    return { runId, status: "failed", error: runError }
  }

  timeoutHandle?.()

  // 6. Wrap up. The "output" of a run is the output of its terminal node(s).
  const terminalIds = order.filter(
    (id) =>
      !workflowGraph.outgoingEdgesByNode.get(id)?.length &&
      !workflowGraph.nodeById.get(id)?.type.startsWith("trigger.")
  )
  const terminalOutputs: Record<string, unknown> = {}
  for (const id of terminalIds) {
    if (skipped.has(id)) continue
    if (stepOutputs.has(id)) terminalOutputs[id] = stepOutputs.get(id)
  }
  const finalOutput =
    Object.keys(terminalOutputs).length === 1 ? Object.values(terminalOutputs)[0] : terminalOutputs

  const committedSuccess = await commitOutcome({
    ...runRow,
    status: "succeeded",
    completedAt: Date.now(),
    output: finalOutput,
  })
  if (committedSuccess.outcome === "fenced") return finishLeaseLost()
  if (committedSuccess.outcome === "already-terminal") {
    return finishExistingTerminal(committedSuccess.row)
  }
  runRow = committedSuccess.row
  if (runRow.status !== "succeeded") return finishExistingTerminal(runRow)
  await persistMirror({ runId, workflowId: workflow.id, status: "succeeded" })
  await ackRunCompleted(runId)
  // Small-model "work content" title for this run — fire-and-forget.
  void generateWorkflowRunTitle(runId)
  // Plugin host hook: workflow finished successfully.
  getPluginEventHooks().dispatchWorkflowComplete(
    workflow.id,
    true,
    finalOutput,
    hookRun("native", "succeeded")
  )
  emitCompletionFanout("succeeded", { output: finalOutput })

  await releaseRunResources(runId, leaseFence, workflow.id)
  return { runId, status: "succeeded", output: finalOutput }
}

/** The event that records a run's end. */
function outcomeEvent(row: WorkflowRunRow, stopReason: unknown): AppendEventInput {
  if (row.status === "succeeded")
    return { runId: row.id, type: "run_completed", payload: row.output }
  if (row.status === "failed")
    return { runId: row.id, type: "run_failed", level: "error", payload: row.error }
  const reason =
    stopReason instanceof WorkflowRunCancelledError ? stopReason.message : "Workflow run cancelled"
  return { runId: row.id, type: "run_cancelled", payload: { reason } }
}

function draftScopeOf(input: RunWorkflowInput): WorkflowRunDraftScope {
  return {
    ...(input.startStepId ? { startStepId: input.startStepId } : {}),
    ...(input.restrictToStepIds ? { restrictToStepIds: [...input.restrictToStepIds] } : {}),
    ...(input.honorPinData ? { honorPinData: true } : {}),
    ...(input.seedOutputs ? { seedOutputs: input.seedOutputs } : {}),
    ...(input.suppressCatch ? { suppressCatch: true } : {}),
  }
}

function isEmptyScope(scope: WorkflowRunDraftScope): boolean {
  return Object.keys(scope).length === 0
}

function isApprovedDecision(decision: string | string[] | undefined): boolean {
  return Array.isArray(decision) ? decision.includes("approved") : decision === "approved"
}
