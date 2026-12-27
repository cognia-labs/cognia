/**
 * Workflow execution authority responsible for run admission, capacity and
 * queue-depth checks, locked deployment resolution, input schema validation,
 * and launching runs through the workflow orchestrator.
 */
import { nanoid } from "nanoid"
import { generateTraceId } from "@cognia/logging"
import Dexie from "dexie"

import { resolveScopeProjectId } from "@/lib/db/project-scope"
import { getDb } from "@/lib/db/schema"
import { settleRunInvocation } from "@/lib/db/workflow-invocations"
import {
  archivedWorkspaceRunMessage,
  findArchivedWorkspace,
  WORKSPACE_ARCHIVED_CODE,
} from "@/lib/workspace/archived-workspace"
import { isInteractiveRun } from "./risk-gate"
import {
  resolveLockedWorkflowDeployment,
  resolveWorkflowDeployment,
} from "@/lib/db/workflow-deployments"
import { validateAgainstJsonSchema } from "@/lib/workflow/nodes/ai/schema-validate"
import {
  deriveWorkflowDependencyManifest,
  workflowVersionDigest,
} from "@/lib/workflow/versioning/version-snapshot"
import { dependencyLockFields } from "@/lib/workflow/versioning/locked-versions"
import { knowledgeBaseRevisions } from "./knowledge-revisions"
import type {
  WorkflowEntrypoint,
  WorkflowDependencyBinding,
  WorkflowDependencyLock,
  WorkflowExecutionBinding,
  WorkflowInvocation,
  WorkflowVersion,
} from "@cognia/plugin-contract/types/workflow/deployment"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNodeKind,
  WorkflowRunLineage,
  WorkflowRunSecurityContext,
  WorkflowRunRow,
  WorkflowTriggerBinding,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"
import { runWorkflow, type RunWorkflowResult } from "./orchestrator"
import { readSeedOutputs } from "./seed-history"
import { assertRunnableAlone } from "./step-scope"
import { isWorkflowDeploymentControlPlaneEnabled } from "./feature-flags"
import { startInputsOf } from "./start-inputs"
import { isWorkflowTriggerPaused, WORKFLOW_TRIGGER_PAUSED_CODE } from "./trigger-pauses"
import { resolveTeamWorkflowKnowledgeBaseIds } from "../nodes/teams/team-runtime-port"
import { deriveExternalSessionPermission } from "@/lib/ai/agent/external/policy/permission-cascade"
import type { WorkflowCompletedPayload } from "./workflow-completion-fanout"
import {
  evaluateWorkflowCapacity,
  WorkflowRunCapacityError,
  WorkflowRunQueueFullError,
} from "./run-admission"
import { drainWorkflowRunQueue, isQueuedWorkflowRun } from "./run-queue"

/**
 * Wait while the triggering conversation's automation is paused; `false` when
 * the run was cancelled meanwhile. The conversation's channel owns the
 * control (`conversation-channel` port); one no active channel claims has
 * none to wait on.
 */
async function waitForTriggerConversation(
  binding: { conversationKey?: string; adapterId?: string } | undefined,
  acceptedAt: number,
  options: { signal?: AbortSignal; runId?: string }
): Promise<boolean> {
  if (!binding?.conversationKey) return true
  const target = {
    conversationKey: binding.conversationKey,
    ...(binding.adapterId ? { adapterId: binding.adapterId } : {}),
  }
  const { conversationChannelFor } = await import("@/lib/chat/conversation-channel")
  const channel = await conversationChannelFor(target)
  return channel ? channel.waitForAutomation(target, acceptedAt, options) : true
}

export class WorkflowAdmissionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: unknown
  ) {
    super(message)
    this.name = "WorkflowAdmissionError"
  }
}

/**
 * Whether a `WorkflowAdmissionError` represents transient back-pressure that
 * may succeed on a later retry (L05). All other admission errors (schema
 * violation, missing deployment, scope/dependency denial) are permanent.
 */
export function isRetryableWorkflowAdmissionError(error: unknown): boolean {
  return error instanceof WorkflowAdmissionError && error.code === "workflow-concurrency-limit"
}

export interface ExecuteDeployedWorkflowInput {
  workflowId: string
  environment?: string
  entrypoint: WorkflowEntrypoint
  caller: string
  idempotencyKey?: string
  authorizedScopes?: readonly string[]
  triggerKind: WorkflowNodeKind
  triggerId?: string
  triggerBinding?: WorkflowTriggerBinding
  /** Original producer timestamp; defaults to local admission time. */
  triggerOriginAt?: number
  payload: unknown
  signal?: AbortSignal
  triggeredBy?: WorkflowTriggeredFrom
  traceId?: string
  /** Host tool-call run; distinct from workflow-to-workflow lineage. */
  authorityParentRunId?: string
  lineage?: WorkflowRunLineage
  securityContext?: WorkflowRunSecurityContext
  retry?: {
    retryOfRunId: string
    retryMode: import("@cognia/plugin-contract/types/workflow/visual").WorkflowRetryMode
    operatedBy: string
    startStepId?: string
    seedRunId?: string
  }
  /** Server-generated correlation id used by legacy Companion dispatch. */
  requestedRunId?: string
  /** Exact child artifact selected by an already-admitted parent run. */
  lockedDependency?: WorkflowDependencyBinding
  /**
   * Called after the admission ledger has durably reserved the run id.
   * `reused` means the ledger already held this occurrence: the run is the one
   * its first delivery started.
   */
  onAdmitted?: (runId: string, reused: boolean) => unknown
  /**
   * Runs inside the same write transaction as the invocation reservation, which
   * also covers usage, deployments and the queue of handoffs to other Hosts.
   */
  admissionCheck?: (context: { localAccountId: string; now: number }) => Promise<void>
  /** Called after the orchestrator has persisted the WorkflowRun row. */
  onPersisted?: (runId: string) => unknown
}

