/**
 * Copy the plugins that ship inside the installer into the host's plugin
 * directory, once per version.
 *
 * Ordinary frontend plugins live in the JS bundle. A frontend plugin declaring
 * nodeRuntime additionally needs a disk package for host provisioning, just as
 * Python and WASM plugins do: the Tauri host discovers a plugin by finding a
 * `plugin.json` under `<appDataDir>/cognia/plugins`, and nothing ever put one
 * there. `plugins/` was not in `bundle.resources` either, so RepoWiki
 * (ADR-0146, a whole subsystem with its own 213-case gate suite) was present
 * in the repository and absent from every installed build.
 * The plugin artifact set's `desktop-plugins` section carries the shipping
 * files, and `scripts/build/stage-plugin-artifacts.mjs` stages them into the
 * resource tree. This is the other half, run once at plugin-runtime boot.
 *
 * It deliberately owns no copying of its own. `plugin_install_from_directory`
 * already does exactly this job for the "Load unpacked" affordance, including
 * the part that is easy to get wrong: `replace_directory_atomically`, so a
 * crash mid-copy cannot leave a half-written plugin that the next scan would
 * try to load. It is handed the catalog entry's id and file inventory, and
 * refuses a staged tree that disagrees with either before replacing anything,
 * so the marker and the `builtin` origin below only ever describe what the
 * catalog promised.
 *
 * ## Policy, stated rather than implied
 *
 * - **Upgrade.** Only an older, still-installed bundled package is replaced.
 *   An independently installed package or newer version always wins.
 * - **Deletion.** If the user removes the plugin, the marker stays and it is
 *   NOT re-seeded on the next launch. Re-installing what someone deliberately
 *   removed, every launch, is the worse failure.
 * - **Enablement.** Seeding installs, it does not enable. RepoWiki is listed
 *   in `MANUAL_ENABLE_ONLY_BUILTINS`, so it stays dormant until the user turns
 *   it on and startup cost is unchanged.
 */

import { loggers } from "@cognia/logging"

import { compareVersions } from "../package/dependency-resolver"
import { getInstallOrigin } from "@/lib/db/plugin-install-origins"
import { captureDatabaseScope } from "@/lib/db/schema"
import { recordInstallOrigin } from "@/lib/plugin/origin/install-origin"
import { usePluginStore } from "@/stores/plugin-runtime"
import stagedCatalog from "./bundled-plugins.generated.json"

const log = loggers.plugin.child("bundled-plugin-seed")

/** Where the staged plugin directories sit inside the bundle. */
export const STAGED_PLUGIN_ROOT = "resources/plugins"
/** localStorage key holding `{ [directory]: seededVersion }`. */
export const SEED_MARKER_KEY = "cognia.bundledPluginSeed"
const PENDING_INSTALL_KEY = SEED_MARKER_KEY + ".pending"

export interface StagedPluginFile {
  path: string
  bytes: number
  sha256: string
}

export interface StagedPluginEntry {
  id: string
  version: string
  files: StagedPluginFile[]
}

export interface StagedPluginCatalog {
  entries: Record<string, StagedPluginEntry>
}

export interface SeedBundledPluginsDeps {
  /** Absolute path of a directory inside the bundle's resource directory. */
  resolveResource: (relative: string) => Promise<string>
  /** `plugin_install_from_directory`, an atomic replace plus host registration. */
  installFromDirectory: (
    sourceDir: string,
    entry: StagedPluginEntry,
    expectedInstalledVersion?: string
  ) => Promise<{ pluginId: string }>
  assertOwner?: () => void
  ensureOrigin?: (
    entry: StagedPluginEntry,
    mode: "installed" | "recorded" | "resuming"
  ) => Promise<void>
  readInstalled?: (
    pluginId: string,
    candidateVersion: string
  ) => Promise<{ version: string; origin?: string; bundled?: boolean } | undefined>
  isRemoved?: (pluginId: string) => boolean
  readMarker: () => Record<string, string>
  writeMarker: (next: Record<string, string>) => void
  readPending?: () => Record<string, string>
  writePending?: (next: Record<string, string>) => void
  /** Defaults to the generated catalog. Overridden only by tests. */
  catalog?: StagedPluginCatalog
}

export interface SeedOutcome {
  /** Directories seeded on this run, in catalog order. */
  seeded: string[]
  /** Directories skipped because the marker already names this version. */
  upToDate: string[]
  /** Directory to failure message. A failure never blocks the others. */
  failed: Record<string, string>
}

