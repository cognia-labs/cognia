import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { enqueueHostDispatch, type EnqueueHostDispatchInput } from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import {
  resolveWorkflowDeployment,
  type ResolvedWorkflowDeployment,
} from "@/lib/db/workflow-deployments"
import { supportsHostFeatureOperation } from "@/lib/platform/host-feature-manifest"
import { openRemoteHostTarget } from "@/lib/remote-host/target-transport"
import {
  PlacementWaitingError,
  type PlacementCandidate,
  type PlacementConstraint,
} from "@/lib/placement/types"
import type { HostDispatchJobRow } from "@/types/placement/host-dispatch"
import type {
  TriggerEvent,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowEnvironment } from "@cognia/plugin-contract/types/workflow/deployment"
import {
  assertDeploymentActive,
  assertExpectedVersion,
  assertTriggerNotPaused,
  executeDeployedWorkflow,
  invocationId,
  type ExecuteDeployedWorkflowInput,
  type WorkflowAdmissionCheck,
} from "./execution-authority"
import { isLocalWorkflowHostRef, localWorkflowHostRef } from "./local-host-ref"
import { countUnfinishedWorkflowRuns } from "./run-admission"
import { webhookHoldsResponse } from "./webhook-admission"
import { selectWorkflowHost, type WorkflowHostCandidate } from "./workflow-placement"

export interface WorkflowRemoteHostRef {
  ref: string
}

export interface WorkflowPlacementProbeReply {
  compatible: boolean
  deploymentDigest?: string
  activeUnits: number
  maxUnits: number
}

export interface PlacedTriggerDeps {
  resolveDeployment: (
    workflowId: string,
    environment?: WorkflowEnvironment
  ) => Promise<ResolvedWorkflowDeployment | undefined>
  executeLocal: (input: ExecuteDeployedWorkflowInput) => Promise<{ runId: string }>
  getLocalActiveUnits: (workflowId: string) => Promise<number>
  listRemoteHosts: () =>
    readonly WorkflowRemoteHostRef[] | Promise<readonly WorkflowRemoteHostRef[]>
  probeRemote: (
    hostRef: string,
    input: { deploymentId: string; expectedVersionDigest: string }
  ) => Promise<WorkflowPlacementProbeReply>
  assertNotPaused: typeof assertTriggerNotPaused
  assertDeployed: typeof assertDeploymentActive
  findAdmission: typeof findOccurrenceAdmission
  /** Queue the handoff, or answer with the admission that is already there. */
  claimHandoff: (
    occurrence: TriggerOccurrence | undefined,
    input: EnqueueHostDispatchInput,
    admissionCheck?: WorkflowAdmissionCheck
  ) => Promise<OccurrenceAdmission & { created?: true }>
  accountId: () => string
  localHostRef: () => string
  now: () => number
}

/**
 * What a placed trigger was durably admitted as: a run on this Host (its
 * invocation is reserved), or a durable handoff to another Host (the target
 * mints the run when it accepts the job). A `reused` one belongs to an earlier
 * delivery of the same occurrence.
 */
export type WorkflowAdmissionReceipt =
  | { kind: "run"; runId: string; reused?: true }
  | { kind: "handoff"; dispatchId: string; targetRef: string; reused?: true }

/** One trigger occurrence, as each of the two places that can hold it names it. */
export interface TriggerOccurrence {
  /** Primary key of the invocation that reserves it on this Host. */
  invocationId: string
  /** Unique key of the handoff that carries it to another Host. */
  handoffKey: string
}

export function triggerOccurrence(
  deployment: ResolvedWorkflowDeployment["deployment"],
  caller: string,
  idempotencyKey: string
): TriggerOccurrence {
  return {
    invocationId: invocationId({
      accountId: deployment.accountId,
      entrypoint: "trigger",
      deploymentId: deployment.id,
      caller,
      idempotencyKey,
    }),
    handoffKey: idempotencyKey,
  }
}

/** Where an occurrence was admitted: on this Host, or handed to another. */
export type OccurrenceAdmission = { kind: "here" } | { kind: "handoff"; row: HostDispatchJobRow }

/**
 * Where an earlier delivery of an occurrence went. Load and settings change
 * between two deliveries, so the first answer has to be looked up, not worked
 * out again: another Host has its own ledger and would run it a second time.
 */
export async function findOccurrenceAdmission(
  occurrence: TriggerOccurrence
): Promise<OccurrenceAdmission | undefined> {
  const db = getDb()
  if (await db.workflowInvocations.get(occurrence.invocationId)) return { kind: "here" }
  const row = await db.hostDispatchQueue
    .where("idempotencyKey")
    .equals(occurrence.handoffKey)
    .first()
  return row && { kind: "handoff", row }
}

