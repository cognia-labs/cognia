/**
 * CLI plugin host. Unifies disk plugins (`~/.cognia/plugins/<id>`) onto the same
 * PluginManager the CLI already bootstraps for builtins, so their tools reach
 * the model and lifecycle (enable / disable / reload / uninstall) is real.
 *
 * All manager interaction goes through the injected {@link HostManager} so these
 * helpers stay pure and unit-testable; the real adapter lives in `host-manager.ts`.
 */
import nodeFsPromises from "node:fs/promises"
import path from "node:path"
import { getDb } from "@/lib/db/schema"
import { releaseAuthProviderOwnership } from "@/lib/plugin/auth/auth-provider-registry"
import { assertPackageReadsPluginData } from "@/lib/plugin/dexie/data-rollback"
import {
  replacePluginPackage,
  type PackageReplacementOwner,
} from "@/lib/plugin/lifecycle/replace-package"
import type { PluginGraphReservation } from "@/lib/plugin/core/lifecycle-coordinator"
import type { RuntimeStateOwner } from "@/lib/plugin/lifecycle/runtime-state"
import { resolveLoadOrder } from "@/lib/plugin/core/load-order"

import { discoverPlugins, type PluginFs } from "./discover-plugins"
import type { StagedInstall } from "./install"
import { frontendApprovalHint } from "./plugin-trust"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

export type PluginOrigin = "builtin" | "disk" | "marketplace"

export interface HostPluginRow {
  id: string
  name: string
  version: string
  type: string
  origin: PluginOrigin
  status: string
  toolCount: number
}

/** A disk plugin resolved to its full manifest, ready to register. */
export interface DiskPluginEntry {
  id: string
  dir: string
  manifest: PluginManifest
  /** Whether the CLI can run it (frontend/JS only). */
  supported: boolean
}

/** Minimal manager surface the host needs. Real impl wraps `getPluginManager()`. */
export interface HostManager extends RuntimeStateOwner {
  registerDiskPlugin: (manifest: PluginManifest, dir: string) => Promise<void>
  /** Throws unless the runtime entry and the saved row both describe `version`. */
  assertPluginRecorded: (id: string, version: string) => Promise<void>
  setPluginIntent: (id: string, intent: "enabled" | "disabled") => Promise<void>
  uninstallPlugin?: (id: string, options?: { purgeData?: boolean }) => Promise<void>
  /** The manager's reload: quiesce, unload, and return to the state it was in. */
  reloadPlugin: (id: string, reason: string) => Promise<void>
  /** Serialize package I/O with activation of the same plugin. */
  withPluginPackageMutation: <T>(id: string, operation: () => Promise<T>) => Promise<T>
  reservePluginRuntimeGraph: (id: string) => PluginGraphReservation
  releasePluginRuntimeGraph: (reservation: PluginGraphReservation) => void
  getPluginLifecycleState?: (id: string) => Promise<{ intent?: string; actual?: string }>
  isRuntimeStopped?: (id: string) => Promise<boolean>
  setRestartRequired?: (id: string, message?: string) => Promise<void>
  list: () => Array<{
    id: string
    name: string
    version: string
    type: string
    path: string
    status: string
    tools?: unknown[]
  }>
}

export interface RegisterDeps {
  manager: Pick<
    HostManager,
    "registerDiskPlugin" | "loadPlugin" | "enablePlugin" | "getPluginLifecycleState"
  > & {
    list?: () => Array<{ id: string; version: string; status: string }>
  }
  /** Resolve disk plugins to full manifests. Default: {@link defaultDiscoverDiskPlugins}. */
  discover: () => Promise<DiskPluginEntry[]>
  /** Plugin ids the CLI `/plugin disable` overlay marks off. */
  disabled: Set<string>
  reason?: "startup" | "headless-reconcile"
  notify: (message: string) => void
}

function originOf(pluginPath: string): PluginOrigin {
  return pluginPath.startsWith("builtin://") ? "builtin" : "disk"
}

