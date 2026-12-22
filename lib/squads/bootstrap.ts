/**
 * The ordered Squad bootstrap (ADR-0169).
 *
 * One runtime means one boot sequence, and the order is the contract:
 *
 *   1. hydrate       Squad definitions come out of the account database and
 *                    are migrated onto the current definition contract.
 *   2. adapters      The runtime deps, the review gate and the control plane
 *                    are installed. From here `startSquadRun` can dispatch.
 *   3. recover       Pending interrupts are reconciled, then every durable run
 *                    that was live when the process died is recovered, and
 *                    every delegation still parked for an approval comes back.
 *   4. ready         The readiness signal flips. Launch seams wait on it.
 *
 * Recovery before hydration would resume runs over definitions that are still
 * arriving. Dispatch before adapters would throw "runtime not configured" at
 * the first click. Each stage therefore awaits the one before it, and a launch that arrives early
 * is refused with `runtime_not_ready` rather than raced.
 *
 * The bootstrap is keyed on the unlocked account: switching accounts disposes
 * it and starts a new one against the database that is selected now.
 *
 * Every collaborator is injectable so the sequence is testable without the
 * Agent-Team graph. Defaults are dynamic imports for the same reason.
 */

import {
  setAgentTeamBindingCandidateResolver,
  startAgentTeamDexieBridge,
  whenAgentTeamDexieBridgeHydrated,
} from "@/stores/squads/agent-team-store/dexie-bridge"
import type { SquadBindingCandidates } from "./definition-contract"
import { bootReplayAllowed, whenBootReplayAllowed } from "@/lib/runtime/boot-replay"
import type { RecoveryOutcome } from "@cognia/agent-orchestration/coordinator"
import type { RestoreParkedDelegationsResult } from "./delegation-orchestrator"

export type SquadBootstrapStage = "hydrate" | "adapters" | "recover" | "ready"

export type SquadRuntimeState = "idle" | "starting" | "ready" | "failed"

export interface SquadBootstrapOutcome {
  ok: boolean
  /** The stage that failed, when `ok` is false. */
  failedStage?: SquadBootstrapStage
  recovered?: RecoveryOutcome[]
  recoveries?: { armed: number; alreadyPending: number }
  /** The parked delegations put back, when reading them succeeded. */
  parkedDelegations?: RestoreParkedDelegationsResult
  /**
   * True when the parked delegations could not be read. Not fatal: Squads run
   * without them, and the rows stay for the next start.
   */
  parkedDelegationsFailed?: boolean
  /**
   * Boot replays were held (ADR-0260 §4): the runtime is ready for new runs,
   * and the durable-run recovery and recovery arming run once they may.
   */
  bootReplayHeld?: boolean
  durationMs: number
}

export interface SquadBootstrapDeps {
  /** Starts the Dexie mirror. Returns its disposer. */
  startBridge?: () => () => void
  /** Settles when the mirror's hydration and definition migration are done. */
  whenHydrated?: () => Promise<void>
  setCandidateResolver?: (
    resolver: ((projectId: string | undefined) => Promise<SquadBindingCandidates>) | undefined
  ) => void
  resolveCandidates?: (projectId: string | undefined) => Promise<SquadBindingCandidates>
  /** Installs the runtime deps (`configureAgentTeamRuntime(buildAgentTeamRuntimeDeps())`). */
  installAdapters?: () => Promise<void> | void
  recoverInterrupts?: (now: number) => Promise<void>
  recoverRuns?: (signal: AbortSignal) => Promise<RecoveryOutcome[]>
  /** Re-raise the `team_recovery` interrupt of every parked run that lacks one. */
  armRecoveries?: () => Promise<{ armed: number; alreadyPending: number }>
  /** How many runs a held recovery would consider, for the paused count. */
  countRecoveryCandidates?: () => Promise<number>
  /** Put the delegations parked for an approval back (`restoreParkedDelegations`). */
  restoreParkedDelegations?: () => Promise<RestoreParkedDelegationsResult>
  /** Watch the stacked pull requests Squads published; returns the stop. */
  watchPullRequests?: () => Promise<() => void>
  onStage?: (stage: SquadBootstrapStage) => void
  now?: () => number
}

export interface SquadBootstrapHandle {
  done: Promise<SquadBootstrapOutcome>
  /** Stops the mirror and returns the runtime to `idle`. */
  dispose: () => void
}

