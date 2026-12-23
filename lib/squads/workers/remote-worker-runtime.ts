import type {
  AgentEventEnvelope,
  AgentTurnOutcome,
  AgentWorkerManifestV1,
  HandoffEnvelope,
} from "@cognia/agent"
import type { ResolvedAgentExecutionSpec } from "@cognia/agent-config-types/agent-execution"
import { sameCredentialRef, sameDeploymentRef } from "@cognia/provider-types/profile-refs"
import { isPlaceable } from "@/lib/placement/liveness"
import { selectPlacement } from "@/lib/placement/select"
import { PlacementWaitingError, type PlacementCandidate } from "@/lib/placement/types"
import type { TeammateExecutionTarget } from "@cognia/plugin-contract/types/agent/agent-team"

export interface RemoteWorkerDescriptor {
  connectionId: string
  /** Derived from the authenticated Companion device identity. */
  hostRef: string
  online: boolean
  activeTurns: number
  lastSeenAt: number
  manifest: AgentWorkerManifestV1
  /** The worker finishes what it runs and takes nothing new until it reconnects. */
  draining?: boolean
}

export interface RemoteWorkerRequirements {
  requiredPolicyCapability?: string
  spec: ResolvedAgentExecutionSpec
  workspaceBindingRef: string
  requiredSandboxCapabilities: readonly string[]
}

export type RemoteWorkerPlacementReason =
  | "worker_offline"
  | "execution_profile_missing"
  | "runtime_mismatch"
  | "model_mismatch"
  | "deployment_mismatch"
  | "capability_mismatch"
  | "credential_missing"
  | "task_workspace_unavailable"
  | "workspace_missing"
  | "sandbox_mismatch"
  | "capacity_exhausted"
  | "worker_draining"

export class RemoteWorkerWaitingError extends Error {
  constructor(
    readonly reason: "pinned_host_offline" | "no_compatible_capacity",
    readonly hostRef?: string,
    readonly placementReason?: RemoteWorkerPlacementReason
  ) {
    super(
      reason === "pinned_host_offline"
        ? `Pinned execution worker is offline: ${hostRef ?? "unknown"}`
        : placementReason === "worker_draining"
          ? "The compatible execution worker is pausing and takes no new work"
          : "No compatible execution worker has available capacity"
    )
    this.name = "RemoteWorkerWaitingError"
  }

  /**
   * The code a waiting child records. A worker that is pausing has room again
   * once it is back, which a person cannot tell from a missing one.
   */
  get waitingReason(): "pinned_host_offline" | "no_compatible_capacity" | "worker_draining" {
    return this.placementReason === "worker_draining" ? "worker_draining" : this.reason
  }
}

export function evaluateRemoteWorkerPlacement(
  worker: RemoteWorkerDescriptor,
  requirements: RemoteWorkerRequirements
): { ready: true } | { ready: false; reason: RemoteWorkerPlacementReason } {
  const manifest = worker.manifest
  const profile = manifest.executionProfile
  const spec = requirements.spec
  // A worker's socket is the strongest liveness signal there is, so this goes
  // through the shared judgment rather than reading `online` directly — one
  // definition of reachable across workers, phones, and remote hosts.
  if (
    !isPlaceable(
      { online: worker.online, lastSeenAt: worker.lastSeenAt, source: "socket" },
      Date.now()
    )
  ) {
    return { ready: false, reason: "worker_offline" }
  }
  if (!profile) return { ready: false, reason: "execution_profile_missing" }
  if (
    requirements.requiredPolicyCapability &&
    !manifest.hardCapabilities.includes(requirements.requiredPolicyCapability)
  ) {
    return { ready: false, reason: "capability_mismatch" }
  }
  if (profile.runtimeAdapter !== spec.runtimeAdapter) {
    return { ready: false, reason: "runtime_mismatch" }
  }
  const requestedModels = Object.values(spec.modelBindings).filter(
    (model): model is string => typeof model === "string" && model !== "inherit"
  )
  const workerModels = new Set(Object.values(profile.modelBindings))
  if (requestedModels.some((model) => !workerModels.has(model))) {
    return { ready: false, reason: "model_mismatch" }
  }
  // Both sides name refs canonically (`@cognia/provider-types/profile-refs`):
  // a worker that still advertises `provider:<id>` serves deployment `<id>`.
  const deploymentRef = spec.deploymentRef
  if (
    deploymentRef &&
    !profile.deploymentRefs.some((ref) => sameDeploymentRef(ref, deploymentRef))
  ) {
    return { ready: false, reason: "deployment_mismatch" }
  }
  if (
    spec.capabilities.effective.some((capability) => !profile.capabilities.includes(capability))
  ) {
    return { ready: false, reason: "capability_mismatch" }
  }
  const credentialRef = spec.credential?.profileRef
  if (
    credentialRef &&
    !manifest.credentialProfileRefs.some((ref) => sameCredentialRef(ref, credentialRef))
  ) {
    return { ready: false, reason: "credential_missing" }
  }
  if (!manifest.taskWorkspace.enabled) {
    return { ready: false, reason: "task_workspace_unavailable" }
  }
  if (!manifest.workspaceBindingRefs.includes(requirements.workspaceBindingRef)) {
    return { ready: false, reason: "workspace_missing" }
  }
  if (
    requirements.requiredSandboxCapabilities.some(
      (capability) => !manifest.sandbox.capabilities.includes(capability)
    )
  ) {
    return { ready: false, reason: "sandbox_mismatch" }
  }
  if (worker.draining) return { ready: false, reason: "worker_draining" }
  if (worker.activeTurns >= manifest.maxActiveTurns) {
    return { ready: false, reason: "capacity_exhausted" }
  }
  return { ready: true }
}