/**
 * Hand an occurrence over unless a concurrent delivery was admitted first. The
 * local admission makes the same check in its own transaction
 * (the `admissionCheck` below), so only one of the two can hold it.
 * `admissionCheck` has the last word on the deployment and the trigger's pause:
 * both can change while the other Hosts are asked about their load.
 */
async function claimHandoff(
  occurrence: TriggerOccurrence | undefined,
  input: EnqueueHostDispatchInput,
  admissionCheck?: WorkflowAdmissionCheck
): Promise<OccurrenceAdmission & { created?: true }> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.workflowInvocations,
    db.hostDispatchQueue,
    db.workflows,
    db.workflowDeployments,
    async () => {
      const earlier = occurrence && (await findOccurrenceAdmission(occurrence))
      if (earlier) return earlier
      const assertOwner = await admissionCheck?.()
      assertOwner?.()
      const row = await enqueueHostDispatch(input)
      assertOwner?.()
      return { kind: "handoff", row, created: true }
    }
  )
}

/** A concurrent delivery handed the occurrence over before this one was admitted. */
class OccurrenceHandedOverError extends Error {
  constructor(readonly row: HostDispatchJobRow) {
    super(`This occurrence was handed to Host ${row.targetRef}`)
    this.name = "OccurrenceHandedOverError"
  }
}

/** Another version was published after this one was picked for the handoff. */
class DeploymentMovedError extends Error {}

export interface DispatchPlacedWorkflowTriggerInput {
  event: TriggerEvent
  /** Production unless it says otherwise. Any other environment runs on this Host. */
  environment?: WorkflowEnvironment
  /** See `ExecuteDeployedWorkflowInput.expectedVersionId`. */
  expectedVersionId?: string
  caller?: "scheduler:run-now"
  admissionCheck?: WorkflowAdmissionCheck
  idempotencyKey?: string
  triggeredBy?: WorkflowTriggeredFrom
  /** Set when a person started it, which its entrypoint and source do not say. */
  attended?: true
  /** Awaited before the run starts (local) or right after the handoff is durable. */
  onAdmitted?: (receipt: WorkflowAdmissionReceipt) => unknown
}

export type PlacedWorkflowTriggerResult =
  { kind: "local"; runId: string } | { kind: "remote"; dispatchId: string; targetRef: string }

/** What a trigger handoff needs a candidate Host to answer. */
export const TRIGGER_HANDOFF_OPERATIONS = Object.freeze([
  "workflow_placement_probe",
  "workflow_handoff_create",
])

/**
 * Enrolled Hosts whose feature manifest answers every operation in `operations`
 * under `workflow.execution`, so a caller never selects a Host that cannot take
 * (or later report on) the work it hands over.
 */
export async function listWorkflowExecutionHosts(
  operations: readonly string[]
): Promise<WorkflowRemoteHostRef[]> {
  // The renderer owns the enrolled-host credential book. A headless Host can
  // identify itself (below), but it must not invent outbound credentials or a
  // second server-side roster just to discover other Hosts.
  const { useRemoteHostStore } = await import("@/stores/remote-host/remote-host-store")
  return useRemoteHostStore.getState().hosts.flatMap((host) => {
    const manifest = host.featureManifest
    if (
      manifest?.schemaVersion !== 2 ||
      !operations.every((operation) =>
        supportsHostFeatureOperation(manifest, "workflow.execution", operation)
      )
    ) {
      return []
    }
    return [{ ref: manifest.hostIdentity.id }]
  })
}

function defaultListRemoteHosts(): Promise<WorkflowRemoteHostRef[]> {
  return listWorkflowExecutionHosts(TRIGGER_HANDOFF_OPERATIONS)
}

/**
 * How long one Host may take to report its load. The trigger waits for every
 * probe before it is admitted anywhere, so a Host that is silent is passed over
 * long before the transport's own 30 s limit.
 */
const PLACEMENT_PROBE_TIMEOUT_MS = 5_000

export async function probeWorkflowExecutionHost(
  hostRef: string,
  input: { deploymentId: string; expectedVersionDigest: string },
  timeoutMs = PLACEMENT_PROBE_TIMEOUT_MS
): Promise<WorkflowPlacementProbeReply> {
  const target = await openRemoteHostTarget(hostRef)
  try {
    const reply = await target.transport.call<WorkflowPlacementProbeReply>(
      "workflow_placement_probe",
      input,
      { signal: AbortSignal.timeout(timeoutMs) }
    )
    if (
      !reply ||
      typeof reply.compatible !== "boolean" ||
      !Number.isFinite(reply.activeUnits) ||
      !Number.isFinite(reply.maxUnits)
    ) {
      throw new Error("workflow placement probe returned a malformed response")
    }
    return reply
  } finally {
    target.close()
  }
}

