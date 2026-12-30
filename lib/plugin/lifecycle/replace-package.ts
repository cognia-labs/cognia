/**
 * Replace the package under one or more plugins, the way ADR-0258 says every
 * environment must: stop what is running, swap the package, register the
 * manifest now on disk, and bring each plugin back to the state it was in.
 *
 * The CLI update (`cli/src/plugin/host.ts` `replaceDiskPlugin`), the headless
 * Host's reconcile (`cli/src/serve/plugin-runtime-adapter.ts`), the package
 * changes a paired device asks a Host for
 * (`lib/plugin/lifecycle/host-package-change.ts`), a cogpack carried to a
 * Host (`lib/plugin/cogpack/transfer-install.ts`) and files this desktop
 * writes itself, "Load unpacked" and a cogpack's embedded members
 * (`replaceLocalPluginPackages` in `lib/plugin/local/install-from-directory.ts`),
 * all run through here, so they cannot disagree about what "the state it was
 * in" means:
 *
 * - a plugin's runtime state is read before teardown and restored afterwards
 *   (`runtime-state.ts`), never replaced by a blanket enable;
 * - a plugin whose durable intent is `disabled` is never started, whatever it
 *   was doing;
 * - a plugin that was not installed before comes up in `whenNew` (stopped
 *   unless the caller says otherwise);
 * - several plugins replaced together may depend on each other: dependents
 *   stop first, every manifest is registered before anything starts, and
 *   dependencies start first. The graph reservations the operation holds stay
 *   held until the end, so everybody else's dependents wait while its own
 *   members may start;
 * - a commit that fails leaves every package where it was and puts back
 *   exactly what was running; a commit that cannot put a package back says
 *   so with {@link PluginPackageUnsettledError}, and that plugin stays stopped.
 */

import type { PluginGraphReservation } from "@/lib/plugin/core/lifecycle-coordinator"
import type { PluginIntent } from "@/lib/plugin/core/lifecycle-state"
import { resolveLoadOrder } from "@/lib/plugin/core/load-order"
import type { PluginManifest, PluginStatus } from "@cognia/plugin-contract/types/plugin/index"

import {
  isPluginRuntimeStopped,
  quiesceRuntime,
  restoreRuntimeState,
  runtimeResumeStateOf,
  type RuntimeResumeState,
  type RuntimeStateOwner,
} from "./runtime-state"

/** Thrown before committing a package swap when an old runtime stayed dirty or live. */
export class PluginRuntimeDirtyError extends Error {
  readonly code = "plugin_runtime_dirty"

  constructor(readonly pluginId: string) {
    super(
      `Plugin ${pluginId} still has live or unresolved runtime resources; a restart or cleanup is required before replacing its package`
    )
    this.name = "PluginRuntimeDirtyError"
  }
}

/**
 * Thrown by a commit that failed and could not put a plugin's package back.
 * What is on disk is no longer what its runtime was running, so the runtime
 * is left stopped instead of restored.
 */
export class PluginPackageUnsettledError extends Error {
  readonly code = "plugin_package_unsettled"

  constructor(
    readonly pluginId: string,
    detail: string,
    options?: { cause?: unknown }
  ) {
    super(detail, options)
    this.name = "PluginPackageUnsettledError"
  }
}

/** The manifest fields that say which plugins one needs running before it. */
export type PluginGraphManifest = Pick<
  PluginManifest,
  "dependencies" | "requiresServices" | "providesServices"
>