export interface ExecuteDeployedWorkflowResult {
  invocationId: string
  runId: string
  reused: boolean
  version: WorkflowVersion
  executionBinding: WorkflowExecutionBinding
  result: RunWorkflowResult
}

const activeInvocations = new Map<string, Promise<ExecuteDeployedWorkflowResult>>()

/**
 * Durable invocation identity. An idempotent request maps to one invocation
 * per caller: two callers that happen to send the same key must not share a
 * run.
 *
 * The `trigger` entrypoint is the exception. Its key is derived from the
 * occurrence itself (workflow, trigger node, scheduled slot or delivery id),
 * never chosen by a caller, and the same occurrence can arrive through more
 * than one door: the local daemon of the Host the run is pinned to, and a
 * handoff forwarded by another Host whose daemon fired for the same slot. It
 * is one occurrence, so the identity leaves the caller out and both doors
 * resolve to the same invocation and run.
 */
export function invocationId(input: {
  accountId: string
  entrypoint: WorkflowEntrypoint
  deploymentId: string
  caller: string
  idempotencyKey?: string
}): string {
  if (!input.idempotencyKey) return `wfi_${nanoid(16)}`
  const identity =
    input.entrypoint === "trigger"
      ? {
          accountId: input.accountId,
          entrypoint: input.entrypoint,
          deploymentId: input.deploymentId,
          idempotencyKey: input.idempotencyKey,
        }
      : input
  return `wfi_${workflowVersionDigest(identity).slice("wfv1:".length)}`
}

function assertScope(scopes: readonly string[] | undefined): void {
  if (scopes && !scopes.includes("workflow:run") && !scopes.includes("workflow:admin")) {
    throw new WorkflowAdmissionError("scope-denied", "workflow:run scope is required")
  }
}

function assertTriggerBinding(
  workflow: VisualWorkflow,
  triggerId: string | undefined,
  triggerKind: WorkflowNodeKind
): void {
  if (!triggerId) return
  const triggerNode = workflow.nodes.find((node) => node.id === triggerId)
  if (!triggerNode || triggerNode.type !== triggerKind || triggerNode.data.disabled === true) {
    throw new WorkflowAdmissionError(
      "trigger-binding-invalid",
      `Trigger ${triggerId} is missing, disabled, or not ${triggerKind}`
    )
  }
}

/**
 * Refuse an automatic occurrence of a trigger the operator paused. The pause
 * also disarms the registration, but an occurrence already emitted, queued or
 * waiting for its boot replay only meets it here. A run a person starts is not
 * affected.
 */
export async function assertTriggerNotPaused(input: {
  workflowId: string
  triggerId?: string
  triggeredBy?: WorkflowTriggeredFrom
}): Promise<void> {
  const { workflowId, triggerId } = input
  if (!triggerId || input.triggeredBy?.source !== "trigger") return
  if (!isWorkflowTriggerPaused(await getDb().workflows.get(workflowId), triggerId)) return
  throw new WorkflowAdmissionError(
    WORKFLOW_TRIGGER_PAUSED_CODE,
    `Trigger ${triggerId} of workflow ${workflowId} is paused`
  )
}

export async function createWorkflowDependencyLockForVersion(
  version: WorkflowVersion,
  environment = "production",
  ancestors: ReadonlySet<string> = new Set([version.workflowId])
): Promise<WorkflowDependencyLock> {
  const workflows: WorkflowDependencyLock["workflows"] = {}
  const indexes: WorkflowDependencyLock["indexes"] = {}
  // Derived from the immutable definition rather than the stored manifest, so
  // a version published while non-call references (a completion trigger's
  // source workflow) were still recorded as dependencies locks only its calls.
  for (const dependency of deriveWorkflowDependencyManifest(version.definition).workflows) {
    const resolved = await resolveWorkflowDeployment(
      dependency.workflowId,
      environment,
      {},
      version.accountId
    )
    if (!resolved) {
      throw new WorkflowAdmissionError(
        "dependency-not-deployed",
        `Subworkflow ${dependency.workflowId} used by node ${dependency.nodeId} is not deployed`
      )
    }
    const cyclic = ancestors.has(resolved.version.workflowId)
    if (cyclic) {
      throw new WorkflowAdmissionError(
        "dependency-cycle",
        `Subworkflow dependency cycle reaches ${resolved.version.workflowId} at node ${dependency.nodeId}`
      )
    }
    workflows[dependency.nodeId] = {
      workflowId: resolved.version.workflowId,
      versionId: resolved.version.id,
      deploymentId: resolved.deployment.id,
      deploymentRevision: resolved.deployment.revision,
      dependencyLock: await createWorkflowDependencyLockForVersion(
        resolved.version,
        environment,
        new Set([...ancestors, resolved.version.workflowId])
      ),
    }
  }
  for (const node of version.definition.nodes) {
    if (
      node.type !== "retrieval.search" &&
      node.type !== "action.agent.turn" &&
      node.type !== "action.team.run"
    )
      continue
    const params = node.data.params as {
      knowledgeBaseIds?: string[]
      revisionBindings?: Record<string, string | string[]>
      characterId?: string
      teamId?: string
    }
    const knowledgeBaseIds = [...(params.knowledgeBaseIds ?? [])]
    if (node.type === "action.team.run" && params.teamId?.trim() && !params.teamId.includes("{{")) {
      knowledgeBaseIds.push(...(await resolveTeamWorkflowKnowledgeBaseIds(params.teamId.trim())))
    }
    if (
      node.type === "action.agent.turn" &&
      params.characterId &&
      !params.characterId.includes("{{")
    ) {
      const { resolveCharacterById } = await import("@/lib/db/characters")
      const character = await resolveCharacterById(params.characterId)
      knowledgeBaseIds.push(...(character?.knowledgeBaseIds ?? []))
    }
    for (const knowledgeBaseId of [...new Set(knowledgeBaseIds)]) {
      const revisions = await knowledgeBaseRevisions()
      const authored = params.revisionBindings?.[knowledgeBaseId]
      const generationIds = Array.isArray(authored) ? authored : authored ? [authored] : []
      if (generationIds.length > 0) {
        await revisions.assertBindings(knowledgeBaseId, generationIds)
        generationIds.forEach((generationId, index) => {
          indexes[`knowledge:${knowledgeBaseId}:pinned:${node.id}:${index}`] = generationId
        })
      } else {
        Object.assign(indexes, await revisions.resolveCurrentBindings(knowledgeBaseId))
      }
    }
  }
  return { workflows, indexes }
}