/**
 * Read the marker without letting a corrupt or unavailable store throw. A
 * private window and a cleared profile both surface here, and neither is a
 * reason to refuse to boot the plugin runtime.
 */
export function readSeedMarker(storage?: Storage, key = SEED_MARKER_KEY): Record<string, string> {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(key)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export function writeSeedMarker(
  next: Record<string, string>,
  storage?: Storage,
  key = SEED_MARKER_KEY
): void {
  try {
    const store = storage ?? globalThis.localStorage
    if (Object.keys(next).length === 0) store?.removeItem(key)
    else store?.setItem(key, JSON.stringify(next))
  } catch {
    // A marker we cannot persist means we re-seed next launch. That is a
    // wasted copy of a few hundred kilobytes, not a correctness problem, so
    // it must not take the boot down with it.
  }
}

/** The catalog the staging step produced for this build. */
export function bundledPluginCatalog(): StagedPluginCatalog {
  return stagedCatalog as StagedPluginCatalog
}

/**
 * Seed every staged plugin whose recorded version differs from the bundled
 * one. Never throws: a resource that cannot be resolved, or an install the
 * host refuses, is recorded in `failed` and the runtime still starts. A plugin
 * that will not install must not take the plugin system down with it.
 */
export async function seedBundledPlugins(deps: SeedBundledPluginsDeps): Promise<SeedOutcome> {
  const outcome: SeedOutcome = { seeded: [], upToDate: [], failed: {} }
  const catalog = deps.catalog ?? bundledPluginCatalog()

  const marker = deps.readMarker()
  const next = { ...marker }
  const pending = { ...deps.readPending?.() }
  const clearPending = (pluginId: string) => {
    if (!Object.hasOwn(pending, pluginId)) return
    delete pending[pluginId]
    deps.writePending?.({ ...pending })
  }
  const markInstalled = (directory: string, version: string) => {
    next[directory] = version
    deps.writeMarker({ ...next })
  }

  for (const [directory, entry] of Object.entries(catalog.entries)) {
    const pendingVersion = pending[entry.id]
    const resuming = pendingVersion === entry.version
    try {
      const recorded = marker[directory]
      const removed = deps.isRemoved?.(entry.id)
      if (removed || (recorded && compareVersions(recorded, entry.version) >= 0)) {
        if (!removed && recorded === entry.version)
          await deps.ensureOrigin?.(entry, resuming ? "resuming" : "recorded")
        outcome.upToDate.push(directory)
        continue
      }
      const installed = await deps.readInstalled?.(entry.id, entry.version)
      if (deps.readInstalled) {
        if (
          resuming &&
          deps.ensureOrigin &&
          installed?.version === entry.version &&
          (!installed.origin || installed.origin === "builtin")
        ) {
          await deps.ensureOrigin(entry, "resuming")
          markInstalled(directory, entry.version)
          outcome.upToDate.push(directory)
          continue
        }
        // A missing previously seeded package records user intent even when
        // the app was downgraded/upgraded or the runtime tombstone predates us.
        const removed = !installed && Boolean(marker[directory])
        const independentlyInstalled =
          installed &&
          (!installed.bundled ||
            (installed.origin
              ? installed.origin !== "builtin"
              : installed.version !== recorded && installed.version !== pendingVersion))
        if (
          removed ||
          independentlyInstalled ||
          (installed && compareVersions(installed.version, entry.version) >= 0)
        ) {
          outcome.upToDate.push(directory)
          continue
        }
      }
      const sourceDir = await deps.resolveResource(`${STAGED_PLUGIN_ROOT}/${directory}`)
      if (deps.isRemoved?.(entry.id)) {
        outcome.upToDate.push(directory)
        continue
      }
      deps.assertOwner?.()
      // Preserve a verified earlier copy before reusing its pending slot for this upgrade.
      if (
        installed &&
        installed.version === pendingVersion &&
        (!recorded || compareVersions(recorded, pendingVersion) < 0)
      ) {
        markInstalled(directory, pendingVersion)
      }
      pending[entry.id] = entry.version
      deps.writePending?.({ ...pending })
      const receipt = await deps.installFromDirectory(sourceDir, entry, installed?.version)
      if (receipt.pluginId !== entry.id) {
        clearPending(entry.id)
        throw new Error(`bundled ${entry.id} installed as "${receipt.pluginId}"`)
      }
      // Recorded only after the install returns. A marker written first would
      // turn one failed copy into a plugin that never appears again.
      markInstalled(directory, entry.version)
      await deps.ensureOrigin?.(entry, "installed")
      outcome.seeded.push(directory)
      log.info("seeded bundled plugin", { id: entry.id, version: entry.version })
    } catch (error) {
      outcome.failed[directory] = error instanceof Error ? error.message : String(error)
      log.warn("bundled plugin seed failed", { id: entry.id, error })
    } finally {
      // A lost IPC reply can follow a completed copy. Reconcile the package
      // inventory on the next boot before deciding whether to copy it again.
      if (!Object.hasOwn(outcome.failed, directory)) clearPending(entry.id)
    }
  }

  return outcome
}

/**
 * The production wiring. Split from `seedBundledPlugins` so the policy above
 * is testable without Tauri, and kept thin so there is little here that the
 * tests do not reach.
 */
export async function seedBundledPluginsOnHost(currentOwner?: () => boolean): Promise<SeedOutcome> {
  const scope = captureDatabaseScope()
  const assertOwner = () => {
    scope.assertActive()
    if (currentOwner && !currentOwner())
      throw new DOMException("Bundled plugin owner changed", "AbortError")
  }
  const [{ resolveResource }, { invoke }] = await Promise.all([
    import("@tauri-apps/api/path"),
    import("@tauri-apps/api/core"),
  ])
  // Inspect the actual native package before deciding to replace it. A lost
  // localStorage marker must not downgrade an independently updated package.
  let installed: Array<{ manifest: { id: string; version: string } }>
  try {
    const directory = await invoke<string>("plugin_get_directory")
    installed = await invoke<typeof installed>("plugin_scan_directory", { directory })
  } catch (error) {
    // Without the installed inventory it is unsafe to replace packages.
    return {
      seeded: [],
      upToDate: [],
      failed: Object.fromEntries(
        Object.keys(bundledPluginCatalog().entries).map((directory) => [directory, String(error)])
      ),
    }
  }
  return seedBundledPlugins({
    isRemoved: (id) => Boolean(usePluginStore.getState().removedPlugins[id]),
    readInstalled: async (id, candidateVersion) => {
      assertOwner()
      const entry = installed.find((item) => item.manifest.id === id)
      if (!entry) return undefined
      const origin = await getInstallOrigin(id)
      const version = entry.manifest.version
      const kind =
        origin?.origin.kind === "builtin" && origin.version !== version
          ? undefined
          : origin?.origin.kind
      const bundled =
        (!kind || kind === "builtin") &&
        compareVersions(version, candidateVersion) < 0 &&
        (await invoke<boolean>("plugin_verify_installed_inventory", { pluginId: id })) === true
      return { version, origin: kind, bundled }
    },
    resolveResource: (relative) => resolveResource(relative),
    assertOwner,
    installFromDirectory: (sourceDir, entry, expectedInstalledVersion) =>
      invoke<{ pluginId: string }>("plugin_install_from_directory", {
        sourceDir,
        expectedPluginId: entry.id,
        expectedFiles: entry.files,
        ...(expectedInstalledVersion ? { expectedInstalledVersion } : {}),
      }),
    ensureOrigin: async (entry, mode) => {
      if (mode !== "installed") {
        assertOwner()
        const current = installed.find((item) => item.manifest.id === entry.id)
        if (current?.manifest.version !== entry.version) return
        const prior = await getInstallOrigin(entry.id)
        if (prior && prior.origin.kind !== "builtin") return
        if (mode === "recorded" && prior?.version === entry.version) return
        const matches = await invoke<boolean>("plugin_verify_installed_inventory", {
          pluginId: entry.id,
          expectedFiles: entry.files,
        })
        if (matches !== true) throw new Error(`Bundled inventory mismatch for ${entry.id}`)
        if (prior?.version === entry.version) return
      }
      assertOwner()
      await recordInstallOrigin(
        { pluginId: entry.id, version: entry.version, origin: { kind: "builtin" } },
        { requireWrite: true, isMirror: () => false }
      )
    },
    readMarker: () => readSeedMarker(),
    writeMarker: (nextMarker) => writeSeedMarker(nextMarker),
    readPending: () => readSeedMarker(undefined, PENDING_INSTALL_KEY),
    writePending: (attempts) => writeSeedMarker(attempts, undefined, PENDING_INSTALL_KEY),
  })
}