/** What a replacement needs from the plugin manager. `PluginManager` satisfies it through {@link packageOwnerOf}. */
export interface PackageReplacementOwner extends RuntimeStateOwner {
  /** The plugin's status in the runtime store; `undefined` when it is not installed. */
  statusOf(pluginId: string): PluginStatus | string | undefined
  /** The manifest registered for the plugin now, for ordering several of them. */
  manifestOf?(pluginId: string): PluginGraphManifest | undefined
  /** The plugin's durable intent, when the host records one. */
  intentOf?(pluginId: string): Promise<PluginIntent | undefined>
  /**
   * Record that this plugin's package changed but its runtime could not come
   * back, so every management surface asks for a restart; without a message,
   * that it did come back.
   */
  setRestartRequired?(pluginId: string, message?: string): Promise<void>
  /** Confirm the runtime has neither live status, dirty lifecycle state, nor held leases. */
  isRuntimeStopped?(pluginId: string): Promise<boolean>
  reservePluginRuntimeGraph(pluginId: string): PluginGraphReservation
  releasePluginRuntimeGraph(reservation: PluginGraphReservation): unknown
  /** Serialize package I/O with activation of the same plugin. */
  withPluginPackageMutation<T>(pluginId: string, operation: () => Promise<T>): Promise<T>
}

export interface PackageReplacementRequest<T> {
  /** Every plugin the commit may replace. */
  pluginIds: readonly string[]
  /** Swap the packages on disk. Runs with every listed plugin stopped. */
  commit: () => Promise<T>
  /** Which plugins the commit replaced; the rest keep their old package. Defaults to all. */
  replaced?: (result: T) => readonly string[]
  /** Make the manager hold the manifest now on disk for `pluginId`. */
  register: (pluginId: string, result: T) => Promise<void>
  /** The state a plugin that was not installed before comes up in. */
  whenNew?: RuntimeResumeState
  /** Lifecycle reason recorded for the stop and the restart. */
  reason: string
}