const defaultDeps: PlacedTriggerDeps = {
  resolveDeployment: (workflowId, environment) =>
    resolveWorkflowDeployment(workflowId, environment),
  executeLocal: executeDeployedWorkflow,
  getLocalActiveUnits: countUnfinishedWorkflowRuns,
  listRemoteHosts: defaultListRemoteHosts,
  probeRemote: probeWorkflowExecutionHost,
  assertNotPaused: assertTriggerNotPaused,
  assertDeployed: assertDeploymentActive,
  findAdmission: findOccurrenceAdmission,
  claimHandoff,
  accountId: getActiveAccountId,
  localHostRef: localWorkflowHostRef,
  now: Date.now,
}

/**
 * Resolve one published top-level trigger to this Host or a durable remote
 * handoff. Subworkflow and node execution stay colocated with their parent.
 */
export async function dispatchPlacedWorkflowTrigger(
  input: DispatchPlacedWorkflowTriggerInput,
  overrides: Partial<PlacedTriggerDeps> = {}
): Promise<PlacedWorkflowTriggerResult> {
  const deps = { ...defaultDeps, ...overrides }
  const { event, idempotencyKey } = input
  const caller = input.caller ?? event.kind
  const resolved = await deps.resolveDeployment(event.workflowId, input.environment)
  const occurrence =
    resolved && idempotencyKey
      ? triggerOccurrence(resolved.deployment, caller, idempotencyKey)
      : undefined

  const handedOver = async (
    row: HostDispatchJobRow,
    reused: boolean
  ): Promise<PlacedWorkflowTriggerResult> => {
    const { id: dispatchId, targetRef } = row
    await input.onAdmitted?.({
      kind: "handoff",
      dispatchId,
      targetRef,
      ...(reused ? { reused: true } : {}),
    })
    return { kind: "remote", dispatchId, targetRef }
  }

  const runHere = async (): Promise<PlacedWorkflowTriggerResult> => {
    try {
      const { runId } = await deps.executeLocal({
        workflowId: event.workflowId,
        ...(input.environment ? { environment: input.environment } : {}),
        ...(input.expectedVersionId ? { expectedVersionId: input.expectedVersionId } : {}),
        entrypoint: "trigger",
        caller,
        triggerKind: event.kind,
        triggerId: event.triggerId,
        triggerBinding: event.binding,
        triggerOriginAt: event.originAt,
        payload: event.payload,
        triggeredBy: input.triggeredBy,
        ...(input.attended ? { origin: { attended: true } } : {}),
        idempotencyKey,
        ...(occurrence
          ? {
              admissionCheck: async () => {
                const admission = await deps.findAdmission(occurrence)
                if (admission?.kind === "handoff")
                  throw new OccurrenceHandedOverError(admission.row)
                return input.admissionCheck?.()
              },
            }
          : { admissionCheck: input.admissionCheck }),
        onAdmitted: (runId, reused) =>
          input.onAdmitted?.({ kind: "run", runId, ...(reused ? { reused: true } : {}) }),
      })
      return { kind: "local", runId }
    } catch (error) {
      if (error instanceof OccurrenceHandedOverError) return handedOver(error.row, true)
      throw error
    }
  }

  if (!resolved) return runHere()
  const earlier = occurrence && (await deps.findAdmission(occurrence))
  if (earlier) return earlier.kind === "here" ? runHere() : handedOver(earlier.row, true)

  assertExpectedVersion(event.workflowId, resolved.deployment, input.expectedVersionId)
  // Only production artifacts are handed to other Hosts.
  if (resolved.deployment.environment !== "production") return runHere()

  const constraint = resolved.version.definition.settings.runOn ?? { mode: "colocate" as const }
  // A webhook awaiting an `io.webhook.respond` reply is held open on THIS
  // Host's router: only a run admitted here can answer it. Publishing
  // refuses a remote pin for such a workflow; an older version published
  // before that check still runs where its caller is waiting.
  if (constraint.mode === "colocate" || webhookHoldsResponse(event)) return runHere()

  const host = await resolveWorkflowExecutionHost(
    {
      workflowId: event.workflowId,
      deploymentId: resolved.deployment.id,
      expectedVersionDigest: resolved.version.digest,
      constraint,
      maxUnits: resolved.version.definition.settings.concurrency,
    },
    deps
  )
  if (host.kind === "local") return runHere()

  const handoff: Parameters<PlacedTriggerDeps["claimHandoff"]> = [
    occurrence,
    {
      accountId: deps.accountId(),
      domain: "schedule-handoff",
      targetRef: host.ref,
      kind: "workflow.trigger",
      payload: {
        deploymentId: resolved.deployment.id,
        expectedVersionDigest: resolved.version.digest,
        trigger: event,
      },
      idempotencyKey:
        idempotencyKey ?? `${input.caller ?? "workflow-handoff"}:${crypto.randomUUID()}`,
      label: event.workflowId,
    },
    async () => {
      const { versionId } = await deps.assertDeployed(resolved.deployment)
      // The handoff pins a version the other Host may no longer be given.
      if (versionId !== resolved.version.id) throw new DeploymentMovedError()
      // The target reads its own row, not the pause set on this Host.
      await deps.assertNotPaused({
        workflowId: event.workflowId,
        triggerId: event.triggerId,
        triggeredBy: input.triggeredBy,
      })
      return input.admissionCheck?.()
    },
  ]
  let claimed: Awaited<ReturnType<PlacedTriggerDeps["claimHandoff"]>>
  try {
    claimed = await deps.claimHandoff(...handoff)
  } catch (error) {
    if (error instanceof DeploymentMovedError)
      return dispatchPlacedWorkflowTrigger(input, overrides)
    throw error
  }
  return claimed.kind === "here" ? runHere() : handedOver(claimed.row, !claimed.created)
}