/** Resolve and freeze the complete production deployment graph for a caller-owned binding. */
export async function createPublishedWorkflowDependencyBinding(
  workflowId: string,
  environment = "production"
): Promise<WorkflowDependencyBinding> {
  const resolved = await resolveWorkflowDeployment(workflowId, environment, {
    entrypoint: "trigger",
    caller: "binding-resolver",
  })
  if (!resolved) {
    throw new WorkflowAdmissionError(
      "deployment-not-found",
      `No active ${environment} deployment for workflow ${workflowId}`
    )
  }
  return {
    workflowId,
    versionId: resolved.version.id,
    deploymentId: resolved.deployment.id,
    deploymentRevision: resolved.deployment.revision,
    dependencyLock: await createWorkflowDependencyLockForVersion(resolved.version, environment),
  }
}

/**
 * Canonical formal-execution ingress. Draft/editor calls deliberately continue
 * to call `runWorkflow` directly; every published surface resolves and pins an
 * immutable deployment here before a run row can be created.
 */
export async function executeDeployedWorkflow(
  input: ExecuteDeployedWorkflowInput
): Promise<ExecuteDeployedWorkflowResult> {
  assertScope(input.authorizedScopes)
  const inheritedSecurityContext =
    input.triggerKind === "trigger.workflow.completed"
      ? (input.payload as Partial<WorkflowCompletedPayload> | undefined)?.securityContext
      : undefined
  const securityContext: WorkflowRunSecurityContext = {
    ...inheritedSecurityContext,
    ...input.securityContext,
    piiEgressRequired:
      input.securityContext?.piiEgressRequired === true ||
      inheritedSecurityContext?.piiEgressRequired === true ||
      input.triggerKind === "trigger.connector.inbound" ||
      input.triggerKind === "trigger.connector.system",
    sourceTriggerKind: input.triggerKind,
    ...(inheritedSecurityContext?.permissionCeiling || input.securityContext?.permissionCeiling
      ? {
          permissionCeiling: deriveExternalSessionPermission(
            inheritedSecurityContext?.permissionCeiling ?? {},
            input.securityContext?.permissionCeiling
          ),
        }
      : {}),
  }
  input = { ...input, securityContext }
  // A version-bound approval cannot degrade to the compatibility path, which
  // resolves the latest publication and has no durable admission identity.
  if (!isWorkflowDeploymentControlPlaneEnabled() && !input.lockedDependency) {
    return executeLegacyPublishedWorkflow(input)
  }
  const provenance = {
    entrypoint: input.entrypoint,
    caller: input.caller,
    idempotencyKey: input.idempotencyKey,
  }
  if (input.lockedDependency && input.lockedDependency.workflowId !== input.workflowId) {
    throw new WorkflowAdmissionError(
      "dependency-lock-invalid",
      `Locked workflow ${input.lockedDependency.workflowId} does not match requested workflow ${input.workflowId}`
    )
  }
  const resolved = input.lockedDependency
    ? await resolveLockedWorkflowDeployment(input.lockedDependency, provenance)
    : await resolveWorkflowDeployment(input.workflowId, input.environment, provenance)
  if (!resolved) {
    throw new WorkflowAdmissionError(
      "deployment-not-found",
      `No active ${input.environment ?? "production"} deployment for workflow ${input.workflowId}`
    )
  }
  const localAccountId = resolved.deployment.accountId

  const now = Date.now()
  const id = invocationId({
    accountId: localAccountId,
    entrypoint: input.entrypoint,
    deploymentId: resolved.deployment.id,
    caller: input.caller,
    idempotencyKey: input.idempotencyKey,
  })
  const proposedRunId = input.requestedRunId ?? `run_${nanoid(12)}`
  const traceId = input.traceId ?? generateTraceId()
  const lineage: WorkflowRunLineage = input.lineage ?? {
    rootRunId: proposedRunId,
    ...(input.authorityParentRunId ? { authorityParentRunId: input.authorityParentRunId } : {}),
    ...(input.retry
      ? { retryOfRunId: input.retry.retryOfRunId, retryMode: input.retry.retryMode }
      : {}),
  }

  // Idempotency precedes schema validation. A retry belongs to the original
  // admission even when the deployment pointer has since moved to a version
  // with a different interface.
  const existingInvocation = input.idempotencyKey
    ? await getDb().workflowInvocations.get(id)
    : undefined
  if (existingInvocation) {
    return reuseInvocation(existingInvocation, input.onAdmitted, input.signal)
  }

  assertTriggerBinding(resolved.workflow, input.triggerId, input.triggerKind)

  const inputSchema = resolved.version.interface.inputSchema
  if (inputSchema && Object.keys(inputSchema).length > 0) {
    const validation = validateAgainstJsonSchema(
      inputSchema,
      startInputsOf(input.payload, inputSchema) ?? {}
    )
    if (!validation.ok) {
      throw new WorkflowAdmissionError(
        "input-schema-violation",
        `Workflow input does not match the deployed schema: ${validation.errors.join("; ")}`,
        { errors: validation.errors }
      )
    }
  }

  const dependencyLock =
    input.lockedDependency?.dependencyLock ??
    (await createWorkflowDependencyLockForVersion(resolved.version, input.environment))
  const executionBinding: WorkflowExecutionBinding = {
    ...resolved.binding,
    dependencyLock,
  }

  const invocation: WorkflowInvocation = {
    id,
    accountId: localAccountId,
    entrypoint: input.entrypoint,
    caller: input.caller,
    deploymentId: resolved.deployment.id,
    deploymentRevision: resolved.deployment.revision,
    versionId: resolved.version.id,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    runId: proposedRunId,
    status: "admitted",
    ...dependencyLockFields(dependencyLock),
    ...(input.retry
      ? {
          retryOfRunId: input.retry.retryOfRunId,
          retryMode: input.retry.retryMode,
          operatedBy: input.retry.operatedBy,
          ...(input.retry.startStepId ? { startStepId: input.retry.startStepId } : {}),
          ...(input.retry.seedRunId ? { seedRunId: input.retry.seedRunId } : {}),
        }
      : {}),
    createdAt: now,
    updatedAt: now,
  }
  const trigger: TriggerEvent = {
    workflowId: resolved.workflow.id,
    kind: input.triggerKind,
    ...(input.triggerId ? { triggerId: input.triggerId } : {}),
    ...(input.triggerBinding ? { binding: input.triggerBinding } : {}),
    payload: input.payload,
    originAt: input.triggerOriginAt ?? now,
  }
  const payloadRecord =
    input.payload && typeof input.payload === "object"
      ? (input.payload as Record<string, unknown>)
      : undefined
  const explicitProjectId =
    typeof payloadRecord?.projectId === "string" && payloadRecord.projectId.trim().length > 0
      ? payloadRecord.projectId.trim()
      : undefined
  const scopedProjectId =
    explicitProjectId ?? (await resolveScopeProjectId().catch(() => undefined))
  // Archived workspaces accept no new background runs (webhooks, cron,
  // issue/memory triggers, IM/API triggers, bots). Check before admission writes
  // any invocation or pending run row, or acknowledges the trigger.
  const isBackgroundEntrypoint =
    input.entrypoint === "trigger" ||
    input.entrypoint === "schedule" ||
    input.entrypoint === "http" ||
    input.entrypoint === "bot"
  const isBackgroundAdmission = input.triggeredBy
    ? !isInteractiveRun(input.triggeredBy)
    : isBackgroundEntrypoint
  if (isBackgroundAdmission && scopedProjectId) {
    const archived = await findArchivedWorkspace([scopedProjectId])
    if (archived) {
      throw new WorkflowAdmissionError(
        WORKSPACE_ARCHIVED_CODE,
        archivedWorkspaceRunMessage(archived)
      )
    }
  }
  executionBinding.invocationId = invocation.id
  const pendingRun: WorkflowRunRow = {
    id: proposedRunId,
    workflowId: resolved.workflow.id,
    ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
    versionId: resolved.version.id,
    deploymentId: resolved.deployment.id,
    deploymentRevision: resolved.deployment.revision,
    executionBinding,
    ...dependencyLockFields(dependencyLock),
    status: "pending",
    triggerKind: trigger.kind,
    ...(trigger.triggerId ? { triggerId: trigger.triggerId } : {}),
    triggerPayload: trigger.payload,
    triggerOriginAt: trigger.originAt,
    ...(trigger.binding ? { triggerBinding: trigger.binding } : {}),
    startedAt: now,
    workflowSnapshot: resolved.workflow,
    ...(input.triggeredBy ? { triggeredBy: input.triggeredBy } : {}),
    triggeredBySource: input.triggeredBy?.source ?? "ui",
    traceId,
    lineage,
    securityContext,
  }
  let admission: { invocation: WorkflowInvocation; reused: boolean; queued: boolean }
  let admissionCheckError: unknown
  try {
    const db = getDb()
    let queuedOnAdmission = false
    await Dexie.ignoreTransaction(() =>
      db.transaction(
        "rw",
        [
          db.workflowInvocations,
          db.workflowRuns,
          db.sessionUsage,
          db.workflowDeployments,
          db.workflows,
          db.hostDispatchQueue,
        ],
        async () => {
          if (input.signal?.aborted) {
            const error = new Error("Workflow admission aborted")
            admissionCheckError = error
            throw error
          }
          // Unpublishing or deleting the workflow closes this pointer. One that
          // closed after it was resolved must not let a last run through. Only a
          // step of a run already admitted may still use a version it locked.
          if (!(input.lockedDependency && input.entrypoint === "subworkflow")) {
            const deployment = await db.workflowDeployments.get(resolved.deployment.id)
            if (deployment?.status !== "active" || deployment.accountId !== localAccountId) {
              const error = new WorkflowAdmissionError(
                "deployment-not-found",
                `The deployment ${resolved.deployment.id} is no longer active`
              )
              admissionCheckError = error
              throw error
            }
          }
          try {
            await assertTriggerNotPaused(input)
            await input.admissionCheck?.({ localAccountId, now })
          } catch (error) {
            admissionCheckError = error
            throw error
          }
          // The admission ledger and its externally visible pending run are one
          // durability unit. When overflow.mode === "queue", full slots park the
          // row durably with `queuedAt` so FIFO draining starts it when a slot frees.
          const capacity = await evaluateWorkflowCapacity(
            resolved.workflow.id,
            resolved.workflow.settings.concurrency,
            resolved.workflow.settings.overflow
          )
          queuedOnAdmission = capacity.outcome === "queue"
          if (queuedOnAdmission) pendingRun.queuedAt = now
          await Promise.all([
            db.workflowInvocations.add(invocation),
            db.workflowRuns.add(pendingRun),
          ])
          // The run it retries points forward to it, however the retry was made.
          if (input.retry) {
            await db.workflowRuns
              .where("id")
              .equals(input.retry.retryOfRunId)
              .modify((row) => {
                row.replayedByRunIds = [...(row.replayedByRunIds ?? []), proposedRunId]
              })
          }
        }
      )
    )
    admission = { invocation, reused: false, queued: queuedOnAdmission }
  } catch (error) {
    if (admissionCheckError !== undefined) throw admissionCheckError
    // Idempotent requests use a deterministic primary key. A concurrent
    // winner may insert between our read and add; the losing add resolves to
    // that durable row rather than starting a second run.
    const existing = input.idempotencyKey ? await getDb().workflowInvocations.get(id) : undefined
    if (!existing) {
      if (error instanceof WorkflowRunCapacityError) {
        throw new WorkflowAdmissionError("workflow-concurrency-limit", error.message, {
          workflowId: error.workflowId,
          limit: error.limit,
        })
      }
      if (error instanceof WorkflowRunQueueFullError) {
        throw new WorkflowAdmissionError("workflow-queue-full", error.message, {
          workflowId: error.workflowId,
          limit: error.limit,
          maxQueueDepth: error.maxQueueDepth,
        })
      }
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      throw new Error(`Workflow admission transaction failed: ${detail}`, { cause: error })
    }
    admission = { invocation: existing, reused: true, queued: false }
  }

  const runId = admission.invocation.runId!
  if (admission.reused) {
    return reuseInvocation(admission.invocation, input.onAdmitted, input.signal)
  }
  if (admission.queued) {
    void drainWorkflowRunQueue(resolved.workflow.id).catch(() => undefined)
    await input.onAdmitted?.(runId, false)
    return {
      invocationId: admission.invocation.id,
      runId,
      reused: false,
      version: resolved.version,
      executionBinding,
      result: { runId, status: "pending" },
    }
  }
  // Reserve the in-process driver before any asynchronous admission hook waits.
  const driving = Promise.resolve().then(async () => {
    if (
      input.triggerKind.startsWith("trigger.connector.") &&
      input.triggerBinding?.conversationKey
    ) {
      if (
        !(await waitForTriggerConversation(
          input.triggerBinding,
          input.triggerOriginAt ?? Date.now(),
          { signal: input.signal, runId }
        ))
      ) {
        const { cancelWorkflowRun } = await import("./cancel-run")
        await cancelWorkflowRun(runId, "Conversation automation cancelled")
        throw new Error("Conversation automation cancelled")
      }
    }
    await input.onAdmitted?.(runId, false)
    return driveInvocation({
      invocation: admission.invocation,
      version: resolved.version,
      workflow: resolved.workflow,
      trigger,
      executionBinding,
      signal: input.signal,
      triggeredBy: input.triggeredBy,
      traceId,
      lineage,
      securityContext,
      startStepId: input.retry?.startStepId,
      seedRunId: input.retry?.seedRunId,
      onPersisted: input.onPersisted,
    })
  })
  activeInvocations.set(admission.invocation.id, driving)
  try {
    return await driving
  } finally {
    if (activeInvocations.get(admission.invocation.id) === driving) {
      activeInvocations.delete(admission.invocation.id)
    }
  }
}

