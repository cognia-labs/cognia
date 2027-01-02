/**
 * What activating a cogset would do (ADR-0209). Pure: no Dexie, no manager.
 *
 * The target set is the cogset's members ∪ the always-on set ∪ what both
 * require: package dependencies, and for each required service the host does
 * not provide itself, one plugin that does. Everything installed and enabled
 * outside it is disabled (switching is exclusive); nothing is ever
 * uninstalled. Both directions come in layers: whatever a plugin relies on
 * starts in an earlier layer and stops in a later one, and the members of one
 * layer do not rely on each other.
 *
 * A plugin whose required service nothing provides stays in the target: the
 * manager keeps it waiting and starts it once the service arrives.
 *
 * Every problem is decided here, before anything changes, so the UI can show
 * the same answer the reconciliation will act on.
 */

import { canonicalizeJson } from "@/lib/plugin/character-pack/canonical-json"
import { mergeKeepingSecrets } from "@/lib/plugin/core/config-secrets"
import {
  resolveLoadOrder,
  type LoadOrderBlockReason,
  type LoadOrderResult,
} from "@/lib/plugin/core/load-order"
import type { PluginServiceRegistry } from "@/lib/plugin/core/service-registry"
import { satisfiesConstraint } from "@/lib/plugin/package/dependency-resolver"
import type {
  CogsetMember,
  CogsetPluginOutcome,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

/** The slice of an installed plugin the planner reads. */
export interface InstalledPluginView {
  id: string
  version: string
  enabled: boolean
  /** Turned on, but its runtime waits for a service. */
  waiting?: boolean
  /** Turned on, but its runtime did not start; activation tries again. */
  failed?: boolean
  manifest: Record<string, unknown>
  config?: Record<string, unknown>
}

export interface CogsetPlanInput {
  members: readonly CogsetMember[]
  alwaysOn: readonly string[]
  installed: readonly InstalledPluginView[]
  /** True when this host cannot run the plugin at all (runtime profile gate). */
  isBlocked: (plugin: InstalledPluginView) => boolean
  /** The services provided on this host right now. */
  services: Pick<PluginServiceRegistry, "getProvider" | "hostSatisfiesService">
}

/** A required service and the target plugin that provides it. */
export interface CogsetServiceProvision {
  serviceId: string
  constraint: string
  providerId: string
}

export interface CogsetConfigChange {
  pluginId: string
  config: Record<string, unknown>
}

export interface CogsetPlan {
  /** Plugins enabled once activation finishes, in enable order. */
  target: string[]
  /** `target`, grouped so that no plugin relies on another in its own layer. */
  targetLayers: string[][]
  /** Target plugins that are off or failed to start, in enable order. */
  enable: string[]
  /** Enabled plugins outside the target, dependents first. */
  disable: string[]
  /** `disable`, grouped so that no plugin relies on another in its own layer. */
  disableLayers: string[][]
  /** Member config that differs from what the plugin has now. */
  configChanges: CogsetConfigChange[]
  /** Dependencies and service providers pulled in that are neither members nor always-on. */
  addedDependencies: string[]
  /** What the cogset asks for and relies on, before plugins this host cannot run leave it. */
  uses: string[]
  /** Target plugin id → its required services that another target plugin provides. */
  serviceProviders: Map<string, CogsetServiceProvision[]>
  /** Everything that will not reach the state the cogset asks for. */
  problems: CogsetPluginOutcome[]
}

type Ranges = Record<string, string>

function readRanges(
  manifest: Record<string, unknown>,
  key:
    | "dependencies"
    | "optionalDependencies"
    | "requiresServices"
    | "optionalServices"
    | "providesServices"
): Ranges {
  const value = manifest[key]
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  )
}

/** Required dependency ids a manifest declares. */
export function requiredDependencyIds(manifest: Record<string, unknown> | undefined): string[] {
  return manifest ? Object.keys(readRanges(manifest, "dependencies")) : []
}