/**
 * Project a worker onto the shared placement vocabulary.
 *
 * Only the fields the shared selector reads: identity, liveness, and load.
 * Compatibility stays with {@link evaluateRemoteWorkerPlacement}, whose eleven
 * reasons are persisted on `AgentTeamChildRun.placementReason` and therefore
 * cannot be flattened into the generic ones.
 */
function asPlacementCandidate(worker: RemoteWorkerDescriptor): PlacementCandidate {
  return {
    ref: worker.hostRef,
    kind: "worker",
    liveness: { online: worker.online, lastSeenAt: worker.lastSeenAt, source: "socket" },
    provides: [],
    activeUnits: worker.activeTurns,
    maxUnits: worker.manifest.maxActiveTurns,
  }
}

export function selectRemoteWorker(
  workers: readonly RemoteWorkerDescriptor[],
  target: Exclude<TeammateExecutionTarget, { mode: "colocate" }>,
  requirements: RemoteWorkerRequirements
): RemoteWorkerDescriptor {
  const byRef = new Map(workers.map((worker) => [worker.hostRef, worker]))
  const verdicts = new Map<string, ReturnType<typeof evaluateRemoteWorkerPlacement>>()
  const pinnedRef = target.mode === "pinned" ? target.hostRef : undefined
  const constraint =
    pinnedRef !== undefined
      ? ({ mode: "pinned", ref: pinnedRef } as const)
      : ({ mode: "auto" } as const)

  try {
    // The shared selector owns ordering, the lexicographic tiebreak that keeps
    // two hosts from picking different targets for the same placement, and the
    // waiting-is-not-failure distinction. Worker compatibility stays here.
    const selection = selectPlacement(
      workers.map(asPlacementCandidate),
      constraint,
      [],
      Date.now(),
      {
        evaluate: (candidate) => {
          const worker = byRef.get(candidate.ref)!
          const verdict = evaluateRemoteWorkerPlacement(worker, requirements)
          verdicts.set(candidate.ref, verdict)
          return verdict.ready
            ? { ready: true }
            : {
                ready: false,
                reason: verdict.reason === "worker_offline" ? "offline" : "capability_mismatch",
              }
        },
      }
    )
    return byRef.get(selection.candidate.ref)!
  } catch (error) {
    if (!(error instanceof PlacementWaitingError)) throw error
    const reason = error.ref ? verdicts.get(error.ref) : undefined
    const refusals = [...verdicts.values()].flatMap((verdict) =>
      verdict.ready ? [] : [verdict.reason]
    )
    const placementReason =
      reason && !reason.ready
        ? reason.reason
        : // Draining is judged after compatibility, so this worker would do.
          !error.ref &&
            refusals.includes("worker_draining") &&
            !refusals.includes("capacity_exhausted")
          ? "worker_draining"
          : undefined
    if (error.waiting === "pinned_candidate_unavailable") {
      throw new RemoteWorkerWaitingError("pinned_host_offline", pinnedRef)
    }
    throw new RemoteWorkerWaitingError(
      "no_compatible_capacity",
      error.ref ?? pinnedRef,
      placementReason
    )
  }
}

