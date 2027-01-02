/**
 * Activate a cogset: reconcile this host's plugins to it (ADR-0209).
 *
 * The cogset owns what *should* run; `PluginManager.setPluginIntent` owns what
 * does. Activation is therefore a reconciliation that goes through the same
 * enable/disable path as every manual toggle — never a write to
 * `plugins.enabled` — in the order the planner decided:
 *
 *   1. save the outgoing cogset's members' current non-secret config into it,
 *      so every cogset keeps its own configuration;
 *   2. disable what the new cogset does not run (dependents first);
 *   3. apply member config (the plugin's own secrets kept);
 *   4. enable, what a plugin relies on before the plugin.
 *
 * Plugins that do not rely on each other go a few at a time.
 *
 * Each plugin's result is recorded. A failure leaves that plugin where the
 * manager left it and marks the cogset `partial`; nothing that switched
 * successfully is rolled back, and Retry re-runs the reconciliation. A member
 * whose config did not apply is not started on its previous values, nor is
 * anything that requires a plugin that could not be configured or started,
 * directly or through a plugin that keeps running; its result names that
 * plugin. A member that never got the cogset's config, for that reason or
 * because it cannot run here, is recorded in `configNotApplied`: switching
 * away keeps the config the cogset asks for, so the next activation tries it
 * again. A plugin that is on but waits for a service is recorded as waiting.
 *
 * Activations are serialized: a second request waits for the first. A cogset
 * deleted while its activation runs ends it with {@link CogsetDeletedError}
 * and is never recorded as applied.
 */

