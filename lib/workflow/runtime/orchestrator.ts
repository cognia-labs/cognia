import { syncWorkflowExecutionRun, workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { RunAuthorityError } from "@/lib/execution/run-authority"
/**
 * Workflow orchestrator. Top-level entry point for executing a workflow.
 *
 *     const result = await runWorkflow({ workflow, trigger })
 *
 * Responsibilities (per the architecture diagram in the plan):
 *   1. Clone the workflow definition into a frozen run snapshot.
 *   2. Validate (zod + graph integrity).
 *   3. Resolve secrets / credentials at the boundary.
 *   4. Topo-sort the graph; identify back-edges for loop/wait nodes.
 *   5. Schedule ready nodes up to `maxConcurrency` (ADR-0022 §1 Decision).
 *      Absent values are backfilled to `DEFAULT_MAX_CONCURRENCY` by the
 *      settings schema; independent nodes run concurrently up to the cap.
 *   6. Persist the WorkflowRunRow + every WorkflowRunEventRow to Dexie.
 *   7. Mirror the run state to the Rust SQLite shadow (Tauri only — web mode
 *      uses Dexie alone for crash recovery).
 *
 * The orchestrator emits typed events through `event-log.ts`. The editor +
 * Runs UI bind via `useLiveQuery` so live progress is automatic.
 *
 * Crash recovery: on app boot, `resumeInFlightRuns()` (separate file) finds
 * runs whose status is still `running` in Dexie and re-invokes the
 * orchestrator with the existing runId — the IdempotencyCache hydrates from
 * the event log and skips already-completed steps.
 */

import { nanoid } from "nanoid"
import Dexie from "dexie"
import { generateTraceId } from "@cognia/logging"
import { getDb } from "@/lib/db/schema"
import { resolveScopeProjectId } from "@/lib/db/project-scope"
import {
  archivedWorkspaceRunMessage,
  findArchivedWorkspace,
  WORKSPACE_ARCHIVED_CODE,
} from "@/lib/workspace/archived-workspace"
import { isInteractiveRun } from "./risk-gate"
import { DEFAULT_MAX_CONCURRENCY } from "@/types/workflow/visual"
import type { PersistRunStateInput } from "@/types/workflow/visual"
import { validateWorkflow, type ValidatedVisualWorkflow } from "@/lib/workflow/definition/validate"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import type { WorkflowHookRun } from "@/types/plugin"
import { generateWorkflowRunTitle } from "@/lib/workflow/runtime/run-title"
import type {
  VisualWorkflow,
  WorkflowEdge,
  WorkflowRunDraftScope,
  WorkflowRunLease,
  WorkflowRunRow,
  WorkflowRunLineage,
  WorkflowRunSecurityContext,
} from "@/types/workflow/visual"
// Importing the built-ins triggers their registration side effect.
import "@/lib/workflow/nodes/built-ins"
import { createRunLogger, isFormalProductionWorkflowRun } from "./event-log"
import { releaseRegisteredRunResources } from "./run-resources"
import { declareRunBudget, RunBudgetError } from "@/lib/execution/run-ledger"
import { BUDGET_EXHAUSTED_CODE, type RunBudgetLogData } from "@/lib/workflow/runs/budget-summary"
import {
  CAPABILITY_MISSING_CODE_PREFIX,
  formatPreflightFailures,
  preflightCapabilities,
  remoteCapabilityUnion,
} from "./capability-preflight"
import { IdempotencyCache } from "./idempotency"
import { createWorkflowGraphIndex, topoSort, type WorkflowGraphIndex } from "./topo-sort"
import { runStep, stepExecutionMetaOf } from "./step-executor"
import { applyNodeRiskGate } from "./risk-gate"
import { runLoopContainer } from "./loop-container"
import { buildErrorOutput, resolveNodeFailure } from "./node-failure"
import { isJoinCancel, JoinCancelError, losingBranchScope } from "./branch-scope"
import { getDefaultSecretResolver } from "./secret-resolver-keyring"
import { recordMirrorPersistFailure } from "./trigger-registration-health"
import { ackRunCompleted, persistRunState } from "./tauri-bridge"
import { registerRun, unregisterRun, WorkflowRunCancelledError } from "./run-cancel-registry"
import {
  claimRunLeaseFence,
  getExecutorId,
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

/** `error.code` a run the ledger stopped fails with. */
function runBudgetErrorCode(error: RunBudgetError): string {
  return error.reason === "budget_exhausted" ? BUDGET_EXHAUSTED_CODE : error.reason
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

/** Terminal run statuses — never re-enter execution for these. */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"])

export async function runWorkflow(input: RunWorkflowInput): Promise<RunWorkflowResult> {
  const { workflow, trigger } = input
  const runId = input.runId ?? "run_" + nanoid(12)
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

  // Which run and attempt a plugin hook event belongs to (F32). The attempt is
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
    existingRow?.lease &&
    existingRow.lease.expiresAt > Date.now() &&
    existingRow.lease.ownerId !== getExecutorId()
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
  // Workspace isolation (Dexie v86): a run belongs to the active workspace at
  // trigger time. Shared workflow definitions, per-workspace run history.
  const activeProjectId = await resolveScopeProjectId()
  const triggerPayloadRecord =
    trigger.payload && typeof trigger.payload === "object"
      ? (trigger.payload as Record<string, unknown>)
      : undefined
  const payloadProjectId =
    typeof triggerPayloadRecord?.projectId === "string" &&
    triggerPayloadRecord.projectId.trim().length > 0
      ? triggerPayloadRecord.projectId.trim()
      : undefined
  const projectId = existingRow?.projectId ?? payloadProjectId ?? activeProjectId
  // F02: Archived workspaces accept no new background runs (webhooks, issue
  // events, memory triggers, IM/API/bot/schedule triggers). Runs already running
  // finish, and interactive UI/desktop/chat runs stay untouched (`isInteractiveRun`).
  const effectiveEntrypoint =
    executionBinding?.entrypoint ?? existingRow?.executionBinding?.entrypoint
  const isBackgroundEntrypoint =
    effectiveEntrypoint === "trigger" ||
    effectiveEntrypoint === "schedule" ||
    effectiveEntrypoint === "http" ||
    effectiveEntrypoint === "bot"
  const effectiveTriggeredBy = triggeredBy ?? existingRow?.triggeredBy
  const isFreshOrPending = !existingRow || existingRow.status === "pending"
  const isBackgroundStart =
    isFreshOrPending &&
    (effectiveTriggeredBy !== undefined
      ? !isInteractiveRun(effectiveTriggeredBy)
      : isBackgroundEntrypoint)
  if (isBackgroundStart && projectId) {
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
    id: runId,
    workflowId: workflow.id,
    ...(executionBinding
      ? {
          versionId: executionBinding.versionId,
          deploymentId: executionBinding.deploymentId,
          deploymentRevision: executionBinding.deploymentRevision,
          executionBinding,
          ...(executionBinding.dependencyLock
            ? { dependencyLock: executionBinding.dependencyLock }
            : {}),
        }
      : {}),
    traceId,
    lineage,
    securityContext,
    projectId,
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
          const invocationId = cancelled.executionBinding?.invocationId
          if (invocationId) {
            const invocation = await db.workflowInvocations.get(invocationId)
            if (
              invocation &&
              (invocation.status === "admitted" || invocation.status === "running")
            ) {
              await db.workflowInvocations.update(invocationId, {
                status: "completed",
                updatedAt: now,
              })
            }
          }
          cancelledAtAdmission = true
          return cancelled
        }
        if (
          current &&
          (TERMINAL_RUN_STATUSES.has(current.status) ||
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
        // between concurrent entries (WT-02).
        const admittedRow: WorkflowRunRow = {
          ...runRow,
          ...(current?.attempt !== undefined ? { attempt: current.attempt } : {}),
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
    await db.transaction("rw", db.workflowRuns, db.workflowInvocations, async () => {
      await db.workflowRuns.put({
        ...runRow,
        status: "failed",
        completedAt: failedAt,
        error: detail,
      })
      const invocationId = runRow.executionBinding?.invocationId
      if (invocationId) {
        const invocation = await db.workflowInvocations.get(invocationId)
        if (invocation && (invocation.status === "admitted" || invocation.status === "running")) {
          await db.workflowInvocations.update(invocationId, {
            status: "completed",
            updatedAt: failedAt,
          })
        }
      }
    })
    await logger.runFailed(detail)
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
    input.onPersisted?.(runId)
    return { runId, status: "pending" }
  }
  if (blockedAdmission) {
    if (cancelledAtAdmission) {
      // Cancelled before the executor ever ran: emit formal terminal
      // telemetry without writing synthetic step/run events.
      await logger.runCancelled("Workflow run cancelled before start", { appendEvent: false })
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
      db.workflowRuns,
      db.workflowInvocations,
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
        const invocationId = settled.executionBinding?.invocationId
        if (invocationId) {
          const invocation = await db.workflowInvocations.get(invocationId)
          if (invocation && (invocation.status === "admitted" || invocation.status === "running")) {
            await db.workflowInvocations.update(invocationId, {
              status: "completed",
              updatedAt: failedAt,
            })
          }
        }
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
      await logger.runCancelled("Workflow run cancelled before start", { appendEvent: false })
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
    await logger.runFailed(detail)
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
  registerRun(runId, ac)
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const externalAbort = () => ac.abort(new WorkflowRunCancelledError("Workflow run aborted"))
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
    if (timeoutHandle) clearTimeout(timeoutHandle)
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
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (input.signal) input.signal.removeEventListener("abort", externalAbort)
    if (cancelledHere && row.status === "cancelled")
      getPluginEventHooks().dispatchWorkflowComplete(
        workflow.id,
        false,
        undefined,
        hookRun("native", "cancelled")
      )
    await persistMirror({ runId, workflowId: workflow.id, status: row.status })
    await ackRunCompleted(runId)
    await releaseRunResources(runId, leaseFenceRef.current, workflow.id)
    return { runId, status: row.status, error: row.error, output: row.output }
  }
  const commitOutcome = async (
    candidate: WorkflowRunRow
  ): Promise<
    | { outcome: "fenced" }
    | { outcome: "already-terminal"; row: WorkflowRunRow }
    | { outcome: "committed"; row: WorkflowRunRow }
  > => {
    const db = getDb()
    return db.transaction("rw", db.workflowRuns, db.workflowInvocations, async () => {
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
        const invocationId = outcome.executionBinding?.invocationId
        if (invocationId) {
          const invocation = await db.workflowInvocations.get(invocationId)
          if (invocation && (invocation.status === "admitted" || invocation.status === "running")) {
            await db.workflowInvocations.update(invocationId, {
              status: "completed",
              updatedAt: now,
            })
          }
        }
      }
      if (outcome.status === "cancelled") cancelledHere = true
      return { outcome: "committed" as const, row: outcome }
    })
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
    const committed = await commitOutcome({
      ...runRow,
      status: "cancelled",
      completedAt: Date.now(),
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    if (committed.outcome === "committed" && committed.row.status === "cancelled") {
      await logger.runCancelled(ac.signal.reason.message, { appendEvent: false })
    }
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
  // no step has executed yet (F32). Once per attempt.
  getPluginEventHooks().dispatchWorkflowStart(workflow.id, workflow.name, hookRun())

  // 2b. Capability preflight (ADR 0060): fail the run at t=0 — one structured,
  // recoverable failure — when this runtime lacks a capability some node
  // requires, instead of an executor-internal throw after earlier steps ran
  // with side effects. Re-runs on resume by design (the resuming device must
  // also hold the caps).
  const includedSteps = scope.restrictToStepIds ? new Set(scope.restrictToStepIds) : null
  const browserNode = validated.nodes.find(
    (node) =>
      node.type.startsWith("action.browser.") &&
      (!includedSteps || includedSteps.has(node.id)) &&
      !Object.hasOwn(scope.seedOutputs ?? {}, node.id)
  )
  const preflightFailures = preflightCapabilities(validated, undefined, {
    restrictToNodeIds: scope.restrictToStepIds,
    seededNodeIds: scope.seedOutputs ? Object.keys(scope.seedOutputs) : undefined,
    // ADR 0061 P3 — requirements satisfiable via a paired device pass here;
    // the mobile proxy executors own run-time reachability failures.
    remoteCapabilities: await remoteCapabilityUnion(
      Date.now(),
      projectId ?? "default",
      !!browserNode
    ),
  })
  let approvalError: string | undefined
  if (browserNode && !preflightFailures.length && !ac.signal.aborted) {
    const { prepareRunBrowserApproval } =
      await import("@/lib/workflow/nodes/browser/session-registry")
    try {
      await prepareRunBrowserApproval(
        runId,
        trigger.kind === "trigger.manual" &&
          !isBackgroundEntrypoint &&
          !isBackgroundStart &&
          isFreshOrPending &&
          (!effectiveTriggeredBy || isInteractiveRun(effectiveTriggeredBy))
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
    const nodeId = preflightFailures[0].nodeId
    const committed = await commitOutcome({
      ...runRow,
      status: "failed",
      completedAt: Date.now(),
      error: { message, nodeId, code },
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    if (committed.outcome === "already-terminal") return finishExistingTerminal(committed.row)
    runRow = committed.row
    if (runRow.status === "cancelled") {
      await logger.runCancelled("Workflow run cancelled")
      return finishExistingTerminal(runRow)
    }
    if (runRow.status !== "failed") return finishExistingTerminal(runRow)
    await logger.runFailed({ message, nodeId, code })
    await persistMirror({ runId, workflowId: workflow.id, status: "failed" })
    getPluginEventHooks().dispatchWorkflowError(workflow.id, new Error(message), hookRun())
    getPluginEventHooks().dispatchWorkflowComplete(
      workflow.id,
      false,
      undefined,
      hookRun("native", "failed")
    )
    emitCompletionFanout("failed", { error: { message, nodeId, code } })
    await releaseRunResources(runId, leaseFence, workflow.id)
    return { runId, status: "failed", error: { message, nodeId, code } }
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
  // Wall-clock timeout for the whole run. Step-level timeouts already exist;
  // this guards against scenarios where many short steps + retries collectively
  // run past the user's expectation. Set to 0 to disable.
  const wallClockTimeoutMs =
    typeof validated.settings.timeoutMs === "number" && validated.settings.timeoutMs > 0
      ? validated.settings.timeoutMs
      : 0
  let wallClockExpired = false
  if (wallClockTimeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      wallClockExpired = true
      ac.abort(new Error(`Workflow run exceeded ${wallClockTimeoutMs}ms wall-clock timeout`))
    }, wallClockTimeoutMs)
  }
  const cache = await IdempotencyCache.hydrate(runId)
  // Pre-seed reused upstream outputs (runSingleNode) so seeded nodes cache-hit
  // instead of re-executing.
  if (scope.seedOutputs) {
    for (const [id, value] of Object.entries(scope.seedOutputs)) {
      if (!cache.has(id)) cache.set(id, value)
    }
  }
  const secretResolver = input.secretResolver ?? getDefaultSecretResolver()

  // Dynamic concurrency cap (ADR-0022 §3.7). `validated.settings` always
  // carries maxConcurrency (zod backfills DEFAULT_MAX_CONCURRENCY); the `??`
  // is defense-in-depth for callers injecting hand-built snapshots in tests.
  const concurrency =
    input.concurrency ??
    createConcurrencyController(validated.settings.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
  const workflowGraph = createWorkflowGraphIndex(validated as VisualWorkflow)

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

  // Loop-container bodies: nodes whose parent is a flow.loop
  // container belong to that container's sub-canvas and are executed by the
  // loop runtime — they must NEVER be scheduled at the top level.
  //
  // annotation.group children ALSO carry `parentId` (for the canvas's visual
  // nesting), but a group is NOT an execution boundary — its children are
  // ordinary top-level nodes at run time. So only LOOP children are excluded.
  const loopContainerIds = new Set(
    validated.nodes.filter((n) => n.type === "flow.loop").map((n) => n.id)
  )
  const childNodeIds = new Set(
    validated.nodes
      .filter((n) => n.parentId !== undefined && loopContainerIds.has(n.parentId))
      .map((n) => n.id)
  )
  const topLevelNodeCount = validated.nodes.length - childNodeIds.size

  // 4. Topo-sort. If sort throws (cycles snuck past validation), fail loudly.
  let order: string[]
  let backEdgeIds: Set<string>
  try {
    const sortResult = topoSort(validated as VisualWorkflow, workflowGraph)
    order = sortResult.order.filter((id) => !childNodeIds.has(id))
    backEdgeIds = new Set(sortResult.backEdges.map((e) => e.id))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const committed = await commitOutcome({
      ...runRow,
      status: "failed",
      completedAt: Date.now(),
      error: { message },
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    if (committed.outcome === "already-terminal") return finishExistingTerminal(committed.row)
    runRow = committed.row
    if (runRow.status === "cancelled") {
      await logger.runCancelled("Workflow run cancelled")
      return finishExistingTerminal(runRow)
    }
    if (runRow.status !== "failed") return finishExistingTerminal(runRow)
    await logger.runFailed({ message })
    await persistMirror({ runId, workflowId: workflow.id, status: "failed" })
    // Plugin host hook: cycle / sort failure during run preparation.
    const sortError = err instanceof Error ? err : new Error(message)
    getPluginEventHooks().dispatchWorkflowError(workflow.id, sortError, hookRun())
    getPluginEventHooks().dispatchWorkflowComplete(
      workflow.id,
      false,
      undefined,
      hookRun("native", "failed")
    )
    emitCompletionFanout("failed", { error: { message } })
    if (timeoutHandle) clearTimeout(timeoutHandle)
    await releaseRunResources(runId, leaseFence, workflow.id)
    return { runId, status: "failed", error: { message } }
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
    pendingSkipLogs.set(stepId, reason)
    return true
  }

  // Forward-edge dependency map for cheap ready checks (top-level only —
  // body-internal edges are the loop runtime's concern).
  const topLevelForwardEdges = validated.edges.filter(
    (e) => !backEdgeIds.has(e.id) && !childNodeIds.has(e.source) && !childNodeIds.has(e.target)
  )
  const stepDeps = new Map<string, Set<string>>()
  for (const n of validated.nodes) {
    if (!childNodeIds.has(n.id)) stepDeps.set(n.id, new Set())
  }
  for (const edge of topLevelForwardEdges) {
    stepDeps.get(edge.target)?.add(edge.source)
  }

  // flow.join fan-in policy (P3). "any"/"race" joins become ready on their
  // FIRST completed dependency; "race" additionally cancels the losing
  // branches. TOP-LEVEL joins only — a join inside a loop body falls back to
  // "all" (the loop runtime has its own readiness; documented limitation).
  const joinPolicyOf = (stepId: string): "any" | "race" | null => {
    const n = workflowGraph.nodeById.get(stepId)
    // A join inside a LOOP body falls back to "all"; a join inside an
    // annotation.group is still a top-level join (group is visual-only).
    const isLoopChild = n?.parentId !== undefined && loopContainerIds.has(n.parentId)
    if (!n || n.type !== "flow.join" || isLoopChild) return null
    const policy = (n.data.params as { joinPolicy?: unknown }).joinPolicy
    return policy === "any" || policy === "race" ? policy : null
  }

  // Per-step abort controllers (children of the run-level `ac`) so a race
  // join can cancel ONLY the losing branches without touching siblings.
  const stepControllers = new Map<string, AbortController>()

  // `action.approval.request` nodes this run executed and a human approved.
  // The risk gate trusts an upstream approval only when it is in here.
  const approvedApprovals = new Set<string>()

  // A race join that already proceeded before a crash decided its losers back
  // then. Replaying it must not start them again: skip every losing step that
  // never completed BEFORE scheduling, instead of letting them run until the
  // join's cached replay cancels them. The winner is the dependency whose
  // completion was recorded first.
  for (const stepId of order) {
    if (joinPolicyOf(stepId) !== "race" || !cache.has(stepId)) continue
    const deps = [...(stepDeps.get(stepId) ?? [])]
    const winner = deps
      .filter((dep) => cache.completionOrder(dep) !== undefined)
      .sort((a, b) => cache.completionOrder(a)! - cache.completionOrder(b)!)[0]
    if (!winner) continue
    for (const loser of deps) {
      if (loser === winner) continue
      for (const id of losingBranchScope(topLevelForwardEdges, stepId, winner, loser)) {
        if (!cache.has(id)) markSkipped(id)
      }
    }
  }

  // If "Run from here" was requested, mark every node that is NOT the
  // start step OR a descendant of it as skipped before stepping. This
  // bounds the run to the subgraph rooted at startStepId without changing
  // the executor semantics (skipped steps emit `stepSkipped` events as
  // usual). We use a BFS over forward edges from the start node.
  if (scope.startStepId) {
    if (!workflowGraph.nodeById.has(scope.startStepId)) {
      const message = `startStepId ${scope.startStepId} not present in workflow`
      const committed = await commitOutcome({
        ...runRow,
        status: "failed",
        completedAt: Date.now(),
        error: { message },
      })
      if (committed.outcome === "fenced") return finishLeaseLost()
      if (committed.outcome === "already-terminal") return finishExistingTerminal(committed.row)
      runRow = committed.row
      if (runRow.status === "cancelled") {
        await logger.runCancelled("Workflow run cancelled")
        return finishExistingTerminal(runRow)
      }
      if (runRow.status !== "failed") return finishExistingTerminal(runRow)
      await logger.runFailed({ message })
      await persistMirror({ runId, workflowId: workflow.id, status: "failed" })
      getPluginEventHooks().dispatchWorkflowError(workflow.id, new Error(message), hookRun())
      getPluginEventHooks().dispatchWorkflowComplete(
        workflow.id,
        false,
        undefined,
        hookRun("native", "failed")
      )
      if (timeoutHandle) clearTimeout(timeoutHandle)
      await releaseRunResources(runId, leaseFence, workflow.id)
      return { runId, status: "failed", error: { message } }
    }
    const reachable = new Set<string>([scope.startStepId])
    const queue: string[] = [scope.startStepId]
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const edge of workflowGraph.outgoingEdgesByNode.get(cur) ?? []) {
        if (!reachable.has(edge.target)) {
          reachable.add(edge.target)
          queue.push(edge.target)
        }
      }
    }
    for (const stepId of order) {
      if (!reachable.has(stepId)) markSkipped(stepId)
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

  // A workflow may expose multiple trigger roots. An event with an explicit
  // triggerId must activate only that root; without an id, activate all roots
  // of the matching kind for backward compatibility with older producers.
  // When no root matches the event kind, preserve the legacy/manual behavior
  // and do not prune the graph (external callers historically used a cron
  // envelope to run manual-only workflows).
  const triggerNodes = validated.nodes.filter(
    (node) => !childNodeIds.has(node.id) && node.type.startsWith("trigger.")
  )
  const matchingTriggerNodes = triggerNodes.filter((node) => node.type === trigger.kind)
  const activeTriggerIds = trigger.triggerId
    ? new Set([trigger.triggerId])
    : new Set(matchingTriggerNodes.map((node) => node.id))
  if (trigger.triggerId || matchingTriggerNodes.length > 0) {
    const inactiveTriggerNodes = triggerNodes.filter((node) => !activeTriggerIds.has(node.id))
    for (const node of inactiveTriggerNodes) markSkipped(node.id)
    for (const node of inactiveTriggerNodes) {
      for (const edge of workflowGraph.outgoingEdgesByNode.get(node.id) ?? []) {
        if (childNodeIds.has(edge.target) || backEdgeIds.has(edge.id)) continue
        propagateSkip(workflowGraph, edge.target, skipped, markSkipped)
      }
    }
  }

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

  const isReady = (stepId: string): boolean => {
    if (completed.has(stepId) || skipped.has(stepId)) return false
    if (inflight.has(stepId)) return false
    if (firstFailure) return false
    const deps = stepDeps.get(stepId)
    if (!deps) return false
    // "any"/"race" joins proceed on their FIRST completed dependency —
    // late arrivals drain (any) or get cancelled (race) afterwards.
    if (deps.size > 0 && joinPolicyOf(stepId)) {
      for (const dep of deps) {
        if (completed.has(dep)) return true
      }
      return false
    }
    for (const dep of deps) {
      if (!completed.has(dep) && !skipped.has(dep)) return false
    }
    return true
  }

  /**
   * Race cancellation: once a race join proceeds, abort the in-flight steps
   * and pre-skip the pending steps of every losing branch. Cancelled steps
   * land as `step_skipped` (see the JoinCancel mapping in the catch below)
   * and never write the idempotency cache, so a later resume re-runs them
   * only if the join outcome is gone.
   */
  const cancelLosingBranches = (joinId: string): void => {
    const deps = stepDeps.get(joinId)
    if (!deps) return
    const winner = [...deps].find((d) => completed.has(d))
    if (!winner) return
    for (const loser of deps) {
      if (loser === winner || completed.has(loser)) continue
      const scope = losingBranchScope(topLevelForwardEdges, joinId, winner, loser)
      for (const id of scope) {
        if (completed.has(id)) continue
        markSkipped(id)
        stepControllers.get(id)?.abort(new JoinCancelError(joinId))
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
      // Disabled nodes should not block downstream — propagate skip.
      propagateSkip(workflowGraph, stepId, skipped, (id) =>
        markSkipped(id, id === stepId ? "Node is disabled" : undefined)
      )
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
      if (stepOutputs.has(sourceId)) {
        upstreamMap[sourceId] = stepOutputs.get(sourceId)
      } else if (cache.has(sourceId)) {
        upstreamMap[sourceId] = cache.get(sourceId)
      }
    }

    // Global `$nodes['id']` scope — outputs of everything completed so far
    // (fresh this run OR hydrated from the resume cache). Best-effort: nodes
    // not yet completed simply resolve to undefined in expressions.
    const nodesScope: Record<string, unknown> = {}
    for (const id of completed) {
      if (skipped.has(id)) continue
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
        // ── Pre-step risk gate (ADR-0070 Phase 3) ──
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
            ...(triggeredBy ? { triggeredBy } : {}),
            approvedApprovalIds: approvedApprovals,
            signal: stepAc.signal,
          })
        }
        // Loop containers run their body subgraph through
        // the loop runtime; everything else goes through the plain step path.
        const result: {
          output: unknown
          decision?: string | string[]
          route?: "error" | "halt"
          fromCache: boolean
        } =
          node.type === "flow.loop"
            ? await runLoopContainer({
                workflow: validated as VisualWorkflow,
                node,
                trigger,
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
                ...(projectId ? { projectId } : {}),
                ...(executionBinding ? { executionBinding } : {}),
                ...(triggeredBy ? { triggeredBy } : {}),
                approvedApprovalIds: approvedApprovals,
              })
            : await runStep({
                workflow: validated as VisualWorkflow,
                node,
                trigger,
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
                ...(projectId ? { projectId } : {}),
                ...(executionBinding ? { executionBinding } : {}),
              })
        stepOutputs.set(stepId, result.output)
        completed.add(stepId)
        // A join-cancel may have raced this step's own completion — keep the
        // completed/skipped sets disjoint so progress counting stays exact.
        skipped.delete(stepId)
        // P3: a race join cancels the losing branches the moment it proceeds.
        if (node.type === "flow.join" && joinPolicyOf(stepId) === "race") {
          cancelLosingBranches(stepId)
        }
        // An approval node only gates its descendants when THIS run approved
        // it; a rejected, timed-out or never-executed approval gates nothing.
        if (node.type === "action.approval.request" && isApprovedDecision(result.decision)) {
          approvedApprovals.add(stepId)
        }
        // A replayed handled failure routes exactly as it did when it happened.
        if (result.route === "error") {
          for (const edge of workflowGraph.outgoingEdgesByNode.get(stepId) ?? []) {
            if (!isErrorEdge(edge)) propagateSkip(workflowGraph, edge.target, skipped, markSkipped)
          }
        } else if (result.route === "halt") {
          for (const edge of workflowGraph.outgoingEdgesByNode.get(stepId) ?? []) {
            propagateSkip(workflowGraph, edge.target, skipped, markSkipped)
          }
        }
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

        // Branch routing — if a node returned `decision`, mark non-chosen
        // outgoing edges' targets as skipped. `sourceHandle` is the stable
        // routing key (multi-output handles emit decisions as handle ids);
        // `label` routes edges drawn from a single handle for nodes whose
        // decision is a label (e.g. ai.classify). Handle must win — otherwise
        // renaming an edge's label on a branch/switch would re-route the run.
        if (result.decision !== undefined) {
          const decisions = Array.isArray(result.decision) ? result.decision : [result.decision]
          const chosen = new Set(decisions)
          const outgoingEdges = workflowGraph.outgoingEdgesByNode.get(stepId) ?? []
          for (const edge of outgoingEdges) {
            const routeKey = edge.sourceHandle ?? edge.label ?? "default"
            if (!chosen.has(routeKey) && chosen.size > 0) {
              propagateSkip(workflowGraph, edge.target, skipped, markSkipped)
            }
          }
          // A replayed decision was already recorded when it was first made.
          if (result.fromCache) return
          const chosenEdgeIds = outgoingEdges
            .filter((edge) => chosen.has(edge.sourceHandle ?? edge.label ?? "default"))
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
        // The run tree's ledger refused or stopped the step: no error policy
        // may turn it into a handled failure, and nothing more may start.
        // A ledger wait the run's own abort cancelled is not a budget stop.
        const budgetStop =
          err instanceof RunBudgetError && err.reason !== "cancelled" ? err : ac.signal.reason
        if (budgetStop instanceof RunBudgetError) {
          if (!firstFailure)
            firstFailure = { stepId, err: budgetStop, code: runBudgetErrorCode(budgetStop) }
          ac.abort(budgetStop)
          return
        }
        const errorObj = err instanceof Error ? err : new Error(String(err))
        // A recovery gate owns the next execution. Error branches and fallback
        // values must not turn an unresolved human decision into completion.
        if ("needsHuman" in errorObj && errorObj.needsHuman === true) {
          if (!firstFailure) firstFailure = { stepId, err: errorObj }
          ac.abort(errorObj)
          return
        }
        getPluginEventHooks().dispatchWorkflowNodeError(workflow.id, stepId, errorObj, hookRun())
        const policy = validated.settings.errorPolicy
        const outgoing = workflowGraph.outgoingEdgesByNode.get(stepId) ?? []

        // Per-node error handling (data.errorHandling.onError) wins over the
        // workflow-level policy. mode null → legacy behavior below.
        // Handled failures emit a `step_completed` with the substituted
        // output AFTER the recorded `step_failed`: the data view shows what
        // downstream actually consumed, the resume path replays it through
        // the event-log cache hydration, and the run summary derives the
        // "succeeded with handled failure" warning state from the pair.
        const nodeFailure = resolveNodeFailure(node)
        // The handled output belongs to the execution instance that failed.
        const failedExecution = stepExecutionMetaOf(errorObj)
        if (nodeFailure.mode === "continue") {
          // n8n semantics: downstream RUNS with an error-shaped output —
          // NOT the legacy workflow-level "continue" (which skips downstream).
          const output = buildErrorOutput(errorObj)
          stepOutputs.set(stepId, output)
          cache.set(stepId, output)
          completed.add(stepId)
          await logger.stepCompleted(stepId, output, failedExecution)
          return
        }
        // Every handled failure below changes which edges the run follows, so
        // its route is written WITH its completion: a resume replays the
        // route instead of re-executing the failed step or both paths.
        if (nodeFailure.mode === "defaultValue") {
          stepOutputs.set(stepId, nodeFailure.defaultValue)
          cache.set(stepId, nodeFailure.defaultValue)
          completed.add(stepId)
          await logger.stepCompleted(stepId, nodeFailure.defaultValue, failedExecution)
          return
        }
        if (nodeFailure.mode === "errorBranch") {
          const errorEdges = outgoing.filter(isErrorEdge)
          if (errorEdges.length > 0) {
            const output = buildErrorOutput(errorObj)
            stepOutputs.set(stepId, output)
            cache.set(stepId, output, { route: "error" })
            completed.add(stepId)
            await logger.stepCompleted(stepId, output, failedExecution, { route: "error" })
            for (const edge of outgoing) {
              if (!isErrorEdge(edge)) {
                propagateSkip(workflowGraph, edge.target, skipped, markSkipped)
              }
            }
            return
          }
          // errorBranch chosen but no error edge drawn → fall through to the
          // legacy policy so the failure is never silently swallowed.
        }

        // errorPolicy: "branch" — when the failed node has dedicated error
        // edges, treat the failure as handled: expose the error to the error
        // branch, skip the success path, and keep the run alive.
        if (policy === "branch") {
          const errorEdges = outgoing.filter(isErrorEdge)
          if (errorEdges.length > 0) {
            const output = { failed: true, error: errorObj.message }
            stepOutputs.set(stepId, output)
            cache.set(stepId, output, { route: "error" })
            completed.add(stepId)
            await logger.stepCompleted(stepId, output, failedExecution, { route: "error" })
            for (const edge of outgoing) {
              if (!isErrorEdge(edge)) {
                propagateSkip(workflowGraph, edge.target, skipped, markSkipped)
              }
            }
            return
          }
          // No error edges configured → fall through to "stop" semantics.
        }

        // errorPolicy: "continue" — best-effort. Drop this node's downstream
        // but keep independent branches running; the run finalizes normally
        // (the step_failed event in the log records the failure).
        if (policy === "continue") {
          cache.set(stepId, undefined, { route: "halt" })
          completed.add(stepId)
          await logger.stepCompleted(stepId, undefined, failedExecution, { route: "halt" })
          for (const edge of outgoing) {
            propagateSkip(workflowGraph, edge.target, skipped, markSkipped)
          }
          return
        }

        // errorPolicy: "stop" (default) — abort the whole run so concurrent
        // siblings observing ac.signal cancel early. Subsequent throws after
        // firstFailure are ignored.
        if (!firstFailure) firstFailure = { stepId, err }
        ac.abort(errorObj)
      } finally {
        ac.signal.removeEventListener("abort", onRunAbort)
        stepControllers.delete(stepId)
      }
    })()
  }

  // Main scheduling loop. Continue while there is more work and no failure.
  while (completed.size + skipped.size < topLevelNodeCount) {
    if (firstFailure) break
    // Spent: start nothing more, and let the drain below settle what runs.
    if (ac.signal.reason instanceof RunBudgetError) break
    if (ac.signal.aborted && inflight.size === 0) break

    let scheduledThisTick = 0
    for (const stepId of order) {
      if (inflight.size >= concurrency.get()) break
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
          !(ac.signal.reason instanceof RunBudgetError) &&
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

    await Promise.race(inflight.values())
    await flushNewSkipLogs()
  }

  // Drain any still-pending tasks so we don't leak unresolved promises.
  if (inflight.size > 0) {
    await Promise.allSettled(inflight.values())
  }

  // Fenced: the run belongs to the executor that took the lease. Writing a
  // terminal status, firing completion fan-out or running catch handlers here
  // would overwrite its progress, so release only this process's resources
  // and report the run as still running (elsewhere).
  if (leaseLost) {
    return finishLeaseLost()
  }

  if (ac.signal.reason instanceof WorkflowRunCancelledError && !wallClockExpired) {
    const committed = await commitOutcome({
      ...runRow,
      status: "cancelled",
      completedAt: Date.now(),
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    if (committed.outcome === "committed" && committed.row.status === "cancelled") {
      await logger.runCancelled(ac.signal.reason.message)
    }
    return finishExistingTerminal(committed.row)
  }

  // The ledger refused the run's own declaration, or a step it stopped
  // aborted the run before reporting: the run fails either way.
  const budgetStop = ac.signal.reason instanceof RunBudgetError ? ac.signal.reason : undefined
  if (budgetStop && !firstFailure) {
    const pendingStepId = order.find((stepId) => !completed.has(stepId) && !skipped.has(stepId))
    firstFailure = {
      stepId: pendingStepId ?? "unknown",
      err: budgetStop,
      code: runBudgetErrorCode(budgetStop),
    }
  }

  if (firstFailure) {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    const { stepId, err, code } = firstFailure
    if (err instanceof Error && "needsHuman" in err && err.needsHuman === true) {
      const error = { message: err.message, nodeId: stepId, code: "needs_human" }
      const committed = await commitOutcome({ ...runRow, status: "waiting", error })
      if (committed.outcome === "fenced") return finishLeaseLost()
      if (committed.outcome === "already-terminal") return finishExistingTerminal(committed.row)
      runRow = committed.row
      if (runRow.status === "cancelled") {
        await logger.runCancelled("Workflow run cancelled")
        return finishExistingTerminal(runRow)
      }
      if (runRow.status !== "waiting") return finishExistingTerminal(runRow)
      await logger.log("warn", "Workflow run requires input", error, stepId)
      await persistRunState({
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
    // The wall clock only names the failure when it, not the budget, stopped the run.
    const timedOut = wallClockExpired && !budgetStop
    const message = timedOut
      ? `Wall-clock timeout (${wallClockTimeoutMs}ms) exceeded — aborted at ${stepId}`
      : baseMessage
    // `RunStatus` does not (yet) carry a dedicated "timed_out" variant — we
    // surface the wall-clock expiry through `error.code` so consumers can
    // discriminate without parsing the message string.
    const errorCode = timedOut ? "timeout" : code
    const committed = await commitOutcome({
      ...runRow,
      status: "failed",
      completedAt: Date.now(),
      error: { message, nodeId: stepId, code: errorCode },
    })
    if (committed.outcome === "fenced") return finishLeaseLost()
    if (committed.outcome === "already-terminal") return finishExistingTerminal(committed.row)
    runRow = committed.row
    if (runRow.status === "cancelled") {
      await logger.runCancelled("Workflow run cancelled")
      return finishExistingTerminal(runRow)
    }
    if (runRow.status !== "failed") return finishExistingTerminal(runRow)
    await logger.runFailed({ message, nodeId: stepId, code: errorCode })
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

    // Terminal-failure safety net (A1/A2). Skipped when this IS a catch sub-run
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
    return { runId, status: "failed", error: { message, nodeId: stepId, code: errorCode } }
  }

  if (timeoutHandle) clearTimeout(timeoutHandle)

  // 6. Wrap up. The "output" of a run is the output of its terminal node(s).
  const terminalIds = computeTerminalNodes(validated as VisualWorkflow, workflowGraph)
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
  if (runRow.status === "cancelled") {
    await logger.runCancelled("Workflow run cancelled")
    return finishExistingTerminal(runRow)
  }
  if (runRow.status !== "succeeded") return finishExistingTerminal(runRow)
  await logger.runCompleted(finalOutput)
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

/**
 * An "error" edge carries the error branch under `errorPolicy: "branch"`.
 * Either the React Flow source handle id or the edge `data.kind` may mark it.
 */
function isErrorEdge(edge: WorkflowEdge): boolean {
  return edge.sourceHandle === "error" || edge.data?.kind === "error"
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

/**
 * Mark `nodeId` and every transitively-downstream node as skipped, unless
 * the downstream node has another live upstream path. The orchestrator
 * relies on this to skip whole branches after a flow.branch decision.
 */
function propagateSkip(
  graph: WorkflowGraphIndex,
  startId: string,
  skipped: Set<string>,
  markSkipped: (stepId: string) => boolean
): void {
  const stack = [startId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (skipped.has(id)) continue
    // Don't skip if some other (non-skipped) parent still feeds this node.
    const liveParents = (graph.incomingEdgesByNode.get(id) ?? [])
      .map((e) => e.source)
      .filter((p) => p !== startId && !skipped.has(p))
    if (liveParents.length > 0 && id !== startId) continue
    if (!markSkipped(id)) continue
    for (const edge of graph.outgoingEdgesByNode.get(id) ?? []) {
      stack.push(edge.target)
    }
  }
}

function computeTerminalNodes(
  workflow: VisualWorkflow,
  graph = createWorkflowGraphIndex(workflow)
): string[] {
  const loopContainerIds = new Set(
    workflow.nodes.filter((n) => n.type === "flow.loop").map((n) => n.id)
  )
  return workflow.nodes
    .filter(
      (n) =>
        (graph.outgoingEdgesByNode.get(n.id)?.length ?? 0) === 0 &&
        !n.type.startsWith("trigger.") &&
        // Annotations never produce run output.
        !n.type.startsWith("annotation.") &&
        // Loop-body children are internal to their container — the container
        // itself is the visible terminal when nothing follows it. (group
        // children are ordinary top-level nodes, so they CAN be terminal.)
        !(n.parentId !== undefined && loopContainerIds.has(n.parentId))
    )
    .map((n) => n.id)
}