/** The services a manifest cannot run without, with their version ranges. */
export function requiredServices(
  manifest: Record<string, unknown> | undefined
): Array<[serviceId: string, constraint: string]> {
  return manifest ? Object.entries(readRanges(manifest, "requiresServices")) : []
}

interface ServiceCandidates {
  /** Installed plugins this host can run that provide the service in the asked range. */
  ids: string[]
  /** A provided version outside the range. */
  otherVersion?: string
}

/** Who provides `serviceId`, from the installed manifests. */
function serviceCandidates(
  input: CogsetPlanInput,
  consumerId: string,
  serviceId: string,
  constraint: string
): ServiceCandidates {
  const ids: string[] = []
  let otherVersion = input.services.getProvider(serviceId)?.version
  for (const plugin of input.installed) {
    if (plugin.id === consumerId) continue
    const provided = readRanges(plugin.manifest, "providesServices")
    if (!Object.hasOwn(provided, serviceId)) continue
    if (!satisfiesConstraint(provided[serviceId], constraint)) otherVersion ??= provided[serviceId]
    else if (!input.isBlocked(plugin)) ids.push(plugin.id)
  }
  return { ids, ...(otherVersion ? { otherVersion } : {}) }
}

/** `ids` in layers by what each relies on; `wanted` edges only order, and give way to a loop. */
function dependencyLayers(
  ids: readonly string[],
  required: (id: string) => readonly string[],
  wanted: (id: string) => readonly string[]
): LoadOrderResult {
  const present = new Set(ids)
  const resolve = (edges: (id: string) => readonly string[]) =>
    resolveLoadOrder(
      ids.map((id) => ({
        id,
        // Versions are checked before this; only the edges matter here.
        version: "0.0.0",
        status: "installed" as const,
        dependencies: Object.fromEntries(
          edges(id)
            .filter((other) => other !== id && present.has(other))
            .map((other) => [other, "*"])
        ),
      }))
    )
  const all = resolve((id) => [...required(id), ...wanted(id)])
  return all.cycles.length > 0 ? resolve(required) : all
}

function sameConfig(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  try {
    return canonicalizeJson(a) === canonicalizeJson(b)
  } catch {
    // A value canonical JSON cannot express is not one we can call unchanged.
    return false
  }
}

/** One blocked dependency as an outcome the UI can translate. */
function blockedOutcome(reason: LoadOrderBlockReason): Partial<CogsetPluginOutcome> {
  switch (reason.kind) {
    case "missing":
      return {
        reason: "dependency-missing",
        dependencyId: reason.dependencyId,
        dependencyConstraint: reason.constraint,
      }
    case "disabled":
      return { reason: "dependency-disabled", dependencyId: reason.dependencyId }
    case "version-mismatch":
      return {
        reason: "dependency-version",
        dependencyId: reason.dependencyId,
        dependencyConstraint: reason.constraint,
        dependencyFound: reason.found,
      }
    case "cycle":
      return { reason: "dependency-cycle", dependencyId: reason.dependencyId }
  }
}