async function executeLegacyPublishedWorkflow(
  input: ExecuteDeployedWorkflowInput
): Promise<ExecuteDeployedWorkflowResult> {
  const stored = await getDb().workflows.get(input.workflowId)
  if (!stored?.published) {
    throw new WorkflowAdmissionError(
      "deployment-not-found",
      `Workflow ${input.workflowId} has no legacy publication`
    )
  }
  const persistedVersion = stored.published.versionId
    ? await getDb().workflowVersions.get(stored.published.versionId)
    : undefined
  if (!persistedVersion) {
    throw new WorkflowAdmissionError(
      "publication-version-missing",
      `Workflow ${input.workflowId} publication has no immutable version artifact`
    )
  }
  const version = persistedVersion
  const immutableWorkflow = version.definition
  assertTriggerBinding(immutableWorkflow, input.triggerId, input.triggerKind)
  await assertTriggerNotPaused(input)
  const runId = input.requestedRunId ?? `run_${nanoid(12)}`
  const traceId = input.traceId ?? generateTraceId()
  const lineage: WorkflowRunLineage = input.lineage ?? {
    rootRunId: runId,
    ...(input.authorityParentRunId ? { authorityParentRunId: input.authorityParentRunId } : {}),
    ...(input.retry
      ? { retryOfRunId: input.retry.retryOfRunId, retryMode: input.retry.retryMode }
      : {}),
  }
  const securityContext: WorkflowRunSecurityContext = input.securityContext ?? {
    piiEgressRequired:
      input.triggerKind === "trigger.connector.inbound" ||
      input.triggerKind === "trigger.connector.system",
    sourceTriggerKind: input.triggerKind,
  }
  const executionBinding: WorkflowExecutionBinding = {
    versionId: version.id,
    deploymentId: stored.published.deploymentId ?? `legacy:${immutableWorkflow.id}`,
    deploymentRevision: stored.published.deploymentRevision ?? 0,
    entrypoint: input.entrypoint,
    caller: input.caller,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  }
  const seedOutputs =
    input.retry?.seedRunId && input.retry.startStepId
      ? await readSeedOutputs({
          workflow: immutableWorkflow,
          startStepId: input.retry.startStepId,
          seedRunId: input.retry.seedRunId,
        })
      : undefined
  if (input.triggerKind.startsWith("trigger.connector.") && input.triggerBinding?.conversationKey) {
    if (
      !(await waitForTriggerConversation(
        input.triggerBinding,
        input.triggerOriginAt ?? Date.now(),
        {
          signal: input.signal,
          runId,
        }
      ))
    ) {
      const { cancelWorkflowRun } = await import("./cancel-run")
      await cancelWorkflowRun(runId, "Conversation automation cancelled")
      throw new Error("Conversation automation cancelled")
    }
  }
  await input.onAdmitted?.(runId, false)
  const result = await runWorkflow({
    workflow: immutableWorkflow,
    runId,
    trigger: {
      workflowId: immutableWorkflow.id,
      kind: input.triggerKind,
      ...(input.triggerId ? { triggerId: input.triggerId } : {}),
      ...(input.triggerBinding ? { binding: input.triggerBinding } : {}),
      payload: input.payload,
      originAt: input.triggerOriginAt ?? Date.now(),
    },
    executionBinding,
    traceId,
    lineage,
    securityContext,
    ...(input.retry?.startStepId ? { startStepId: input.retry.startStepId } : {}),
    ...(seedOutputs ? { seedOutputs } : {}),
    signal: input.signal,
    triggeredBy: input.triggeredBy,
    onPersisted: (persistedRunId) => {
      input.onPersisted?.(persistedRunId)
    },
  })
  return {
    invocationId: `legacy:${runId}`,
    runId,
    reused: false,
    version,
    executionBinding,
    result,
  }
}