export interface PackageReplacementOutcome<T> {
  result: T
  /** The state each replaced plugin was brought to. */
  runtime: Record<string, RuntimeResumeState>
  /**
   * Plugins whose package changed but which could not be registered or
   * restarted, and unchanged ones that could not be put back. A changed one is
   * left stopped and marked as needing a restart; the caller reports them.
   */
  failures: Array<{ pluginId: string; error: unknown }>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface Prior {
  pluginId: string
  status: PluginStatus | string | undefined
  running: RuntimeResumeState
  target: RuntimeResumeState
}

async function priorOf(
  owner: PackageReplacementOwner,
  pluginId: string,
  whenNew: RuntimeResumeState
): Promise<Prior> {
  const status = owner.statusOf(pluginId)
  const running = runtimeResumeStateOf(status)
  const intent = await owner.intentOf?.(pluginId)
  const target = intent === "disabled" ? "stopped" : status === undefined ? whenNew : running
  return { pluginId, status, running, target }
}

/**
 * `pluginIds` with every plugin after the listed ones it needs, by the
 * manifests registered now. Members of a cycle keep the request's order; the
 * lifecycle refuses to start them with its own error.
 */
function dependencyOrder(owner: PackageReplacementOwner, pluginIds: readonly string[]): string[] {
  if (pluginIds.length < 2 || !owner.manifestOf) return [...pluginIds]
  const manifests = new Map(pluginIds.map((id) => [id, owner.manifestOf?.(id)]))
  const { order } = resolveLoadOrder(
    pluginIds.map((id) => {
      const { dependencies = {}, requiresServices = {} } = manifests.get(id) ?? {}
      const needed = pluginIds.filter(
        (other) =>
          other !== id &&
          (Object.hasOwn(dependencies, other) ||
            Object.keys(manifests.get(other)?.providesServices ?? {}).some((service) =>
              Object.hasOwn(requiresServices, service)
            ))
      )
      // Only the order is asked for: versions and statuses are the lifecycle's to judge.
      return {
        id,
        version: "0.0.0",
        status: "installed" as const,
        dependencies: Object.fromEntries(needed.map((other) => [other, "*"])),
      }
    })
  )
  return [...order, ...pluginIds.filter((id) => !order.includes(id))]
}

/**
 * The owner's lifecycle calls, made as the operation that holds `reservations`.
 * A plugin's own reservation never gates itself, so it is left out.
 */
function asOperation(
  owner: PackageReplacementOwner,
  reservations: readonly PluginGraphReservation[]
): RuntimeStateOwner {
  const held = (pluginId: string): [] | [{ reservations: PluginGraphReservation[] }] => {
    const others = reservations.filter((reservation) => reservation.pluginId !== pluginId)
    return others.length > 0 ? [{ reservations: others }] : []
  }
  return {
    statusOf: (pluginId) => owner.statusOf(pluginId),
    enablePlugin: (pluginId, reason) => owner.enablePlugin(pluginId, reason, ...held(pluginId)),
    disablePlugin: (pluginId, reason, options) =>
      owner.disablePlugin(pluginId, reason, { ...options, ...held(pluginId)[0] }),
    suspendPlugin: (pluginId, reason) => owner.suspendPlugin(pluginId, reason, ...held(pluginId)),
    loadPlugin: (pluginId) => owner.loadPlugin(pluginId),
    unloadPlugin: (pluginId, options) =>
      owner.unloadPlugin(pluginId, { ...options, ...held(pluginId)[0] }),
  }
}

/** Run `operation` holding every plugin's package lock, in a stable order. */
function withPackageLocks<T>(
  owner: PackageReplacementOwner,
  pluginIds: readonly string[],
  operation: () => Promise<T>
): Promise<T> {
  return [...pluginIds]
    .sort()
    .reduceRight<() => Promise<T>>(
      (inner, pluginId) => () => owner.withPluginPackageMutation(pluginId, inner),
      operation
    )()
}

/**
 * The new package stays while its runtime does not: stop whatever a failed
 * start left behind and say that the plugin needs a restart.
 */
async function leaveStopped(
  owner: PackageReplacementOwner,
  operation: RuntimeStateOwner,
  pluginId: string,
  reason: string,
  /** Whether a start was tried; otherwise the plugin is still stopped from before the commit. */
  started: boolean,
  error: unknown
): Promise<void> {
  let message = messageOf(error)
  if (started) {
    try {
      await operation.disablePlugin(pluginId, `${reason}-failed`, { temporary: true })
      await operation.unloadPlugin(pluginId, { temporary: true })
    } catch (stopError) {
      message = `${message}; stopping it also failed: ${messageOf(stopError)}`
    }
  }
  await owner.setRestartRequired?.(pluginId, message)
}

/** Replace several plugins' packages in one commit. */
export async function replacePluginPackages<T>(
  owner: PackageReplacementOwner,
  request: PackageReplacementRequest<T>
): Promise<PackageReplacementOutcome<T>> {
  const pluginIds = [...new Set(request.pluginIds)]
  const whenNew = request.whenNew ?? "stopped"
  const reservations: PluginGraphReservation[] = []
  const operation = asOperation(owner, reservations)
  const restoreRunning = async (
    subset: Prior[]
  ): Promise<Array<{ pluginId: string; error: unknown }>> => {
    const errors: Array<{ pluginId: string; error: unknown }> = []
    for (const prior of subset) {
      try {
        await restoreRuntimeState(
          operation,
          prior.pluginId,
          prior.running,
          `${request.reason}-restore`
        )
      } catch (error) {
        errors.push({ pluginId: prior.pluginId, error })
      }
    }
    return errors
  }
  const verifyStopped = async (pluginId: string): Promise<boolean> =>
    owner.isRuntimeStopped ? owner.isRuntimeStopped(pluginId) : true
  try {
    // Before the first await, so nothing changes state between the two; each
    // hold is recorded as it is taken, so a refused one releases the others.
    for (const pluginId of pluginIds) {
      if (owner.statusOf(pluginId) !== undefined)
        reservations.push(owner.reservePluginRuntimeGraph(pluginId))
    }
    const priors: Prior[] = []
    for (const pluginId of dependencyOrder(owner, pluginIds))
      priors.push(await priorOf(owner, pluginId, whenNew))
    const stoppedPriors: Prior[] = []
    let inFlightQuiesce: Prior | null = null
    let result: T
    try {
      for (const prior of priors.toReversed()) {
        inFlightQuiesce = prior
        await quiesceRuntime(operation, prior.pluginId, prior.running, request.reason)
        // A disabled plugin is inactive but still loaded from the old tree.
        if (prior.status === "disabled")
          await operation.unloadPlugin(prior.pluginId, { temporary: true })
        stoppedPriors.push(prior)
        inFlightQuiesce = null
      }
      result = await withPackageLocks(owner, pluginIds, async () => {
        for (const prior of priors) {
          if (!(await verifyStopped(prior.pluginId))) {
            throw new PluginRuntimeDirtyError(prior.pluginId)
          }
        }
        return request.commit()
      })
    } catch (error) {
      // Neither a dirty runtime nor one whose package the commit left
      // unsettled may be started again on what is now on disk.
      const keepStoppedId =
        error instanceof PluginRuntimeDirtyError || error instanceof PluginPackageUnsettledError
          ? error.pluginId
          : undefined
      const candidates = new Set(stoppedPriors)
      // If a member threw mid-quiesce AFTER transitioning out of its prior running
      // state (e.g. disablePlugin succeeded and unloadPlugin failed cleanly), include
      // it for restore as well.
      if (inFlightQuiesce && inFlightQuiesce.running !== "stopped") {
        const currentState = runtimeResumeStateOf(owner.statusOf(inFlightQuiesce.pluginId))
        if (currentState !== inFlightQuiesce.running) {
          candidates.add(inFlightQuiesce)
        }
      }
      const restorable: Prior[] = []
      const probeFailures: Array<{ pluginId: string; error: unknown }> = []
      for (const prior of priors) {
        if (!candidates.has(prior) || prior.pluginId === keepStoppedId) continue
        try {
          if (!(await verifyStopped(prior.pluginId))) continue
          restorable.push(prior)
        } catch (probeError) {
          probeFailures.push({ pluginId: prior.pluginId, error: probeError })
        }
      }
      const restoreFailures = [...probeFailures, ...(await restoreRunning(restorable))]
      if (error instanceof PluginPackageUnsettledError)
        await owner.setRestartRequired?.(error.pluginId, error.message)
      if (restoreFailures.length > 0) {
        const restoreErrors = restoreFailures.map((entry) => entry.error)
        throw new AggregateError(
          [error, ...restoreErrors],
          `${messageOf(error)}; restoring the previous runtime also failed: ${restoreErrors.map(messageOf).join("; ")}`
        )
      }
      throw error
    }

    const replaced = new Set(request.replaced ? request.replaced(result) : pluginIds)
    const runtime: Record<string, RuntimeResumeState> = {}
    const failures: PackageReplacementOutcome<T>["failures"] = []
    const down = new Set<string>()
    const fail = (pluginId: string, error: unknown) => {
      failures.push({ pluginId, error })
      down.add(pluginId)
    }
    for (const { pluginId } of priors) {
      if (!replaced.has(pluginId)) continue
      try {
        await request.register(pluginId, result)
      } catch (error) {
        fail(pluginId, error)
      }
    }
    const byId = new Map(priors.map((prior) => [prior.pluginId, prior]))
    const started = new Set<string>()
    // Ordered again: a new package may depend on other members than the old one.
    for (const pluginId of dependencyOrder(owner, pluginIds)) {
      if (down.has(pluginId)) continue
      const prior = byId.get(pluginId)!
      const changed = replaced.has(pluginId)
      // A plugin the commit left alone still has its old package: put back
      // what was running.
      const state = changed ? prior.target : prior.running
      try {
        const missing = Object.keys(owner.manifestOf?.(pluginId)?.dependencies ?? {}).find((id) =>
          down.has(id)
        )
        // Starting it would start the failed dependency along with it.
        if (missing && (state === "enabled" || state === "suspended"))
          throw new Error(`${pluginId} was not started: its dependency ${missing} is not running`)
        started.add(pluginId)
        await restoreRuntimeState(
          operation,
          pluginId,
          state,
          changed ? request.reason : `${request.reason}-restore`
        )
        if (changed) {
          runtime[pluginId] = state
          await owner.setRestartRequired?.(pluginId)
        }
      } catch (error) {
        fail(pluginId, error)
      }
    }
    for (const { pluginId, error } of failures.toReversed()) {
      if (replaced.has(pluginId))
        await leaveStopped(owner, operation, pluginId, request.reason, started.has(pluginId), error)
    }
    return { result, runtime, failures }
  } finally {
    for (const reservation of reservations) owner.releasePluginRuntimeGraph(reservation)
  }
}

/**
 * Replace one plugin's package. A failure after the commit is thrown as it
 * came, with the new package in place, its runtime stopped and marked as
 * needing a restart; the caller decides how to report it.
 */
export async function replacePluginPackage<T>(
  owner: PackageReplacementOwner,
  request: Omit<PackageReplacementRequest<T>, "pluginIds" | "replaced" | "register"> & {
    pluginId: string
    register: (result: T) => Promise<void>
  }
): Promise<{ result: T; runtime: RuntimeResumeState }> {
  const outcome = await replacePluginPackages(owner, {
    pluginIds: [request.pluginId],
    commit: request.commit,
    register: (_pluginId, result) => request.register(result),
    whenNew: request.whenNew,
    reason: request.reason,
  })
  const failure = outcome.failures[0]
  if (failure) throw failure.error
  return { result: outcome.result, runtime: outcome.runtime[request.pluginId] ?? "stopped" }
}

/** The plugin manager as a {@link PackageReplacementOwner}. */
export function packageOwnerOf(manager: {
  getPlugin(pluginId: string): { status: PluginStatus; manifest?: PluginGraphManifest } | undefined
  getPluginLifecycleState(pluginId: string): Promise<{ intent: PluginIntent; actual?: string }>
  hasUnresolvedActivationResources?(pluginId: string): boolean
  hasActiveActivationLease?(pluginId: string): boolean
  setRestartRequired?(pluginId: string, message?: string): Promise<void>
  enablePlugin: RuntimeStateOwner["enablePlugin"]
  disablePlugin: RuntimeStateOwner["disablePlugin"]
  suspendPlugin: RuntimeStateOwner["suspendPlugin"]
  loadPlugin: RuntimeStateOwner["loadPlugin"]
  unloadPlugin: RuntimeStateOwner["unloadPlugin"]
  reservePluginRuntimeGraph(pluginId: string): PluginGraphReservation
  releasePluginRuntimeGraph(reservation: PluginGraphReservation): unknown
  withPluginPackageMutation<T>(pluginId: string, operation: () => Promise<T>): Promise<T>
}): PackageReplacementOwner {
  return {
    statusOf: (pluginId) => manager.getPlugin(pluginId)?.status,
    manifestOf: (pluginId) => manager.getPlugin(pluginId)?.manifest,
    intentOf: async (pluginId) => (await manager.getPluginLifecycleState(pluginId)).intent,
    isRuntimeStopped: (pluginId) =>
      isPluginRuntimeStopped(
        {
          statusOf: (id) => manager.getPlugin(id)?.status,
          getPluginLifecycleState: (id) => manager.getPluginLifecycleState(id),
          hasUnresolvedActivationResources: (id) =>
            manager.hasUnresolvedActivationResources?.(id) ?? false,
          hasActiveActivationLease: (id) => manager.hasActiveActivationLease?.(id) ?? false,
        },
        pluginId
      ),
    setRestartRequired: async (...args) => manager.setRestartRequired?.(...args),
    enablePlugin: (...args) => manager.enablePlugin(...args),
    disablePlugin: (...args) => manager.disablePlugin(...args),
    suspendPlugin: (...args) => manager.suspendPlugin(...args),
    loadPlugin: (pluginId) => manager.loadPlugin(pluginId),
    unloadPlugin: (...args) => manager.unloadPlugin(...args),
    reservePluginRuntimeGraph: (pluginId) => manager.reservePluginRuntimeGraph(pluginId),
    releasePluginRuntimeGraph: (reservation) => manager.releasePluginRuntimeGraph(reservation),
    withPluginPackageMutation: (pluginId, operation) =>
      manager.withPluginPackageMutation(pluginId, operation),
  }
}