export interface RemoteWorkerRunInput {
  hostRef: string
  handoff: HandoffEnvelope
  commandId: string
  dispatchEpoch?: number
  /** Brain-local lease bookkeeping; only the remaining TTL goes on the wire. */
  fence?: RemoteWorkerLease
  placementRequirements?: RemoteWorkerRequirements
  /** Existing session used only by checkpoint-gated disconnect/restart recovery. */
  recoverySessionId?: string
  lastRemoteEventId?: string
  prompt: string
  maxSteps?: number
  signal?: AbortSignal
  onSession(sessionId: string): Promise<void> | void
  onEvent(event: AgentEventEnvelope): Promise<void> | void
  onControl(control: RemoteWorkerTurnControl): Promise<void> | void
  /** Turn completion precedes disposal/cleanup; it does not acknowledge stop. */
  onTurnCompleted?(): void
  /**
   * Called as soon as a turn's strict receipt is verified, before any later
   * cleanup (event drain, close) can fail the run: the proof must reach the
   * durable record even when the run itself then rejects. For a run that failed
   * with its turn still open, the receipt arrives after the run has rejected.
   */
  onDisposalProof?(proof: import("@cognia/agent-orchestration").StopProof): Promise<void> | void
}

/**
 * A pause answer: `false` unconfirmed, `true` stopped without a receipt (an old
 * Worker whose turn ended), a `StopProof` confirmed and safe to checkpoint, or
 * a proof whose turn left unprojected events, so the stop is proven but a
 * checkpoint is not safe.
 */
export type RemoteWorkerPauseResult =
  | boolean
  | import("@cognia/agent-orchestration").StopProof
  | { proof: import("@cognia/agent-orchestration").StopProof; checkpointSafe: false }

export interface RemoteWorkerTurnControl {
  steer(message: string, commandId: string): Promise<void>
  pause(commandId: string): Promise<RemoteWorkerPauseResult>
  renew?(lease: RemoteWorkerLease): Promise<void>
  terminate(commandId: string): Promise<void | import("@cognia/agent-orchestration").StopProof>
}

export interface RemoteWorkerLease {
  childRunId: string
  dispatchEpoch: number
  lastRenewalSentAt: number
  leaseTtlMs: number
}

/**
 * A terminal turn outcome plus whether the worker still needs operator action.
 *
 * A turn outcome is always terminal (ADR-0142): the SDK deliberately has no
 * "waiting" status, because a turn blocked on a permission has not ended. But a
 * remote worker *can* finish a turn and still be holding unresolved permissions
 * or elicitations, and the dispatcher has to project that as `needs_input`
 * rather than as a plain failure. The host reports it on the session, so the
 * pool reads it there and reports it here.
 */
export interface RemoteWorkerOutcome extends AgentTurnOutcome {
  recoveryRequired?: boolean
  /**
   * A completed turn still
   * projects its result without this field, but its executor remains
   * unconfirmed (waitingReason/stop = stop_unconfirmed) and cannot be replayed.
   * Only the worker can acknowledge closed admission and empty TOOL groups.
   */
  disposalProof?: import("@cognia/agent-orchestration").StopProof
}

export interface RemoteWorkerRuntime {
  listWorkers(): readonly RemoteWorkerDescriptor[]
  run(input: RemoteWorkerRunInput): Promise<RemoteWorkerOutcome>
}

let runtime: RemoteWorkerRuntime | undefined
const runtimeListeners = new Set<() => void>()

function notifyRuntimeChanged(): void {
  for (const listener of [...runtimeListeners]) listener()
}

export function installRemoteWorkerRuntime(next: RemoteWorkerRuntime): () => void {
  runtime = next
  notifyRuntimeChanged()
  return () => {
    if (runtime !== next) return
    runtime = undefined
    notifyRuntimeChanged()
  }
}

export function getRemoteWorkerRuntime(): RemoteWorkerRuntime | undefined {
  return runtime
}

/**
 * Observe whether this host can dispatch to workers at all.
 *
 * Presence of the runtime is the difference between a worker that will receive
 * frames and one that will silently never be dispatched to, so the Fleet UI
 * reads it through `useSyncExternalStore` rather than assuming a host is
 * capable because it accepted an enrollment.
 */
export function subscribeToRemoteWorkerRuntime(listener: () => void): () => void {
  runtimeListeners.add(listener)
  return () => {
    runtimeListeners.delete(listener)
  }
}

/** True when a brain is attached on this host and dispatch can actually run. */
export function isRemoteWorkerDispatchAvailable(): boolean {
  return runtime !== undefined
}

export function __resetRemoteWorkerRuntimeForTesting(): void {
  runtime = undefined
  notifyRuntimeChanged()
}