interface DriveInvocationInput {
  invocation: WorkflowInvocation
  version: WorkflowVersion
  workflow: import("@cognia/plugin-contract/types/workflow/visual").VisualWorkflow
  trigger: TriggerEvent
  executionBinding: WorkflowExecutionBinding
  signal?: AbortSignal
  triggeredBy?: WorkflowTriggeredFrom
  traceId?: string
  lineage?: WorkflowRunLineage
  securityContext?: WorkflowRunSecurityContext
  startStepId?: string
  seedRunId?: string
  onPersisted?: (runId: string) => unknown
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"])

async function driveInvocation(
  input: DriveInvocationInput
): Promise<ExecuteDeployedWorkflowResult> {
  const runId = input.invocation.runId!
  const db = getDb()
  // Guard invocation state transitions against concurrent terminal commits
  // (cancellation while waiting/starting, takeover completion) so a settled
  // `"completed"` invocation is never downgraded back to `"running"` or
  // `"rejected"` (WTA-13, WTA-14).
  const alreadyTerminal = await Dexie.ignoreTransaction(() =>
    db.transaction("rw", db.workflowInvocations, db.workflowRuns, async () => {
      const [inv, run] = await Promise.all([
        db.workflowInvocations.get(input.invocation.id),
        db.workflowRuns.get(runId),
      ])
      if (run && TERMINAL_RUN_STATUSES.has(run.status)) {
        await settleRunInvocation(run, Date.now())
        return run
      }
      if (inv && inv.status === "admitted") {
        await db.workflowInvocations.update(input.invocation.id, {
          status: "running",
          updatedAt: Date.now(),
        })
      }
      return undefined
    })
  )
  if (alreadyTerminal) {
    return {
      invocationId: input.invocation.id,
      runId,
      reused: false,
      version: input.version,
      executionBinding: input.executionBinding,
      result: {
        runId,
        status: alreadyTerminal.status,
        output: alreadyTerminal.output,
        error: alreadyTerminal.error,
      },
    }
  }
  try {
    const seedOutputs =
      input.seedRunId && input.startStepId
        ? await readSeedOutputs({
            workflow: input.workflow,
            startStepId: input.startStepId,
            seedRunId: input.seedRunId,
            runId,
          })
        : undefined
    const result = await runWorkflow({
      workflow: input.workflow,
      trigger: input.trigger,
      runId,
      signal: input.signal,
      triggeredBy: input.triggeredBy,
      executionBinding: input.executionBinding,
      traceId: input.traceId,
      lineage: input.lineage,
      securityContext: input.securityContext,
      ...(input.startStepId ? { startStepId: input.startStepId } : {}),
      ...(seedOutputs ? { seedOutputs } : {}),
      onPersisted: input.onPersisted,
    })
    // Only terminal run statuses settle the invocation and release App
    // concurrency quota (WTA-14). Re-read both rows atomically so a terminal
    // cancel/takeover that landed while `runWorkflow` was unwinding is never
    // overwritten back to `"running"`.
    await Dexie.ignoreTransaction(() =>
      db.transaction("rw", db.workflowInvocations, db.workflowRuns, async () => {
        const [inv, run] = await Promise.all([
          db.workflowInvocations.get(input.invocation.id),
          db.workflowRuns.get(runId),
        ])
        if (!inv || inv.status === "completed") return
        const ended = [run, result].find((it) => it && TERMINAL_RUN_STATUSES.has(it.status))
        if (ended) {
          await settleRunInvocation(
            { status: ended.status, executionBinding: input.executionBinding },
            Date.now()
          )
        } else if (inv.status !== "running") {
          await db.workflowInvocations.update(input.invocation.id, {
            status: "running",
            updatedAt: Date.now(),
          })
        }
      })
    )
    return {
      invocationId: input.invocation.id,
      runId,
      reused: false,
      version: input.version,
      executionBinding: input.executionBinding,
      result,
    }
  } catch (error) {
    await Dexie.ignoreTransaction(() =>
      db.transaction("rw", db.workflowInvocations, db.workflowRuns, async () => {
        const [inv, run] = await Promise.all([
          db.workflowInvocations.get(input.invocation.id),
          db.workflowRuns.get(runId),
        ])
        if (!inv || inv.status === "completed") return
        if (!run) {
          await db.workflowInvocations.update(input.invocation.id, {
            status: "rejected",
            updatedAt: Date.now(),
          })
        } else if (TERMINAL_RUN_STATUSES.has(run.status)) {
          await settleRunInvocation(run, Date.now())
        }
        // Otherwise the run could not even record that it broke. Its row is
        // still there for the next resume scan, and so is this admission.
      })
    )
    throw error
  }
}

async function reuseInvocation(
  invocation: WorkflowInvocation,
  onAdmitted?: (runId: string, reused: boolean) => unknown,
  signal?: AbortSignal
): Promise<ExecuteDeployedWorkflowResult> {
  const runId = invocation.runId
  if (!runId) {
    throw new WorkflowAdmissionError(
      "invocation-corrupt",
      `Workflow invocation ${invocation.id} has no run id`
    )
  }
  const version = await getDb().workflowVersions.get(invocation.versionId)
  if (!version) {
    throw new WorkflowAdmissionError(
      "invocation-version-missing",
      `Workflow invocation ${invocation.id} references missing version ${invocation.versionId}`
    )
  }
  const existingRun = await getDb().workflowRuns.get(runId)
  const outcome = existingRun?.status ?? invocation.outcome
  // The run ended and its history was deleted. Reporting it as pending would
  // leave the caller waiting for a run nothing drives.
  if (invocation.status === "completed" && !outcome) {
    throw new WorkflowAdmissionError(
      "invocation-history-deleted",
      `Workflow run ${runId} already ended and its history was deleted`
    )
  }
  await onAdmitted?.(runId, true)
  const active = activeInvocations.get(invocation.id)
  if (active) {
    const cancel = () => {
      void import("./cancel-run").then(({ cancelWorkflowRun }) =>
        cancelWorkflowRun(runId, "Caller cancelled")
      )
    }
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
    try {
      return { ...(await active), reused: true }
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  }
  if (existingRun?.status === "pending" && !isQueuedWorkflowRun(existingRun)) {
    if (signal?.aborted) throw new Error("Workflow admission aborted")
    // No in-process driver owns this durable admission, and it is NOT waiting
    // in the FIFO overflow queue (WTA-05). This is the recovery path after a
    // process crash between admission and orchestrator startup.
    return { ...(await recoverAdmittedRun(invocation, version, existingRun, signal)), reused: true }
  }
  return {
    invocationId: invocation.id,
    runId,
    reused: true,
    version,
    executionBinding: {
      invocationId: invocation.id,
      versionId: invocation.versionId,
      deploymentId: invocation.deploymentId,
      deploymentRevision: invocation.deploymentRevision,
      entrypoint: invocation.entrypoint,
      caller: invocation.caller,
      ...(invocation.idempotencyKey ? { idempotencyKey: invocation.idempotencyKey } : {}),
      ...(invocation.dependencyLock ? { dependencyLock: invocation.dependencyLock } : {}),
    },
    result: existingRun
      ? {
          runId,
          status: existingRun.status,
          output: existingRun.output,
          error: existingRun.error,
        }
      : { runId, status: outcome ?? "pending" },
  }
}

/**
 * Drive an admitted run that no live driver in this process owns, keeping
 * everything it was admitted with: the trigger (kind, node, payload, binding
 * and the producer's ORIGINAL timestamp), the immutable binding, lineage,
 * origin and security context. The invocation settles through the same
 * driver as a fresh admission, so it never stays `running` after its run
 * ended.
 */
function recoverAdmittedRun(
  invocation: WorkflowInvocation,
  version: WorkflowVersion,
  run: WorkflowRunRow,
  signal?: AbortSignal
): Promise<ExecuteDeployedWorkflowResult> {
  const active = activeInvocations.get(invocation.id)
  if (active) return active
  const runId = run.id
  const executionBinding: WorkflowExecutionBinding = run.executionBinding ?? {
    invocationId: invocation.id,
    versionId: invocation.versionId,
    deploymentId: invocation.deploymentId,
    deploymentRevision: invocation.deploymentRevision,
    entrypoint: invocation.entrypoint,
    caller: invocation.caller,
    ...(invocation.idempotencyKey ? { idempotencyKey: invocation.idempotencyKey } : {}),
    ...(invocation.dependencyLock ? { dependencyLock: invocation.dependencyLock } : {}),
  }
  const trigger: TriggerEvent = {
    workflowId: version.workflowId,
    kind: run.triggerKind,
    ...(run.triggerId ? { triggerId: run.triggerId } : {}),
    ...(run.triggerBinding ? { binding: run.triggerBinding } : {}),
    payload: run.triggerPayload,
    originAt: run.triggerOriginAt ?? run.startedAt,
  }
  const recovery = Promise.resolve().then(async () => {
    // Only an admission that never started still owes the conversation gate;
    // a run that was already executing passed it before the crash.
    if (
      run.status === "pending" &&
      run.triggerKind.startsWith("trigger.connector.") &&
      run.triggerBinding?.conversationKey
    ) {
      if (
        !(await waitForTriggerConversation(
          run.triggerBinding,
          run.triggerOriginAt ?? run.startedAt,
          { signal, runId }
        ))
      ) {
        const { cancelWorkflowRun } = await import("./cancel-run")
        await cancelWorkflowRun(runId, "Conversation automation cancelled")
        throw new Error("Conversation automation cancelled")
      }
    }
    return driveInvocation({
      invocation,
      version,
      workflow: version.definition,
      trigger,
      executionBinding,
      triggeredBy: run.triggeredBy,
      traceId: run.traceId,
      lineage: run.lineage,
      securityContext: run.securityContext,
      signal,
      startStepId: invocation.startStepId,
      seedRunId: invocation.seedRunId,
    })
  })
  activeInvocations.set(invocation.id, recovery)
  const release = () => {
    if (activeInvocations.get(invocation.id) === recovery) activeInvocations.delete(invocation.id)
  }
  recovery.then(release, release)
  return recovery
}

/**
 * Continue a formally admitted run after the process that drove it is gone —
 * the boot scan's entry for a `pending` admission or an interrupted `running`
 * run. Returns `undefined` when the run has no invocation to continue (a
 * draft run, or the ledger row is missing), so the caller can replay it as
 * the plain run it is.
 */
export async function resumeAdmittedRun(
  runId: string,
  options: { signal?: AbortSignal } = {}
): Promise<ExecuteDeployedWorkflowResult | undefined> {
  const run = await getDb().workflowRuns.get(runId)
  const invocationId = run?.executionBinding?.invocationId
  if (!run || !invocationId) return undefined
  const invocation = await getDb().workflowInvocations.get(invocationId)
  if (!invocation || invocation.runId !== runId) return undefined
  const version = await getDb().workflowVersions.get(invocation.versionId)
  if (!version) {
    throw new WorkflowAdmissionError(
      "invocation-version-missing",
      `Workflow invocation ${invocation.id} references missing version ${invocation.versionId}`
    )
  }
  return recoverAdmittedRun(invocation, version, run, options.signal)
}

export interface ExecuteWorkflowVersionInput extends Omit<
  ExecuteDeployedWorkflowInput,
  "lockedDependency"
> {
  versionId: string
  deploymentId: string
  deploymentRevision: number
  dependencyLock?: WorkflowDependencyLock
}

/** Formal execution of one explicitly selected immutable artifact. */
export function executeWorkflowVersion(
  input: ExecuteWorkflowVersionInput
): Promise<ExecuteDeployedWorkflowResult> {
  const { versionId, deploymentId, deploymentRevision, dependencyLock, ...rest } = input
  return executeDeployedWorkflow({
    ...rest,
    lockedDependency: {
      workflowId: input.workflowId,
      versionId,
      deploymentId,
      deploymentRevision,
      ...(dependencyLock ? { dependencyLock } : {}),
    },
  })
}

export interface RetryWorkflowRunInput {
  runId: string
  mode: import("@cognia/plugin-contract/types/workflow/visual").WorkflowRetryMode
  operatedBy: string
  startStepId?: string
  signal?: AbortSignal
  /**
   * Origin to attach to the replacement, overriding the `{ source: "ui" }`
   * default.
   *
   * A retry driven from the surface that ASKED for the work has to keep
   * reporting there: dropping the seed's IM origin would start a run whose
   * progress fans back to nobody, which is indistinguishable from the retry not
   * having happened. The desktop history view keeps the default, because a
   * retry pressed there is a desktop action.
   */
  triggeredBy?: WorkflowTriggeredFrom
  /** Called after the admission ledger has durably reserved the run id. */
  onAdmitted?: (runId: string) => unknown
  /** Called after the orchestrator has persisted the WorkflowRun row. */
  onPersisted?: (runId: string) => unknown
}

/**
 * Create a new formal invocation for one of the three operator-visible retry
 * modes. The seed run is immutable; no history row is overwritten.
 */
export async function retryWorkflowRun(
  input: RetryWorkflowRunInput
): Promise<ExecuteDeployedWorkflowResult> {
  const seed = await getDb().workflowRuns.get(input.runId)
  if (!seed) throw new WorkflowAdmissionError("seed-run-not-found", `Run ${input.runId} not found`)
  const binding = seed.executionBinding
  if (!binding || !seed.versionId || !seed.deploymentId) {
    throw new WorkflowAdmissionError(
      "seed-run-not-formal",
      `Run ${input.runId} has no immutable execution binding and can only be replayed in local debug mode`
    )
  }
  const requestedRunId = `run_${nanoid(12)}`
  const common: ExecuteDeployedWorkflowInput = {
    workflowId: seed.workflowId,
    entrypoint: "desktop",
    caller: input.operatedBy,
    triggerKind: seed.triggerKind,
    ...(seed.triggerId ? { triggerId: seed.triggerId } : {}),
    ...(seed.triggerBinding ? { triggerBinding: seed.triggerBinding } : {}),
    triggerOriginAt: Date.now(),
    payload: seed.triggerPayload,
    signal: input.signal,
    requestedRunId,
    ...(seed.traceId ? { traceId: seed.traceId } : {}),
    triggeredBy: input.triggeredBy ?? { source: "ui" },
    ...(input.onAdmitted ? { onAdmitted: input.onAdmitted } : {}),
    ...(input.onPersisted ? { onPersisted: input.onPersisted } : {}),
    lineage: {
      rootRunId: seed.lineage?.rootRunId ?? seed.id,
      retryOfRunId: seed.id,
      retryMode: input.mode,
    },
    securityContext: seed.securityContext,
    retry: {
      retryOfRunId: seed.id,
      retryMode: input.mode,
      operatedBy: input.operatedBy,
      ...(input.mode === "failed-step"
        ? {
            startStepId: input.startStepId ?? seed.error?.nodeId,
            seedRunId: seed.id,
          }
        : {}),
    },
  }
  if (input.mode === "failed-step") {
    const startStepId = common.retry?.startStepId
    if (!startStepId) {
      throw new WorkflowAdmissionError(
        "failed-step-missing",
        `Run ${seed.id} has no failed step to continue from`
      )
    }
    // Refuse before anything is admitted: a run that cannot have the data its
    // first step needs must not appear in the history as one that failed.
    assertRunnableAlone(seed.workflowSnapshot, startStepId)
    await readSeedOutputs({ workflow: seed.workflowSnapshot, startStepId, seedRunId: seed.id })
  }
  if (input.mode === "current-deployment") return executeDeployedWorkflow(common)
  return executeWorkflowVersion({
    ...common,
    versionId: binding.versionId,
    deploymentId: binding.deploymentId,
    deploymentRevision: binding.deploymentRevision,
    dependencyLock: binding.dependencyLock ?? seed.dependencyLock,
  })
}