let state: SquadRuntimeState = "idle"
let generation = 0
/**
 * The one bridge this process runs. The bridge module is a singleton that
 * answers "already started" with a no-op disposer, so two bootstraps racing
 * through an awaited import could start one bridge and then dispose it from
 * the run that lost (React Strict Mode mounts an effect twice, an account
 * switch mounts a new run before the old one has finished starting). Holding
 * the disposer here and starting the bridge SYNCHRONOUSLY at the top of a run
 * removes the window: the previous bridge is gone before the next one starts.
 */
let activeBridgeDisposer: (() => void) | undefined
let activeRecoveryController: AbortController | undefined
let readySignal: { promise: Promise<boolean>; resolve: (ready: boolean) => void } = signal()

function signal() {
  let resolve!: (ready: boolean) => void
  const promise = new Promise<boolean>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

export function getSquadRuntimeState(): SquadRuntimeState {
  return state
}

/**
 * Whether a launch may dispatch now.
 *
 * `idle` counts as ready: a process that never ran the bootstrap (the CLI, a
 * headless host, a unit test) owns its own configuration and must not be
 * refused by a signal nothing will ever flip.
 */
export function isSquadRuntimeReady(): boolean {
  return state === "ready" || state === "idle"
}

/**
 * Resolves `true` once the runtime can dispatch, `false` when the bootstrap
 * failed or did not finish within `timeoutMs`. Never throws.
 */
export function awaitSquadRuntimeReady(timeoutMs = 15_000): Promise<boolean> {
  if (isSquadRuntimeReady()) return Promise.resolve(true)
  if (state === "failed") return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    void readySignal.promise.then((ready) => {
      clearTimeout(timer)
      resolve(ready)
    })
  })
}

export function __resetSquadBootstrapForTesting(): void {
  state = "idle"
  generation += 1
  readySignal = signal()
  activeBridgeDisposer?.()
  activeBridgeDisposer = undefined
  activeRecoveryController?.abort()
  activeRecoveryController = undefined
}

async function defaultWhenHydrated(): Promise<void> {
  await whenAgentTeamDexieBridgeHydrated()
}

async function defaultResolveCandidates(
  projectId: string | undefined
): Promise<SquadBindingCandidates> {
  if (!projectId) return {}
  const [{ resolveSquadBindingCandidates }, { getDb }] = await Promise.all([
    import("./binding-candidates"),
    import("@/lib/db/schema"),
  ])
  const project = await getDb().projects.get(projectId)
  return resolveSquadBindingCandidates(project)
}

async function defaultInstallAdapters(): Promise<void> {
  const [
    { configureAgentTeamRuntime },
    { buildAgentTeamRuntimeDeps },
    { installStackDeliveryNotificationActions },
  ] = await Promise.all([
    import("@/lib/squads/squad/squad-lifecycle-runner"),
    import("@/lib/squads/agent-team-runtime-deps"),
    import("@/lib/squads/delivery/github-delivery-adapter"),
  ])
  configureAgentTeamRuntime(buildAgentTeamRuntimeDeps())
  installStackDeliveryNotificationActions()
}

async function defaultRecoverInterrupts(now: number): Promise<void> {
  const { recoverPendingRunInterrupts } = await import("@/lib/execution/run-control")
  await recoverPendingRunInterrupts(now, { releaseForeignWaiterClaims: false })
}

async function defaultRecoverRuns(signal: AbortSignal) {
  const { recoverSquadRuns } = await import("./durable/recover-squad-runs")
  return recoverSquadRuns({ signal })
}

async function defaultArmRecoveries() {
  const { armPendingTeamRecoveries } = await import("@/lib/squads/durable/team-recovery")
  return armPendingTeamRecoveries()
}

async function defaultCountRecoveryCandidates(): Promise<number> {
  const { listAgentTeamRecoveryCandidates } = await import("@/lib/db/agent-team-runtime")
  return (await listAgentTeamRecoveryCandidates()).length
}

async function defaultWatchPullRequests() {
  const { startStackPrWatch } = await import("./pr-feedback/stack-watch")
  return startStackPrWatch()
}

async function defaultRestoreParkedDelegations() {
  const { restoreParkedDelegations } = await import("./delegation-orchestrator")
  return restoreParkedDelegations()
}

/**
 * Run the bootstrap. Calling it again disposes the previous run first, so the
 * account-keyed initializer can simply call it on every key change.
 */