import { withConfigNotApplied } from "@/lib/db/plugin-cogsets"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { stripSecretConfig } from "@/lib/plugin/core/config-secrets"
import type {
  CogsetAppliedState,
  CogsetMember,
  CogsetPluginOutcome,
  CogsetRow,
  CogsetStateRow,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { writeConfigUnrecorded } from "./config-writes"
import { recordedStatus } from "./outcomes"
import {
  planCogsetActivation,
  requiredDependencyIds,
  requiredServices,
  type CogsetPlan,
  type CogsetPlanInput,
  type InstalledPluginView,
} from "./plan"

/** The reason every cogset-driven toggle carries; the write-through ignores it. */
export const COGSET_TOGGLE_REASON = "cogset"

/** Plugins stopped, configured or started at once; the manager restores as many at startup. */
const COGSET_STEP_CONCURRENCY = 4

export interface CogsetReconcileDeps {
  getCogset: (id: string) => Promise<CogsetRow | undefined>
  updateCogset: (
    id: string,
    patch: Partial<Pick<CogsetRow, "members" | "lastApplied">>
  ) => Promise<unknown>
  getState: () => Promise<CogsetStateRow>
  updateState: (patch: Partial<Omit<CogsetStateRow, "id" | "updatedAt">>) => Promise<CogsetStateRow>
  listInstalled: () => Promise<InstalledPluginView[]>
  setEnabled: (pluginId: string, next: boolean) => Promise<{ ok: boolean; error?: string }>
  applyConfig: (pluginId: string, config: Record<string, unknown>) => Promise<void>
  isBlocked: CogsetPlanInput["isBlocked"]
  services: CogsetPlanInput["services"]
  /** Runs `work` as one database change over cogsets, their state and the plugins. */
  transaction: <T>(work: () => Promise<T>) => Promise<T>
  /**
   * Resolves once queued manual changes are written into the applied cogset,
   * so step 1 does not overwrite them with an older member list.
   */
  settleWriteThrough?: () => Promise<void>
  now: () => number
}

export interface CogsetActivationProgress {
  done: number
  total: number
  pluginId?: string
}

export interface ActivateCogsetOptions {
  onProgress?: (progress: CogsetActivationProgress) => void
  deps?: CogsetReconcileDeps
}

export interface CogsetActivationResult {
  cogsetId: string
  plan: CogsetPlan
  applied: CogsetAppliedState
}

/** The cogset was deleted while it was being activated. */
export class CogsetDeletedError extends Error {
  constructor(
    readonly cogsetId: string,
    /** What the activation had already done; those plugins stay as they are. */
    readonly outcomes: CogsetPluginOutcome[]
  ) {
    super(`Cogset ${cogsetId} was deleted while it was being activated`)
    this.name = "CogsetDeletedError"
  }
}

let queue: Promise<unknown> = Promise.resolve()
let inFlightTarget: string | null = null
/** The activation under way once it is planned, and the members still on other config. */
let switching: { cogsetId: string; unconfigured: Set<string> } | null = null

/** The cogset an activation is currently moving to, if any. */
export function cogsetActivationTarget(): string | null {
  return inFlightTarget
}

/**
 * The cogset a change the user makes during an activation belongs to, or null
 * for the applied one. A toggle is about the cogset being switched to. So is a
 * settings edit, except while the plugin still holds the config it came with.
 */
export function cogsetForChangeDuringSwitch(
  pluginId: string,
  change: "toggle" | "config"
): string | null {
  if (!switching) return null
  return change === "config" && switching.unconfigured.has(pluginId) ? null : switching.cogsetId
}

async function defaultDeps(): Promise<CogsetReconcileDeps> {
  const [
    cogsets,
    plugins,
    { togglePluginEnabled },
    { applyPluginConfig },
    { hostPlanContext, installedPluginView },
    { getActiveCogsetWriteThrough },
  ] = await Promise.all([
    import("@/lib/db/plugin-cogsets"),
    import("@/lib/db/plugins"),
    import("@/lib/plugin/core/toggle-plugin-enabled"),
    import("@/lib/plugin/core/apply-plugin-config"),
    import("./host-plan"),
    import("./follower-registry"),
  ])
  return {
    ...(await hostPlanContext()),
    getCogset: cogsets.getCogset,
    updateCogset: cogsets.updateCogset,
    getState: cogsets.getCogsetState,
    updateState: cogsets.updateCogsetState,
    listInstalled: async () => (await plugins.listPlugins()).map(installedPluginView),
    setEnabled: (pluginId, next) => togglePluginEnabled(pluginId, next, COGSET_TOGGLE_REASON),
    applyConfig: (pluginId, config) => applyPluginConfig(pluginId, config),
    transaction: cogsets.cogsetTransaction,
    settleWriteThrough: async () => {
      await getActiveCogsetWriteThrough()?.settled()
    },
    now: Date.now,
  }
}

/**
 * Members with their current non-secret config captured. A member the last
 * activation did not give its config keeps the config the cogset asks for:
 * what the plugin has now is another cogset's.
 */
function captureMemberConfig(
  cogset: CogsetRow,
  installed: ReadonlyMap<string, InstalledPluginView>
): CogsetMember[] {
  const notApplied = new Set(cogset.lastApplied?.configNotApplied)
  return cogset.members.map((member) => {
    const plugin = installed.get(member.pluginId)
    if (!plugin || (member.config && notApplied.has(member.pluginId))) return member
    const config = stripSecretConfig(plugin.config, plugin.manifest)
    const { config: _previous, ...rest } = member
    return Object.keys(config).length > 0 ? { ...rest, config } : rest
  })
}

/** What keeps a plugin from being started, traced to the plugin it began with. */
interface NotReady {
  rootId: string
  failed: "config" | "start"
}

/**
 * The required plugin that keeps `pluginId` from starting, if any. A service
 * counts only when nothing else provides it: another provider may run.
 */
function notReadyUpstream(
  pluginId: string,
  manifest: Record<string, unknown> | undefined,
  plan: CogsetPlan,
  notReady: ReadonlyMap<string, NotReady>,
  services: CogsetPlanInput["services"]
): NotReady | undefined {
  for (const id of requiredDependencyIds(manifest)) {
    const cause = notReady.get(id)
    if (cause) return cause
  }
  for (const { serviceId, constraint, providerId } of plan.serviceProviders.get(pluginId) ?? []) {
    const cause = notReady.get(providerId)
    if (!cause) continue
    const running = services.getProvider(serviceId, "global", constraint)
    if (!running || notReady.has(running.providerPluginId)) return cause
  }
  return undefined
}

/**
 * The target plugins that are on but wait, each with the services it waits
 * for. One that waits behind a waiting dependency carries that one's services.
 */
function waitingOutcomes(
  plan: CogsetPlan,
  installed: readonly InstalledPluginView[],
  services: CogsetPlanInput["services"]
): Map<string, Partial<CogsetPluginOutcome>[]> {
  const byId = new Map(installed.map((plugin) => [plugin.id, plugin]))
  const waiting = new Map<string, Partial<CogsetPluginOutcome>[]>()
  for (const id of plan.target) {
    const plugin = byId.get(id)
    if (!plugin?.waiting) continue
    const own = requiredServices(plugin.manifest)
      .filter(([serviceId, constraint]) => !services.getProvider(serviceId, "global", constraint))
      .map(([serviceId, constraint]): Partial<CogsetPluginOutcome> => {
        const planned = plan.problems.find(
          (problem) => problem.pluginId === id && problem.serviceId === serviceId
        )
        return {
          serviceId,
          dependencyConstraint: constraint,
          ...(planned?.dependencyFound ? { dependencyFound: planned.dependencyFound } : {}),
          ...(planned?.serviceProviders ? { serviceProviders: planned.serviceProviders } : {}),
        }
      })
    const behind = requiredDependencyIds(plugin.manifest).find((other) => waiting.has(other))
    waiting.set(
      id,
      own.length > 0
        ? own
        : behind
          ? waiting.get(behind)!.map((entry) => ({ dependencyId: behind, ...entry }))
          : [{}]
    )
  }
  return waiting
}

async function run(
  cogsetId: string,
  deps: CogsetReconcileDeps,
  onProgress: ActivateCogsetOptions["onProgress"]
): Promise<CogsetActivationResult> {
  // Manual toggles queued before this switch land first; reading the cogsets
  // earlier would capture a member list they are about to change.
  await deps.settleWriteThrough?.()
  const { cogset, state, installed } = await deps.transaction(async () => {
    const cogset = await deps.getCogset(cogsetId)
    if (!cogset) throw new Error(`Cogset ${cogsetId} does not exist`)
    const state = await deps.getState()
    const installed = await deps.listInstalled()
    // 1. The outgoing cogset keeps the config its members have now.
    if (state.appliedCogsetId && state.appliedCogsetId !== cogsetId) {
      const outgoing = await deps.getCogset(state.appliedCogsetId)
      if (outgoing) {
        const byId = new Map(installed.map((plugin) => [plugin.id, plugin]))
        await deps.updateCogset(outgoing.id, { members: captureMemberConfig(outgoing, byId) })
      }
    }
    return { cogset, state, installed }
  })

  const plan = planCogsetActivation({
    members: cogset.members,
    alwaysOn: state.alwaysOn,
    installed,
    isBlocked: deps.isBlocked,
    services: deps.services,
  })
  const unconfigured = new Set(plan.configChanges.map((change) => change.pluginId))
  switching = { cogsetId, unconfigured }
  // What waits is read from the runtime at the end, not taken from the plan.
  const outcomes = plan.problems.filter((problem) => problem.reason !== "waiting-for-service")
  const total = plan.disable.length + plan.configChanges.length + plan.enable.length
  let done = 0
  const step = (pluginId: string) => {
    done += 1
    onProgress?.({ done, total, pluginId })
  }
  onProgress?.({ done, total })
  const manifests = new Map(installed.map((plugin) => [plugin.id, plugin.manifest]))

  // 2. Disable, dependents first.
  for (const layer of plan.disableLayers) {
    await runWithConcurrency(layer, COGSET_STEP_CONCURRENCY, async (pluginId) => {
      const result = await deps.setEnabled(pluginId, false)
      outcomes.push(
        result.ok
          ? { pluginId, action: "disable", ok: true }
          : {
              pluginId,
              action: "disable",
              ok: false,
              reason: "disable-failed",
              message: result.error,
            }
      )
      step(pluginId)
    })
  }

  // 3. Config before enable, so a plugin starts with the cogset's settings.
  const notReady = new Map<string, NotReady>()
  await runWithConcurrency(plan.configChanges, COGSET_STEP_CONCURRENCY, async (change) => {
    const { pluginId, config } = change
    try {
      await writeConfigUnrecorded(pluginId, config, manifests.get(pluginId), () =>
        deps.applyConfig(pluginId, config)
      )
      unconfigured.delete(pluginId)
      outcomes.push({ pluginId, action: "config", ok: true })
    } catch (error) {
      notReady.set(pluginId, { rootId: pluginId, failed: "config" })
      outcomes.push({
        pluginId,
        action: "config",
        ok: false,
        reason: "config-failed",
        message: error instanceof Error ? error.message : String(error),
      })
    }
    step(pluginId)
  })
  const configFailed = new Set(notReady.keys())

  // 4. Enable layer by layer. A member whose config did not apply stays off
  // rather than start on another cogset's values, and so does whatever
  // requires it or a plugin that did not start; independent members carry on.
  // The walk covers the whole target: a plugin that already runs is left
  // running, but what it lacks still reaches the plugins above it.
  const toEnable = new Set(plan.enable)
  for (const layer of plan.targetLayers) {
    await runWithConcurrency(layer, COGSET_STEP_CONCURRENCY, async (pluginId) => {
      const cause =
        notReady.get(pluginId) ??
        notReadyUpstream(pluginId, manifests.get(pluginId), plan, notReady, deps.services)
      if (cause) notReady.set(pluginId, cause)
      if (!toEnable.has(pluginId)) {
        if (!configFailed.has(pluginId)) outcomes.push({ pluginId, action: "keep", ok: true })
        return
      }
      if (cause) {
        outcomes.push({
          pluginId,
          action: "enable",
          ok: false,
          ...(cause.rootId === pluginId
            ? { reason: "config-failed" }
            : {
                reason:
                  cause.failed === "config" ? "dependency-config-failed" : "dependency-failed",
                dependencyId: cause.rootId,
              }),
        })
        step(pluginId)
        return
      }
      const result = await deps.setEnabled(pluginId, true)
      if (!result.ok) notReady.set(pluginId, { rootId: pluginId, failed: "start" })
      outcomes.push(
        result.ok
          ? { pluginId, action: "enable", ok: true }
          : {
              pluginId,
              action: "enable",
              ok: false,
              reason: "enable-failed",
              message: result.error,
            }
      )
      step(pluginId)
    })
  }

  // A provider started later in the walk may have woken an earlier plugin, so
  // what still waits is known only now.
  const waiting = waitingOutcomes(plan, await deps.listInstalled(), deps.services)
  const members = new Map(cogset.members.map((member) => [member.pluginId, member]))
  const settled = outcomes.flatMap((outcome): CogsetPluginOutcome[] => {
    const waits =
      outcome.ok && (outcome.action === "enable" || outcome.action === "keep")
        ? waiting.get(outcome.pluginId)
        : undefined
    if (!waits) return [outcome]
    const member = members.get(outcome.pluginId)
    const optional = member ? !!member.optional : !state.alwaysOn.includes(outcome.pluginId)
    return waits.map((entry) => ({
      pluginId: outcome.pluginId,
      action: outcome.action,
      ok: false,
      reason: "waiting-for-service",
      ...entry,
      optional,
    }))
  })

  const reached = new Set(plan.target)
  const configNotApplied = cogset.members
    .map((member) => member.pluginId)
    .filter((id) => configFailed.has(id) || !reached.has(id))

  const at = deps.now()
  const applied: CogsetAppliedState = {
    status: recordedStatus(settled),
    at,
    outcomes: settled,
    ...(configNotApplied.length > 0 ? { configNotApplied } : {}),
  }
  const recorded = await deps.transaction(async () => {
    const current = await deps.getCogset(cogsetId)
    if (!current) {
      // The plugins no longer match the cogset applied before either. With none
      // recorded, the follower activates the one that should be running.
      await deps.updateState({
        appliedCogsetId: undefined,
        appliedAt: undefined,
        pending: undefined,
      })
      return null
    }
    // Members edited meanwhile may ask for config this activation did not apply.
    const lastApplied = withConfigNotApplied(cogset, applied, current.members)
    await deps.updateCogset(cogsetId, { lastApplied })
    await deps.updateState({ appliedCogsetId: cogsetId, appliedAt: at, pending: undefined })
    return lastApplied
  })
  if (!recorded) throw new CogsetDeletedError(cogsetId, settled)
  return { cogsetId, plan, applied: recorded }
}

/**
 * Reconcile this host to `cogsetId`. Throws when the cogset does not exist or
 * the state cannot be read, and {@link CogsetDeletedError} when it is deleted
 * before the activation ends; per-plugin failures are in the result.
 */
export function activateCogset(
  cogsetId: string,
  options: ActivateCogsetOptions = {}
): Promise<CogsetActivationResult> {
  const next = queue.then(async () => {
    const deps = options.deps ?? (await defaultDeps())
    inFlightTarget = cogsetId
    try {
      return await run(cogsetId, deps, options.onProgress)
    } finally {
      inFlightTarget = null
      switching = null
    }
  })
  // The queue survives a failed activation; the caller still sees the error.
  queue = next.catch(() => undefined)
  return next
}