export interface ResolveWorkflowExecutionHostInput {
  workflowId: string
  deploymentId: string
  /** Digest of the immutable version the work must run. */
  expectedVersionDigest: string
  constraint: PlacementConstraint
  /** This Host's capacity for the workflow (its version's `settings.concurrency`). */
  maxUnits: number
}

export type WorkflowExecutionHost = { kind: "local" } | { kind: "remote"; ref: string }

/**
 * The Run Policy decision shared by every top-level entry that may run
 * elsewhere (published triggers, a Workflow App's async HTTP run): `colocate`
 * and a pin to this Host stay here, a pin elsewhere is honoured without a
 * probe, and `auto` probes the reachable Hosts and lets `selectWorkflowHost`
 * pick by liveness, capacity, load and the exact version digest. When every Host
 * is full the work stays here, where admission queues or refuses it as the
 * workflow's overflow policy says.
 */
export async function resolveWorkflowExecutionHost(
  input: ResolveWorkflowExecutionHostInput,
  deps: Pick<
    PlacedTriggerDeps,
    "getLocalActiveUnits" | "listRemoteHosts" | "probeRemote" | "localHostRef" | "now"
  >
): Promise<WorkflowExecutionHost> {
  const { constraint } = input
  if (constraint.mode === "colocate") return { kind: "local" }
  // A pinned target is an operator decision, not a best-effort candidate.
  // Persist the occurrence before attempting transport so an offline Host or
  // a temporarily stale deployment cannot make cron/webhook events disappear.
  // The receiver still validates the exact immutable digest on every retry.
  const localHostRef = deps.localHostRef()
  if (constraint.mode === "pinned") {
    return isLocalWorkflowHostRef(constraint.ref, localHostRef)
      ? { kind: "local" }
      : { kind: "remote", ref: constraint.ref }
  }

  const now = deps.now()
  const localActiveUnits = await deps.getLocalActiveUnits(input.workflowId)
  const local: WorkflowHostCandidate = {
    ref: localHostRef,
    kind: "local",
    liveness: { online: true, lastSeenAt: now, source: "local" },
    provides: [],
    activeUnits: localActiveUnits,
    maxUnits: Math.max(1, input.maxUnits),
    deploymentDigest: input.expectedVersionDigest,
  }
  const refs = await deps.listRemoteHosts()
  const remoteCandidates = await Promise.all(
    refs.map(async ({ ref }): Promise<WorkflowHostCandidate> => {
      try {
        const probe = await deps.probeRemote(ref, {
          deploymentId: input.deploymentId,
          expectedVersionDigest: input.expectedVersionDigest,
        })
        return {
          ref,
          kind: "remote-host",
          liveness: { online: true, lastSeenAt: now, source: "request" },
          provides: [],
          activeUnits: Math.max(0, probe.activeUnits),
          maxUnits: Math.max(1, probe.maxUnits),
          deploymentDigest: probe.deploymentDigest ?? null,
        }
      } catch {
        return {
          ref,
          kind: "remote-host",
          liveness: { online: false, lastSeenAt: 0, source: "request" },
          provides: [],
          activeUnits: 0,
          maxUnits: 1,
          deploymentDigest: null,
        }
      }
    })
  )
  let candidate: PlacementCandidate
  try {
    ;({ candidate } = selectWorkflowHost({
      constraint,
      candidates: [local, ...remoteCandidates],
      expectedDeploymentDigest: input.expectedVersionDigest,
      now,
    }))
  } catch (error) {
    if (error instanceof PlacementWaitingError) return { kind: "local" }
    throw error
  }
  return candidate.kind === "local" ? { kind: "local" } : { kind: "remote", ref: candidate.ref }
}