/**
 * Register disk plugins into the manager, then load + enable each supported one
 * not in the disabled set. Best-effort: a bad plugin is reported via `notify`
 * and skipped so the rest (and chat) keep working.
 */
export async function registerDiskPlugins(deps: RegisterDeps): Promise<void> {
  const discovered = (await deps.discover()).filter((entry) => entry.supported)
  const disabled = new Set(deps.disabled)
  const registered: DiskPluginEntry[] = []

  // Phase 1: Register every supported plugin first so dependencies are visible
  // in the runtime store before any dependent loads or enables.
  for (const entry of discovered) {
    try {
      await deps.manager.registerDiskPlugin(entry.manifest, entry.dir)
      if ((await deps.manager.getPluginLifecycleState?.(entry.id))?.intent === "disabled") {
        disabled.add(entry.id)
      }
      registered.push(entry)
    } catch (err) {
      deps.notify(
        `Plugin "${entry.id}" failed to load: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  // Phase 2: Resolve dependency order across the full registered set (plus any
  // already-registered built-ins) so dependencies activate before dependents.
  const byId = new Map(registered.map((entry) => [entry.id, entry]))
  const existingRows = deps.manager.list?.() ?? []
  const existingInputs = existingRows
    .filter((row) => !byId.has(row.id))
    .map((row) => ({
      id: row.id,
      version: row.version,
      status:
        (row.status as import("@cognia/plugin-contract/types/plugin/index").PluginStatus) ??
        "enabled",
    }))
  const { order, blocked, cycles } = resolveLoadOrder([
    ...existingInputs,
    ...registered.map((entry) => ({
      id: entry.id,
      version: entry.manifest.version,
      dependencies: entry.manifest.dependencies,
      optionalDependencies: entry.manifest.optionalDependencies,
      status: disabled.has(entry.id) ? ("disabled" as const) : ("installed" as const),
    })),
  ])

  for (const cycle of cycles) {
    for (const id of cycle) {
      if (byId.has(id) && !disabled.has(id)) {
        deps.notify(`Plugin "${id}" failed to load: dependency cycle (${cycle.join(" -> ")})`)
      }
    }
  }
  for (const [id, reasons] of blocked) {
    if (!byId.has(id) || disabled.has(id)) continue
    const summary = reasons.map((r) => `${r.dependencyId} (${r.kind})`).join(", ")
    deps.notify(`Plugin "${id}" failed to load: missing or incompatible dependencies (${summary})`)
  }

  // Phase 3: Load & enable in topological dependency order.
  for (const id of order) {
    if (!byId.has(id) || disabled.has(id)) continue
    try {
      await deps.manager.loadPlugin(id)
      await deps.manager.enablePlugin(id, deps.reason ?? "startup")
    } catch (err) {
      deps.notify(
        err instanceof Error && err.name === "PluginFrontendTrustError"
          ? frontendApprovalHint(id)
          : `Plugin "${id}" failed to load: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }
}

/** Project the manager store into unified rows with an origin label. */
export function listHostPlugins(deps: { manager: HostManager }): HostPluginRow[] {
  return deps.manager.list().map((p) => ({
    id: p.id,
    name: p.name,
    version: p.version,
    type: p.type,
    origin: originOf(p.path),
    status: p.status,
    toolCount: Array.isArray(p.tools) ? p.tools.length : 0,
  }))
}

/**
 * Hot-reload through the manager's own reload, which re-activates only what
 * was active and never a plugin whose intent is disabled. Calling
 * disable/unload/load/enable here re-loaded a disabled plugin and then failed
 * on its enable, reporting a broken reload for a plugin that was simply off.
 */
export async function reloadPlugin(id: string, deps: { manager: HostManager }): Promise<void> {
  await deps.manager.reloadPlugin(id, "cli-reload")
}

/**
 * Swap a staged tree in for a disk plugin's live directory, through the one
 * replacement every environment shares (`lib/plugin/lifecycle/replace-package.ts`).
 *
 * The runtime is stopped first and brought back to exactly the state it was
 * in afterwards (enabled, suspended, loaded or stopped). The new manifest is
 * registered before it restarts, so the manager loads the new tree rather than
 * the manifest it held for the old one. If the swap fails the old tree is
 * still in place and its runtime state is restored.
 */
export async function replaceDiskPlugin(
  staged: Pick<StagedInstall, "id" | "dir" | "manifest" | "commit">,
  deps: { manager: HostManager }
): Promise<void> {
  const { manager } = deps
  const { version } = staged.manifest
  await replacePluginPackage(hostPackageOwner(manager), {
    pluginId: staged.id,
    commit: async () => {
      await assertPackageReadsPluginData(() => getDb(), staged.id, version)
      await staged.commit()
    },
    register: async () => {
      await manager.registerDiskPlugin(staged.manifest, staged.dir)
      await manager.assertPluginRecorded(staged.id, version)
    },
    reason: "cli-update",
  })
}

/** The CLI host manager as a package-replacement owner (ADR-0258). */
function hostPackageOwner(manager: HostManager): PackageReplacementOwner {
  return {
    statusOf: (id) => manager.list().find((plugin) => plugin.id === id)?.status,
    ...(manager.isRuntimeStopped ? { isRuntimeStopped: manager.isRuntimeStopped } : {}),
    setRestartRequired: async (...args) => manager.setRestartRequired?.(...args),
    enablePlugin: (...args) => manager.enablePlugin(...args),
    disablePlugin: (...args) => manager.disablePlugin(...args),
    suspendPlugin: (...args) => manager.suspendPlugin(...args),
    loadPlugin: (...args) => manager.loadPlugin(...args),
    unloadPlugin: (...args) => manager.unloadPlugin(...args),
    reservePluginRuntimeGraph: (id) => manager.reservePluginRuntimeGraph(id),
    releasePluginRuntimeGraph: (reservation) => manager.releasePluginRuntimeGraph(reservation),
    withPluginPackageMutation: (id, operation) => manager.withPluginPackageMutation(id, operation),
  }
}

/** Uninstall (checking all installed dependents + cleaning store/resources) then remove disk directory. */
export async function uninstallHostPlugin(
  id: string,
  dir: string,
  deps: {
    manager: Pick<HostManager, "unloadPlugin"> & Partial<Pick<HostManager, "uninstallPlugin">>
    rm?: (p: string, opts: { recursive: boolean; force: boolean }) => Promise<void>
  }
): Promise<void> {
  if (deps.manager.uninstallPlugin) {
    await deps.manager.uninstallPlugin(id)
  } else {
    await deps.manager.unloadPlugin(id)
  }
  await (deps.rm ?? ((p, o) => nodeFsPromises.rm(p, o)))(dir, { recursive: true, force: true })
  releaseAuthProviderOwnership(id)
}

/**
 * Default disk discovery: enumerate `.cognia/plugins/<id>` via `discoverPlugins`,
 * then read each plugin's FULL `plugin.json` (the lightweight scan keeps only a
 * subset, but the manager needs the whole manifest to register capabilities).
 */
export async function defaultDiscoverDiskPlugins(
  roots: string[],
  fs?: PluginFs
): Promise<DiskPluginEntry[]> {
  const infos = await discoverPlugins(roots, fs)
  const entries: DiskPluginEntry[] = []
  for (const info of infos) {
    try {
      const manifest = info.rawManifest
        ? (info.rawManifest as unknown as PluginManifest)
        : (JSON.parse(
            fs
              ? await fs.readText(path.join(info.dir, "plugin.json"))
              : await nodeFsPromises.readFile(path.join(info.dir, "plugin.json"), "utf8")
          ) as PluginManifest)
      entries.push({ id: info.id, dir: info.dir, manifest, supported: info.supported })
    } catch {
      // Skip a plugin whose manifest vanished or won't parse between scan + read.
    }
  }
  return entries
}