export function planCogsetActivation(input: CogsetPlanInput): CogsetPlan {
  const installed = new Map(input.installed.map((plugin) => [plugin.id, plugin]))
  const members = new Map(input.members.map((member) => [member.pluginId, member]))
  const alwaysOn = new Set(input.alwaysOn)
  const problems: CogsetPluginOutcome[] = []

  // 1. What the user asked for, minus what is not installed.
  const wanted = new Set<string>([...members.keys(), ...alwaysOn])
  const requested = new Set<string>()
  for (const id of wanted) {
    if (installed.has(id)) {
      requested.add(id)
      continue
    }
    const member = members.get(id)
    problems.push({
      pluginId: id,
      action: "enable",
      ok: false,
      reason: "not-installed",
      // An always-on plugin that is gone is not this cogset's problem.
      optional: member ? !!member.optional : true,
    })
  }

  const isOptional = (id: string) =>
    !!members.get(id)?.optional || (!members.has(id) && !alwaysOn.has(id))

  // 2. What they require, over installed plugins. Missing dependencies are left
  //    to `resolveLoadOrder`, which reports the dependent as blocked. A service
  //    brings in at most one provider: the one running now when there is one,
  //    otherwise the only one it can be. A choice between several is the user's.
  const set = new Set(requested)
  const addedDependencies: string[] = []
  const add = (id: string) => {
    if (set.has(id) || !installed.has(id)) return
    set.add(id)
    addedDependencies.push(id)
    requiredDependencyIds(installed.get(id)!.manifest).forEach(add)
  }
  for (const id of requested) requiredDependencyIds(installed.get(id)!.manifest).forEach(add)
  // A set visits what is added while it is walked, so providers are covered too.
  for (const id of set) {
    for (const [serviceId, constraint] of requiredServices(installed.get(id)!.manifest)) {
      if (input.services.hostSatisfiesService(serviceId, constraint)) continue
      const { ids } = serviceCandidates(input, id, serviceId, constraint)
      if (ids.some((candidate) => set.has(candidate))) continue
      const running = input.services.getProvider(serviceId, "global", constraint)?.providerPluginId
      const switchedOn = ids.filter((candidate) => installed.get(candidate)!.enabled)
      const provider =
        ids.find((candidate) => candidate === running) ??
        (ids.length === 1 ? ids[0] : switchedOn.length === 1 ? switchedOn[0] : undefined)
      if (provider) add(provider)
    }
  }
  const uses = [...set]

  // 3. Plugins this host cannot run leave the set; their dependents then show
  //    up as blocked on a dependency, which is what they are.
  for (const id of [...set]) {
    const plugin = installed.get(id)!
    if (!input.isBlocked(plugin)) continue
    set.delete(id)
    problems.push({
      pluginId: id,
      action: "enable",
      ok: false,
      reason: "blocked",
      optional: !!members.get(id)?.optional || !members.has(id),
    })
  }

  // 4. Whatever still cannot be satisfied, then the order.
  const reportCycles = (cycles: string[][], blocked: ReadonlyMap<string, unknown>) => {
    for (const cycle of cycles) {
      for (const id of cycle) {
        if (blocked.has(id)) continue
        problems.push({
          pluginId: id,
          action: "enable",
          ok: false,
          reason: "dependency-cycle",
          cycle: [...cycle],
          optional: !!members.get(id)?.optional,
        })
      }
    }
  }
  // One outcome per unmet dependency, so each can be shown and fixed.
  const reportBlocked = (blocked: ReadonlyMap<string, LoadOrderBlockReason[]>) => {
    for (const [id, reasons] of blocked) {
      for (const reason of reasons) {
        problems.push({
          pluginId: id,
          action: "enable",
          ok: false,
          ...blockedOutcome(reason),
          optional: isOptional(id),
        })
      }
    }
  }
  const packages = resolveLoadOrder(
    [...set].map((id) => {
      const plugin = installed.get(id)!
      return {
        id,
        version: plugin.version,
        dependencies: readRanges(plugin.manifest, "dependencies"),
        status: "installed" as const,
      }
    })
  )
  reportBlocked(packages.blocked)
  reportCycles(packages.cycles, packages.blocked)

  // Services are matched against what can run. An unmet one does not take the
  // plugin out: it waits, and starts by itself once the service is there.
  const runnable = new Set(packages.order)
  const serviceProviders = new Map<string, CogsetServiceProvision[]>()
  const unprovided: CogsetPluginOutcome[] = []
  for (const id of runnable) {
    for (const [serviceId, constraint] of requiredServices(installed.get(id)!.manifest)) {
      if (input.services.hostSatisfiesService(serviceId, constraint)) continue
      const { ids, otherVersion } = serviceCandidates(input, id, serviceId, constraint)
      const inTarget = ids.filter((candidate) => runnable.has(candidate))
      if (inTarget.length > 0) {
        const running = input.services.getProvider(serviceId, "global", constraint)
        const providerId =
          inTarget.find((candidate) => candidate === running?.providerPluginId) ?? inTarget[0]
        serviceProviders.set(id, [
          ...(serviceProviders.get(id) ?? []),
          { serviceId, constraint, providerId },
        ])
        continue
      }
      const choices = ids.filter((candidate) => !set.has(candidate))
      unprovided.push({
        pluginId: id,
        action: "enable",
        ok: false,
        reason: "waiting-for-service",
        serviceId,
        dependencyConstraint: constraint,
        ...(choices.length > 0
          ? { serviceProviders: choices }
          : otherVersion
            ? { dependencyFound: otherVersion }
            : {}),
        optional: isOptional(id),
      })
    }
  }

  const providersAmong = (
    id: string,
    key: "requiresServices" | "optionalServices",
    among: ReadonlySet<string>
  ) =>
    Object.entries(readRanges(installed.get(id)!.manifest, key)).flatMap(([serviceId, range]) =>
      serviceCandidates(input, id, serviceId, range).ids.filter((candidate) => among.has(candidate))
    )
  const wantedOf = (id: string, among: ReadonlySet<string>) => [
    ...Object.keys(readRanges(installed.get(id)!.manifest, "optionalDependencies")),
    ...providersAmong(id, "optionalServices", among),
  ]
  const order = dependencyLayers(
    packages.order,
    (id) => [
      ...requiredDependencyIds(installed.get(id)!.manifest),
      ...(serviceProviders.get(id) ?? []).map((provision) => provision.providerId),
    ],
    (id) => wantedOf(id, runnable)
  )
  reportBlocked(order.blocked)
  reportCycles(order.cycles, order.blocked)
  const target = order.order
  const targetSet = new Set(target)
  problems.push(...unprovided.filter((problem) => targetSet.has(problem.pluginId)))

  // 5. A member that will run, but not at the version the cogset pinned.
  for (const id of target) {
    const member = members.get(id)
    const plugin = installed.get(id)!
    if (member?.expectedVersion && member.expectedVersion !== plugin.version) {
      problems.push({
        pluginId: id,
        action: "enable",
        ok: false,
        reason: "version-mismatch",
        expectedVersion: member.expectedVersion,
        installedVersion: plugin.version,
        optional: !!member.optional,
      })
    }
  }

  // 6. Transitions.
  const enable = target.filter((id) => !installed.get(id)!.enabled || installed.get(id)!.failed)
  const leaving = new Set(
    input.installed
      .filter((plugin) => plugin.enabled && !targetSet.has(plugin.id))
      .map((plugin) => plugin.id)
  )
  const starting = dependencyLayers(
    [...leaving],
    (id) => [
      ...requiredDependencyIds(installed.get(id)!.manifest),
      ...providersAmong(id, "requiresServices", leaving),
    ],
    (id) => wantedOf(id, leaving)
  )
  const ordered = new Set(starting.order)
  // A loop has no order of its own; its plugins stop one at a time.
  const disableLayers = [
    ...starting.layers.map((layer) => [...layer].reverse()).reverse(),
    ...[...leaving].filter((id) => !ordered.has(id)).map((id) => [id]),
  ]

  // 7. Config, with the plugin's own secrets kept whatever the cogset says.
  const configChanges: CogsetConfigChange[] = []
  for (const id of target) {
    const member = members.get(id)
    if (!member?.config) continue
    const plugin = installed.get(id)!
    const current = plugin.config ?? {}
    const next = mergeKeepingSecrets(member.config, current, plugin.manifest)
    if (!sameConfig(next, current)) configChanges.push({ pluginId: id, config: next })
  }

  return {
    target,
    targetLayers: order.layers,
    enable,
    disable: disableLayers.flat(),
    disableLayers,
    configChanges,
    addedDependencies,
    uses,
    serviceProviders,
    problems,
  }
}