export function runSquadBootstrap(deps: SquadBootstrapDeps = {}): SquadBootstrapHandle {
  const now = deps.now ?? Date.now
  const startedAt = now()
  const myGeneration = ++generation
  activeRecoveryController?.abort()
  const recoveryController = new AbortController()
  activeRecoveryController = recoveryController
  const stale = () => myGeneration !== generation
  // After recovery, so a rework the last process left is read as it ended, and
  // held with it: feedback starts runs. Squads work without it.
  const watchPullRequests = async () => {
    try {
      const stop = await (deps.watchPullRequests ?? defaultWatchPullRequests)()
      if (stale() || recoveryController.signal.aborted) stop()
      else recoveryController.signal.addEventListener("abort", stop, { once: true })
    } catch (error) {
      console.warn("stacked PR watch failed", { error })
    }
  }
  state = "starting"
  readySignal = signal()
  const mySignal = readySignal

  const stage = (s: SquadBootstrapStage) => deps.onStage?.(s)

  // Synchronous, before any await: the previous bridge is disposed and the new
  // one started in the same turn, so no other run can observe a half state.
  stage("hydrate")
  activeBridgeDisposer?.()
  activeBridgeDisposer = undefined
  ;(deps.setCandidateResolver ?? setAgentTeamBindingCandidateResolver)(
    deps.resolveCandidates ?? defaultResolveCandidates
  )
  const disposeBridge: () => void = (deps.startBridge ?? startAgentTeamDexieBridge)()
  activeBridgeDisposer = disposeBridge

  const finish = (outcome: Omit<SquadBootstrapOutcome, "durationMs">): SquadBootstrapOutcome => {
    if (!stale()) {
      state = outcome.ok ? "ready" : "failed"
      mySignal.resolve(outcome.ok)
    }
    return { ...outcome, durationMs: now() - startedAt }
  }

  const done = (async (): Promise<SquadBootstrapOutcome> => {
    let current: SquadBootstrapStage = "hydrate"
    try {
      await (deps.whenHydrated ?? defaultWhenHydrated)()
      if (stale()) return finish({ ok: false, failedStage: current })

      current = "adapters"
      stage("adapters")
      await (deps.installAdapters ?? defaultInstallAdapters)()
      if (stale()) return finish({ ok: false, failedStage: current })

      current = "recover"
      stage("recover")
      // Settling approvals replays nothing, so it runs even while held.
      await (deps.recoverInterrupts ?? defaultRecoverInterrupts)(now())
      if (stale()) return finish({ ok: false, failedStage: current })
      const replay = async () => {
        const recovered = await (deps.recoverRuns ?? defaultRecoverRuns)(recoveryController.signal)
        if (stale()) return { recovered }
        // After the coordinator's own pass, so a run it just parked is included.
        const recoveries = await (deps.armRecoveries ?? defaultArmRecoveries)()
        if (!stale()) await watchPullRequests()
        return { recovered, recoveries }
      }
      const bootReplayHeld = !bootReplayAllowed()
      let replayed: Pick<SquadBootstrapOutcome, "recovered" | "recoveries"> = {}
      if (bootReplayHeld) {
        void whenBootReplayAllowed(
          "squad-recovery",
          deps.countRecoveryCandidates ?? defaultCountRecoveryCandidates
        )
          .then(() => (stale() || recoveryController.signal.aborted ? undefined : replay()))
          .catch(() => undefined)
      } else {
        replayed = await replay()
        if (stale()) return finish({ ok: false, failedStage: current, ...replayed })
      }
      // After hydration, so a parked delegation whose Squad is gone is told
      // apart, and after the adapters, so approving one can dispatch it.
      let parkedDelegations: RestoreParkedDelegationsResult | undefined
      try {
        parkedDelegations = await (
          deps.restoreParkedDelegations ?? defaultRestoreParkedDelegations
        )()
      } catch {
        parkedDelegations = undefined
      }
      if (stale()) return finish({ ok: false, failedStage: current, ...replayed })

      stage("ready")
      return finish({
        ok: true,
        ...replayed,
        ...(bootReplayHeld ? { bootReplayHeld } : {}),
        ...(parkedDelegations ? { parkedDelegations } : { parkedDelegationsFailed: true }),
      })
    } catch {
      return finish({ ok: false, failedStage: current })
    }
  })()

  return {
    done,
    dispose: () => {
      recoveryController.abort()
      if (activeRecoveryController === recoveryController) activeRecoveryController = undefined
      if (activeBridgeDisposer === disposeBridge) activeBridgeDisposer = undefined
      disposeBridge()
      if (!stale()) {
        generation += 1
        state = "idle"
        mySignal.resolve(false)
        readySignal = signal()
      }
    },
  }
}
