/**
 * Plugin Updater
 *
 * Handles plugin version management, update checking, and installation.
 *
 * ## Two registries, routed by plugin type
 *
 * `checkForUpdates` used to call `marketplace.getPlugin(id)` for **every**
 * installed plugin with no type filter. VS Code extensions are installed from
 * Open VSX and have ids like `esbenp.prettier-vscode`, so that loop was sending
 * them to the *cognia* registry: an information leak (cognia's registry learned
 * which VS Code extensions a user has, for no reason) that also could never
 * return anything, making "check for updates" silently useless for every
 * extension. Routing is now by `manifest.type`:
 *
 * - `"vscode-extension"` -> Open VSX (`checkOpenVsxUpdates`)
 * - everything else      -> the cognia registry
 *
 * ## ...and by where the plugin was installed from
 *
 * Type alone still sent every non-extension id to the default registry: a
 * plugin installed from a Git commit, a local directory, a dev folder or the
 * app bundle got "updates" from whatever registry plugin happened to share its
 * id, and an explicit `autoInstall` replaced it with that package. Only a
 * plugin whose recorded install origin (ADR-0209) is this registry is checked
 * against it, and only an extension installed from Open VSX is checked there.
 * A plugin installed from a GitHub repository is checked against the saved
 * marketplace catalogs of that same repository (`../package/github-updates`).
 * Everything else is updated from where it came from, which this class does
 * not do; `update()` refuses it rather than switching its source.
 *
 * ## Why the Open VSX check is not batched
 *
 * Open VSX has **no batch query on the registry API** — verified live rather
 * than assumed: `GET /api/-/query` and `GET /api/v2/-/query` both reject a
 * second `extensionId` parameter ("must have the format 'namespace.extension'"),
 * and `POST /api/-/query` is deprecated, takes a single `QueryParam`, and 301s
 * back to the GET. A batch form *does* exist at `/vscode/gallery/extensionquery`
 * (Microsoft's gallery protocol, which does accept multiple `filterType: 7`
 * criteria — confirmed working), but adopting it would mean a second response
 * shape, a second set of trust guards, and a dependency on undocumented
 * protocol constants, all to save a handful of requests that the 24h cache
 * mostly serves anyway. So: bounded-concurrency singles, cache first.
 */

import { usePluginStore } from "@/stores/plugin-runtime"
import { prerelease, valid } from "semver"
import { getPluginMarketplace } from "../package/marketplace"
import {
  githubUpdateInfo,
  judgeGithubReleases,
  lookupGithubReleases,
  stageGithubUpdate,
  type GithubInstallOrigin,
  type StagedGithubUpdate,
} from "../package/github-updates"
import { compareVersions } from "../package/dependency-resolver"
import { loggers } from "../core/logger"
import { getPluginBackupManager } from "./backup"
import { getPluginManager } from "../core/manager"
import { capturePluginRuntimeOwner } from "../security/account-runtime-gate"
import { PluginInstallCancelledError, throwIfInstallCancelled } from "./install-cancellation"
import {
  addApprovedWasmPreopens,
  getGrantedPreopens,
  replaceApprovedWasmPreopens,
} from "../security/wasm-grant"
import { getDb } from "@/lib/db/schema"
import { getInstallOrigin, getInstallOrigins } from "@/lib/db/plugin-install-origins"
import { getPlugin, updatePlugin } from "@/lib/db/plugins"
import { baselinePluginMigrationVersion, getPluginDexieMeta } from "@/lib/plugin/dexie/meta"
import {
  assertPluginDataVersion,
  PluginDataVersionError,
} from "@/lib/plugin/dexie/migration-runner"
import { restoreDataTakenSince } from "@/lib/plugin/dexie/data-rollback"
import { codeServerClient, type CodeServerProxyArtifact } from "@/lib/codeserver/client"
import { stageManagedIdeProxy } from "../ide/proxy-manager"
import {
  isBuiltinPlugin,
  recordInstallOrigin,
  resolvePluginOrigin,
  type PluginInstallLocation,
} from "../origin/install-origin"
import {
  isPluginRuntimeStopped,
  quiesceRuntime,
  restoreRuntimeState,
  runtimeResumeStateOf,
  type RuntimeResumeState,
} from "./runtime-state"
import type { Plugin, PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginInstallOrigin } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import type { StagedPluginTransaction } from "../package/marketplace"
import type { PluginGraphReservation } from "../core/lifecycle-coordinator"
import { findProgramGaps, type UnmetProgram } from "../cli-tools/binary-status"
// Type-only: erased at compile time, so the Open VSX modules stay behind the
// dynamic imports in `checkOpenVsxUpdates` and out of the default bundle.
import type { OpenVsxClient } from "@/lib/plugin/vscode-shim/openvsx-client"

// =============================================================================
// Types
// =============================================================================

import {
  PLUGIN_UPDATES_AVAILABLE_EVENT,
  type CogsetPin,
  type PluginUpdatesAvailableDetail,
  type UpdateInfo,
} from "./update-events"

import {
  PluginUpdateScopeReviewError,
  reviewUpdateManifest,
  type ApprovedUpdateScopeReview,
  type UpdateScopeReview,
} from "./update-preflight"

export { PLUGIN_UPDATES_AVAILABLE_EVENT }
export type { ApprovedUpdateScopeReview, UpdateScopeReview }
export type { CogsetPin, PluginUpdatesAvailableDetail, UpdateInfo }

/** Pins of the applied cogset, by plugin id. */
export async function resolveAppliedCogsetPins(): Promise<Map<string, CogsetPin>> {
  const { getCogset, getCogsetState } = await import("@/lib/db/plugin-cogsets")
  const state = await getCogsetState()
  const cogset = state.appliedCogsetId ? await getCogset(state.appliedCogsetId) : undefined
  const pins = new Map<string, CogsetPin>()
  for (const member of cogset?.members ?? []) {
    if (!member.expectedVersion) continue
    pins.set(member.pluginId, {
      cogsetId: cogset!.id,
      cogsetName: cogset!.name,
      pinnedVersion: member.expectedVersion,
    })
  }
  return pins
}

interface PluginUpdateOptions {
  version?: string
  backup?: boolean
  force?: boolean
  approvedScopeReview?: ApprovedUpdateScopeReview
}

export interface UpdateResult {
  success: boolean
  pluginId: string
  previousVersion: string
  newVersion: string
  duration: number
  error?: string
  /** Cancelled through {@link PluginUpdater.cancelUpdate} before the package changed. */
  cancelled?: true
  requiresRestart?: boolean
  /**
   * Programs that the installed version does not work without and that are not
   * on this computer. An update does not wait for them, as enabling does not.
   */
  missingPrograms?: UnmetProgram[]
  reviewRequired?: UpdateScopeReview
  rollback?: {
    attempted: boolean
    succeeded: boolean
    error?: string
  }
}

export interface UpdateProgress {
  pluginId: string
  stage:
    "checking" | "downloading" | "backing_up" | "installing" | "verifying" | "complete" | "error"
  progress: number
  message: string
  error?: string
}

export interface AutoUpdateConfig {
  enabled: boolean
  checkInterval: number
  autoInstall: boolean
  notifyOnly: boolean
  excludePlugins: string[]
  allowPrerelease: boolean
}

export interface UpdateCheckReport {
  updates: UpdateInfo[]
  /** Plugin IDs whose update status was authoritatively determined (including non-registry origins). */
  checkedIds: Set<string>
  /** Plugin IDs whose origin or upstream lookup failed (e.g. offline/5xx); existing badge must be kept. */
  failedIds: Set<string>
  /** Registry authoritatively has no entry, distinct from no new version. */
  missingIds: Set<string>
  /** Plugins updated outside the supported registries. */
  uncheckableIds?: Set<string>
}

export interface UpdaterConfig {
  autoCheck: boolean
  checkIntervalMs: number
  maxConcurrentUpdates: number
  backupBeforeUpdate: boolean
  verifyAfterUpdate: boolean
}

type ProgressHandler = (progress: UpdateProgress) => void

/**
 * One installed plugin, with everything the routing decision needs.
 *
 * `targetPlatform` is the platform the extension was *installed as*, read back
 * from its manifest. See `resolveOpenVsxLatest` for why re-deriving it from the
 * current machine would be a bug.
 */
interface InstalledPluginRef {
  id: string
  version: string
  builtin?: true
  /** `manifest.type` — `"vscode-extension"` routes to Open VSX. */
  type?: string
  /** Recorded `manifest.vscodeExtension.targetPlatform`. */
  targetPlatform?: string
}

interface GithubInstalledRef extends InstalledPluginRef {
  origin: GithubInstallOrigin
}

/**
 * How many Open VSX lookups may be in flight at once.
 *
 * The old loop was serial and unbounded (N+1 round trips, one at a time). Four
 * keeps a 30-extension check fast without becoming the reason a user meets the
 * registry's `x-ratelimit-limit: 10800`.
 */
export const OPEN_VSX_CHECK_CONCURRENCY = 4
const REGISTRY_CHECK_CONCURRENCY = 4

/**
 * Read the routing facts off an installed plugin's manifest.
 *
 * `targetPlatform` comes from the manifest the *adapter* built, never from an
 * extension-supplied field: `manifest-adapter.ts` reconstructs the
 * `vscodeExtension` block from scratch, so an extension cannot self-declare the
 * platform its updates are checked against.
 */
function toInstalledRef(
  id: string,
  manifest: PluginManifest,
  location: PluginInstallLocation
): InstalledPluginRef {
  const targetPlatform = manifest.vscodeExtension?.targetPlatform
  return {
    id,
    version: manifest.version,
    ...(isBuiltinPlugin(location) ? { builtin: true as const } : {}),
    ...(manifest.type ? { type: manifest.type } : {}),
    ...(typeof targetPlatform === "string" ? { targetPlatform } : {}),
  }
}

/**
 * Run `task` over `items` with at most `limit` concurrent executions,
 * preserving input order in the result.
 *
 * Workers pull from a shared cursor rather than the list being pre-sliced into
 * `limit` chunks: with chunking, one slow lookup stalls its whole chunk while
 * other workers sit idle.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

// =============================================================================
// Plugin Updater
// =============================================================================

/** Where an installed plugin came from (ADR-0209); `undefined` when unknown. */
export type ResolveInstallOrigin = (pluginId: string) => Promise<PluginInstallOrigin | undefined>

async function resolveRecordedInstallOrigin(
  pluginId: string
): Promise<PluginInstallOrigin | undefined> {
  const row = usePluginStore.getState().plugins[pluginId]
  return resolvePluginOrigin({ path: row?.path }, await getInstallOrigin(pluginId))
}

/** Whether an install came from the registry this build uses; null is no registry. */
function sameRegistry(installedFrom: string, current: string | null): current is string {
  return current !== null && installedFrom.replace(/\/+$/, "") === current.replace(/\/+$/, "")
}

function describeOrigin(origin: PluginInstallOrigin | undefined): string {
  if (!origin) return "an unrecorded source"
  if (origin.kind === "local") return `a local ${origin.via}`
  if (origin.kind === "registry") return `the registry ${origin.registryUrl}`
  if (origin.kind === "github") return `the GitHub repository ${origin.owner}/${origin.repo}`
  return origin.kind
}

/** A package staged beside the installed one, and what to record once it is live. */
interface StagedRelease {
  staged: StagedPluginTransaction & {
    manifest: PluginManifest
    /** Absent for a source that carries no receipt, so no IDE proxy is built from it. */
    stagedPath?: string
  }
  origin: PluginInstallOrigin
  details?: StagedGithubUpdate["details"]
}

/** Stands in for a pin when the pins could not be read. */
const UNKNOWN_PIN: CogsetPin = { cogsetId: "", cogsetName: "", pinnedVersion: "" }

/** Never fails the update: it is done by then. */
async function missingProgramsOf(
  manifest: PluginManifest
): Promise<Pick<UpdateResult, "missingPrograms">> {
  try {
    const { required } = await findProgramGaps(manifest)
    return required.length > 0 ? { missingPrograms: required } : {}
  } catch (error) {
    loggers.manager.warn(`[Updater] The programs of ${manifest.id} could not be checked:`, error)
    return {}
  }
}

export class PluginUpdater {
  private config: UpdaterConfig
  private autoUpdateConfig: AutoUpdateConfig | null = null
  private progressHandlers: Set<ProgressHandler> = new Set()
  private pendingUpdates: Map<string, UpdateInfo> = new Map()
  private readonly activeUpdates = new Map<string, AbortController>()
  private updateHistory: UpdateResult[] = []
  private checkInterval: ReturnType<typeof setInterval> | null = null
  private isChecking = false
  private checkQueue: Promise<unknown> = Promise.resolve()
  private activation?: ReturnType<typeof capturePluginRuntimeOwner>

  private currentOwner(): AbortSignal {
    if (this.activation && !this.activation.signal.aborted) return this.activation.signal
    const owner = capturePluginRuntimeOwner()
    this.activation = owner
    owner.signal.addEventListener(
      "abort",
      () => {
        owner.dispose()
        this.pendingUpdates.clear()
        this.updateHistory = []
        this.checkQueue = Promise.resolve()
      },
      { once: true }
    )
    return owner.signal
  }

  private resolveCogsetPins: () => Promise<Map<string, CogsetPin>>
  private resolveInstallOrigin: ResolveInstallOrigin
  private recordOrigin: typeof recordInstallOrigin

  constructor(
    config: Partial<UpdaterConfig> = {},
    deps: {
      resolveCogsetPins?: () => Promise<Map<string, CogsetPin>>
      resolveInstallOrigin?: ResolveInstallOrigin
      recordOrigin?: typeof recordInstallOrigin
    } = {}
  ) {
    this.resolveCogsetPins = deps.resolveCogsetPins ?? resolveAppliedCogsetPins
    this.resolveInstallOrigin = deps.resolveInstallOrigin ?? resolveRecordedInstallOrigin
    this.recordOrigin = deps.recordOrigin ?? recordInstallOrigin
    this.config = {
      autoCheck: false,
      checkIntervalMs: 3600000, // 1 hour
      maxConcurrentUpdates: 3,
      backupBeforeUpdate: true,
      verifyAfterUpdate: true,
      ...config,
    }
  }

  // ===========================================================================
  // Update Checking
  // ===========================================================================

  async checkForUpdates(pluginIds?: string[]): Promise<UpdateInfo[]> {
    const report = await this.checkForUpdatesDetailed(pluginIds)
    return report.updates
  }

  /**
   * Authoritative update check returning updates alongside `checkedIds` and
   * `failedIds` so registry sync preserves badges on offline failures instead
   * of clearing them, and serializes overlapping checks instead of returning
   * an empty array mid-flight (M03).
   */
  async checkForUpdatesDetailed(pluginIds?: string[]): Promise<UpdateCheckReport> {
    const owner = this.currentOwner()
    const run = this.checkQueue.then(() => this.runCheckForUpdatesDetailed(owner, pluginIds))
    this.checkQueue = run.catch(() => undefined)
    return run
  }

  private async runCheckForUpdatesDetailed(
    owner: AbortSignal,
    pluginIds?: string[]
  ): Promise<UpdateCheckReport> {
    throwIfInstallCancelled(owner)
    this.isChecking = true
    const updates: UpdateInfo[] = []
    const checkedIds = new Set<string>()
    const failedIds = new Set<string>()

    try {
      const installedPlugins = pluginIds
        ? await this.getPluginVersions(pluginIds)
        : await this.getAllInstalledPlugins()
      throwIfInstallCancelled(owner)
      const allowPrerelease = this.autoUpdateConfig?.allowPrerelease ?? false

      // Partition before any lookup. A VS Code extension id must never reach
      // the cognia registry, and no plugin may be checked against a source it
      // was not installed from — see the module doc.
      const routed = await this.routeByInstallOrigin(installedPlugins)
      throwIfInstallCancelled(owner)
      for (const id of routed.uncheckableIds) {
        checkedIds.add(id)
      }
      for (const id of routed.failedOriginIds) {
        failedIds.add(id)
      }

      const [cognia, openVsx, github] = await Promise.all([
        this.checkCogniaUpdates(routed.registry, allowPrerelease),
        this.checkOpenVsxUpdates(routed.openVsx, allowPrerelease),
        this.checkGithubUpdates(routed.github, allowPrerelease),
      ])
      throwIfInstallCancelled(owner)

      for (const id of [...cognia.checkedIds, ...openVsx.checkedIds, ...github.checkedIds]) {
        checkedIds.add(id)
      }
      for (const id of [...cognia.failedIds, ...openVsx.failedIds, ...github.failedIds]) {
        failedIds.add(id)
      }
      updates.push(...cognia.updates, ...openVsx.updates, ...github.updates)
      for (const id of checkedIds) this.pendingUpdates.delete(id)
      for (const update of updates) this.pendingUpdates.set(update.pluginId, update)

      for (const id of pluginIds ?? []) {
        if (!checkedIds.has(id)) failedIds.add(id)
      }
      return {
        updates,
        checkedIds,
        failedIds,
        missingIds: new Set([...cognia.missingIds, ...openVsx.missingIds]),
        uncheckableIds: new Set([...routed.uncheckableIds, ...github.uncheckableIds]),
      }
    } finally {
      this.isChecking = false
    }
  }

  /** Split installed plugins by the source they may be updated from. */
  private async routeByInstallOrigin(installedPlugins: InstalledPluginRef[]): Promise<{
    registry: InstalledPluginRef[]
    openVsx: InstalledPluginRef[]
    github: GithubInstalledRef[]
    uncheckableIds: Set<string>
    failedOriginIds: Set<string>
  }> {
    const registryUrl = getPluginMarketplace().getRegistryUrl()
    const registry: InstalledPluginRef[] = []
    const openVsx: InstalledPluginRef[] = []
    const github: GithubInstalledRef[] = []
    const uncheckableIds = new Set<string>()
    const failedOriginIds = new Set<string>()
    const plugins: InstalledPluginRef[] = []
    for (const plugin of installedPlugins) {
      if (plugin.builtin) uncheckableIds.add(plugin.id)
      else plugins.push(plugin)
    }
    let origins: (PluginInstallOrigin | undefined)[] | undefined
    if (plugins.length && this.resolveInstallOrigin === resolveRecordedInstallOrigin) {
      try {
        const records = await getInstallOrigins(plugins.map((plugin) => plugin.id))
        const installed = usePluginStore.getState().plugins
        origins = records.map((record, index) =>
          resolvePluginOrigin({ path: installed[plugins[index].id]?.path }, record)
        )
      } catch (error) {
        // A bulk read failure must not mark every row as local or drop its badge.
        loggers.manager.warn("[Updater] Retrying install origin reads individually", error)
      }
    }
    origins ??= await mapWithConcurrency(plugins, REGISTRY_CHECK_CONCURRENCY, async (plugin) => {
      try {
        return await this.resolveInstallOrigin(plugin.id)
      } catch (error) {
        loggers.manager.warn(`[Updater] Install origin of ${plugin.id} is unreadable:`, error)
        failedOriginIds.add(plugin.id)
        return undefined
      }
    })
    for (const [index, plugin] of plugins.entries()) {
      if (failedOriginIds.has(plugin.id)) continue
      const origin = origins[index]
      if (plugin.type === "vscode-extension") {
        if (origin?.kind === "openvsx") openVsx.push(plugin)
        else uncheckableIds.add(plugin.id)
      } else if (origin?.kind === "registry" && sameRegistry(origin.registryUrl, registryUrl)) {
        registry.push(plugin)
      } else if (origin?.kind === "github") {
        github.push({ ...plugin, origin })
      } else {
        uncheckableIds.add(plugin.id)
      }
    }
    return { registry, openVsx, github, uncheckableIds, failedOriginIds }
  }

  /**
   * Check the cognia registry for the newest version allowed by policy.
   */
  private async checkCogniaUpdates(
    plugins: InstalledPluginRef[],
    allowPrerelease: boolean
  ): Promise<UpdateCheckReport> {
    const updates: UpdateInfo[] = []
    const checkedIds = new Set<string>()
    const failedIds = new Set<string>()
    const missingIds = new Set<string>()
    if (plugins.length === 0) return { updates, checkedIds, failedIds, missingIds }
    const marketplace = getPluginMarketplace()

    const resolved = await mapWithConcurrency(
      plugins,
      REGISTRY_CHECK_CONCURRENCY,
      async ({ id, version }): Promise<UpdateInfo | null> => {
        this.emitProgress({
          pluginId: id,
          stage: "checking",
          progress: 0,
          message: `Checking ${id} for updates...`,
        })

        try {
          const latestInfo = await marketplace.getPlugin(id, { strict: true })
          if (!latestInfo) {
            missingIds.add(id)
            checkedIds.add(id)
            return null
          }
          let latestVersion = latestInfo.latestVersion
          let releaseDate = latestInfo.updatedAt
          if (!allowPrerelease && prerelease(latestVersion)) {
            const stable = (await marketplace.getVersions(id, { strict: true }))
              .filter((candidate) => valid(candidate.version) && !prerelease(candidate.version))
              .sort((a, b) => compareVersions(b.version, a.version))[0]
            if (!stable) {
              checkedIds.add(id)
              return null
            }
            latestVersion = stable.version
            releaseDate = stable.publishedAt
          }
          const newer = this.isNewerVersion(version, latestVersion)
          checkedIds.add(id)
          if (newer) {
            const updateInfo: UpdateInfo = {
              pluginId: id,
              currentVersion: version,
              latestVersion,
              releaseDate,
              breaking: this.isMajorUpdate(version, latestVersion),
            }

            return updateInfo
          }
        } catch (error) {
          loggers.manager.warn(`[Updater] Failed to check ${id}:`, error)
          failedIds.add(id)
        }
        return null
      }
    )
    for (const item of resolved) if (item) updates.push(item)

    return { updates, checkedIds, failedIds, missingIds }
  }

  /**
   * Check installed VS Code extensions against Open VSX.
   *
   * Cache first (24h TTL, owned by `openvsx-cache`), then bounded-concurrency
   * single queries for whatever is stale. One extension's failure is logged and
   * skipped rather than failing the whole check — an unreachable registry
   * shouldn't hide the cognia updates that resolved fine.
   */
  private async checkOpenVsxUpdates(
    extensions: InstalledPluginRef[],
    allowPrerelease: boolean
  ): Promise<UpdateCheckReport> {
    const updates: UpdateInfo[] = []
    const checkedIds = new Set<string>()
    const failedIds = new Set<string>()
    const missingIds = new Set<string>()
    if (extensions.length === 0) return { updates, checkedIds, failedIds, missingIds }

    // Lazy: the Open VSX client + cache are desktop-install concerns and have
    // no business loading for a user who has never installed an extension.
    const [{ getOpenVsxClient }, cache, { resolveVersion }] = await Promise.all([
      import("@/lib/plugin/vscode-shim/openvsx-client"),
      import("@/lib/plugin/vscode-shim/openvsx-cache"),
      import("@/lib/plugin/vscode-shim/openvsx-version"),
    ])
    const client = getOpenVsxClient()

    const resolved = await mapWithConcurrency(
      extensions,
      OPEN_VSX_CHECK_CONCURRENCY,
      async (ref): Promise<UpdateInfo | null> => {
        this.emitProgress({
          pluginId: ref.id,
          stage: "checking",
          progress: 0,
          message: `Checking ${ref.id} for updates...`,
        })
        try {
          const latestVersion = await this.resolveOpenVsxLatest(ref, allowPrerelease, {
            client,
            cache,
            resolveVersion,
          })
          if (!latestVersion) missingIds.add(ref.id)
          const newer = latestVersion && this.isNewerVersion(ref.version, latestVersion)
          checkedIds.add(ref.id)
          if (!latestVersion || !newer) {
            return null
          }

          const updateInfo: UpdateInfo = {
            pluginId: ref.id,
            currentVersion: ref.version,
            latestVersion,
            breaking: this.isMajorUpdate(ref.version, latestVersion),
          }
          return updateInfo
        } catch (error) {
          loggers.manager.warn(`[Updater] Failed to check ${ref.id} against Open VSX:`, error)
          failedIds.add(ref.id)
          return null
        }
      }
    )

    for (const item of resolved) {
      if (item !== null) updates.push(item)
    }
    return { updates, checkedIds, failedIds, missingIds }
  }

  /**
   * Check plugins installed from GitHub against the saved catalogs of their own
   * repository. One that no catalog lists has nothing to compare with.
   */
  private async checkGithubUpdates(
    plugins: GithubInstalledRef[],
    allowPrerelease: boolean
  ): Promise<
    Pick<UpdateCheckReport, "updates" | "checkedIds" | "failedIds"> & {
      uncheckableIds: Set<string>
    }
  > {
    const updates: UpdateInfo[] = []
    const checkedIds = new Set<string>()
    const failedIds = new Set<string>()
    const uncheckableIds = new Set<string>()
    if (plugins.length === 0) return { updates, checkedIds, failedIds, uncheckableIds }

    let answers: Awaited<ReturnType<typeof lookupGithubReleases>>
    try {
      answers = await lookupGithubReleases(plugins)
    } catch (error) {
      loggers.manager.warn("[Updater] Failed to read the saved GitHub marketplaces:", error)
      return {
        updates,
        checkedIds,
        failedIds: new Set(plugins.map(({ id }) => id)),
        uncheckableIds,
      }
    }
    for (const { id, version } of plugins) {
      const verdict = judgeGithubReleases(version, answers.get(id)!, allowPrerelease)
      if (verdict.kind === "update") {
        const updateInfo = githubUpdateInfo(id, version, verdict.release.version)
        updates.push(updateInfo)
        checkedIds.add(id)
        continue
      }
      if (verdict.kind === "failed") {
        loggers.manager.warn(`[Updater] Failed to check ${id} on GitHub: ${verdict.message}`)
        failedIds.add(id)
        continue
      }
      checkedIds.add(id)
      if (verdict.kind === "unlisted") uncheckableIds.add(id)
    }
    return { updates, checkedIds, failedIds, uncheckableIds }
  }

  /**
   * Resolve one extension under the effective prerelease policy, or `null` if
   * the registry has nothing installable.
   *
   * Two things this deliberately does not do:
   *
   * 1. **Re-derive the platform from this machine.** The query uses the
   *    `targetPlatform` recorded at install. An extension installed via the
   *    `universal` fallback must keep being checked as `universal`; asking for
   *    the host platform instead would surface a platform-specific build as an
   *    "update" and swap a working install for one that dies at spawn.
   * 2. **Trust `versionAlias: ["latest"]`.** Open VSX's `latest` means newest
   *    *published*, and rust-analyzer's `latest` is literally a pre-release.
   *    Selection goes through `resolveVersion`, which reads the `preRelease`
   *    boolean and never the alias, so the check never nags a user to "update"
   *    onto a pre-release they didn't opt into.
   */
  private async resolveOpenVsxLatest(
    ref: InstalledPluginRef,
    allowPrerelease: boolean,
    deps: {
      client: Pick<OpenVsxClient, "queryExtension">
      cache: typeof import("@/lib/plugin/vscode-shim/openvsx-cache")
      resolveVersion: typeof import("@/lib/plugin/vscode-shim/openvsx-version").resolveVersion
    }
  ): Promise<string | null> {
    // `getCached` returns undefined for a row past its 24h TTL, so a stale
    // entry falls through to a real query without any check here.
    // The shared cache stores a single selection, not the available channels.
    // Opt-in must query again; a stable cache hit cannot prove no beta exists.
    const cached = allowPrerelease ? undefined : await deps.cache.getCached(ref.id)
    const cachedPayload = cached?.payload
    const cachedPrerelease =
      cachedPayload !== null &&
      typeof cachedPayload === "object" &&
      "preRelease" in cachedPayload &&
      cachedPayload.preRelease === true
    if (cached && !cachedPrerelease && !prerelease(cached.latestVersion)) {
      return cached.latestVersion
    }

    const response = await deps.client.queryExtension({
      extensionId: ref.id,
      ...(ref.targetPlatform ? { targetPlatform: ref.targetPlatform } : {}),
      includeAllVersions: true,
    })
    if (response.extensions.length === 0) return null

    const chosen = deps.resolveVersion(response.extensions, { allowPrerelease })
    if (!allowPrerelease) {
      await deps.cache.putCached([deps.cache.cacheRowFromQueryEntry(chosen)])
    }
    return chosen.version
  }

  async checkPluginUpdate(pluginId: string): Promise<UpdateInfo | null> {
    const updates = await this.checkForUpdates([pluginId])
    return updates.find((u) => u.pluginId === pluginId) || null
  }

  getPendingUpdates(): UpdateInfo[] {
    return Array.from(this.pendingUpdates.values())
  }

  clearPendingUpdate(pluginId: string): void {
    this.pendingUpdates.delete(pluginId)
  }

  // ===========================================================================
  // Update Installation
  // ===========================================================================

  async update(pluginId: string, options: PluginUpdateOptions = {}): Promise<UpdateResult> {
    const owner = this.currentOwner()
    if (owner.aborted)
      return {
        success: false,
        pluginId,
        cancelled: true,
        previousVersion: "",
        newVersion: options.version ?? "",
        duration: 0,
      }
    if (this.activeUpdates.has(pluginId)) {
      return {
        success: false,
        pluginId,
        previousVersion: this.getPluginVersion(pluginId) ?? "",
        newVersion: options.version ?? this.pendingUpdates.get(pluginId)?.latestVersion ?? "",
        duration: 0,
        error: `An update is already in progress for ${pluginId}`,
      }
    }
    const controller = new AbortController()
    this.activeUpdates.set(pluginId, controller)
    try {
      return await this.applyUpdate(
        pluginId,
        options,
        AbortSignal.any([controller.signal, owner]),
        owner
      )
    } finally {
      this.activeUpdates.delete(pluginId)
    }
  }

  private async applyUpdate(
    pluginId: string,
    options: PluginUpdateOptions,
    signal: AbortSignal,
    owner: AbortSignal
  ): Promise<UpdateResult> {
    const startTime = Date.now()
    const marketplace = getPluginMarketplace()
    const updateInfo = this.pendingUpdates.get(pluginId)

    // A VS Code extension cannot be updated headlessly. Not a stub — a
    // refusal, and the correct one: a new version can request new permissions,
    // and `update()` has no consent callbacks to surface them with. Applying it
    // silently (which `runAutoUpdate`'s `autoInstall` would do) means the user
    // consented to v1's permissions and gets v2's. The marketplace UI drives
    // the same install through `runMarketplaceInstall`, where consent exists.
    //
    // The alternative — falling through — would query the cognia registry for
    // an Open VSX id and fail with "Version X is not available in marketplace",
    // which tells the user nothing about what actually happened.
    if (this.isVscodeExtension(pluginId)) {
      return {
        success: false,
        pluginId,
        previousVersion: updateInfo?.currentVersion ?? this.getPluginVersion(pluginId) ?? "",
        newVersion: options.version || updateInfo?.latestVersion || "",
        duration: Date.now() - startTime,
        error:
          `${pluginId} is a VS Code extension. Update it from the marketplace's VS Code section — ` +
          `a new version may request new permissions, which have to be reviewed before it is installed.`,
      }
    }

    if (!updateInfo && !options.force) {
      return {
        success: false,
        pluginId,
        previousVersion: "",
        newVersion: options.version || "",
        duration: 0,
        error: "No pending update found",
      }
    }

    // An update replaces the package, so it may only come from where the plugin
    // was installed: this registry, or its own GitHub repository. Anything else
    // is updated from its own source, never switched to a same-id package.
    let origin: PluginInstallOrigin | undefined
    try {
      const installed = usePluginStore.getState().plugins[pluginId] ?? (await getPlugin(pluginId))
      origin = isBuiltinPlugin(installed)
        ? { kind: "builtin" }
        : await this.resolveInstallOrigin(pluginId)
    } catch (error) {
      loggers.manager.warn(`[Updater] Install origin of ${pluginId} is unreadable:`, error)
    }
    const registryUrl = marketplace.getRegistryUrl()
    const fromRegistry =
      origin?.kind === "registry" && sameRegistry(origin.registryUrl, registryUrl)
    if (!fromRegistry && origin?.kind !== "github") {
      return {
        success: false,
        pluginId,
        previousVersion: updateInfo?.currentVersion ?? this.getPluginVersion(pluginId) ?? "",
        newVersion: options.version || updateInfo?.latestVersion || "",
        duration: Date.now() - startTime,
        error:
          `${pluginId} was installed from ${describeOrigin(origin)}, not from ${registryUrl ?? "a registry this build uses"}; ` +
          `update it from where it was installed.`,
      }
    }

    const currentVersion = updateInfo?.currentVersion || this.getPluginVersion(pluginId) || ""
    let targetVersion = options.version || updateInfo?.latestVersion || ""
    const installedManifest = usePluginStore.getState().plugins[pluginId]?.manifest
    // What was live before teardown; restored after commit, or after a
    // failure that left the package untouched.
    let resumeState: RuntimeResumeState = "stopped"
    let quiesced = false
    let restartRequired = false
    let backupId: string | undefined
    let packageMutationStarted = false
    let stagedUpdate: StagedRelease["staged"] | undefined
    let stagedProxy: CodeServerProxyArtifact | null = null
    let lifecycleManager: ReturnType<typeof getPluginManager> | undefined
    let graphReservation: PluginGraphReservation | undefined
    let priorWasmPreopens: string[] | undefined
    try {
      signal.throwIfAborted()
      if (!targetVersion && origin?.kind !== "github") {
        const latest = await marketplace.getPlugin(pluginId)
        targetVersion = latest?.latestVersion || ""
        signal.throwIfAborted()
      }
      if (!targetVersion) {
        throw new Error(`No target version available for plugin ${pluginId}`)
      }

      // Step 1: Stage and authenticate the new package without touching the
      // working install.
      this.emitProgress({
        pluginId,
        stage: "downloading",
        progress: 30,
        message: `Downloading version ${targetVersion}...`,
      })

      const release =
        origin?.kind === "github"
          ? await this.stageFromGithub(pluginId, origin, targetVersion, signal)
          : await this.stageFromRegistry(pluginId, registryUrl!, targetVersion, signal)
      stagedUpdate = release.staged
      signal.throwIfAborted()
      if (
        stagedUpdate.version !== targetVersion ||
        stagedUpdate.manifest.version !== targetVersion
      ) {
        throw new Error(`Staged plugin does not match requested version ${targetVersion}`)
      }
      const approvedReview = reviewUpdateManifest(
        usePluginStore.getState().plugins[pluginId]?.manifest,
        stagedUpdate.manifest,
        options.approvedScopeReview
      )
      stagedProxy = stagedUpdate.stagedPath
        ? await stageManagedIdeProxy({
            manifest: stagedUpdate.manifest,
            path: stagedUpdate.stagedPath,
          } as Plugin)
        : null
      signal.throwIfAborted()

      // Step 2: Quiesce the old runtime before the host atomically replaces
      // its package tree. This also tears down the old managed proxy providers.
      const manager = getPluginManager()
      lifecycleManager = manager
      graphReservation = manager.reservePluginRuntimeGraph(pluginId)
      resumeState = runtimeResumeStateOf(usePluginStore.getState().plugins[pluginId]?.status)
      quiesced = true
      await quiesceRuntime(manager, pluginId, resumeState, "transactional-update")
      signal.throwIfAborted()

      // Step 3: Snapshot package + host-owned state, after package/proxy
      // validation and the declarative migration dry run succeeded. The runtime
      // is stopped by now: restoring this snapshot must not lose what the
      // plugin saved after it.
      this.emitProgress({
        pluginId,
        stage: "backing_up",
        progress: 45,
        message: "Creating backup...",
      })

      const backupResult = await getPluginBackupManager().createBackup(pluginId, {
        reason: "pre-update",
        metadata: {
          targetVersion,
          transactionId: stagedUpdate.transactionId,
          proxySha256: stagedProxy?.sha256,
        },
      })
      if (!backupResult.success || !backupResult.backup) {
        throw new Error(backupResult.error || "Backup creation failed")
      }
      backupId = backupResult.backup.id
      signal.throwIfAborted()

      // Step 4: Commit the exact staged tree with a same-filesystem rename.
      this.emitProgress({
        pluginId,
        stage: "installing",
        progress: 60,
        message: "Installing update...",
      })

      // Capture the legacy data's version before refreshing the installed
      // manifest; a later activation must only run migrations above it.
      if (installedManifest?.dexie) {
        await baselinePluginMigrationVersion(
          getDb(),
          pluginId,
          Number.parseInt(installedManifest.version.split(".")[0], 10)
        )
      }
      const staged = stagedUpdate
      await manager.withPluginPackageMutation(pluginId, async () => {
        signal.throwIfAborted()
        if (!(await this.isRuntimeStopped(manager, pluginId))) {
          restartRequired = true
          throw new Error(
            `Plugin ${pluginId} still has live or unresolved runtime resources; a restart is required before updating`
          )
        }
        // Once recovery is armed, finish the transaction or roll it back.
        signal.throwIfAborted()
        getPluginBackupManager().beginUpdateRecovery(backupId!)
        packageMutationStarted = true
        await marketplace.commitStagedPluginUpdate(staged)
      })

      await this.refreshRuntimePlugins(owner)

      // Step 5: Verify the package projection before live activation.
      if (this.config.verifyAfterUpdate) {
        this.emitProgress({
          pluginId,
          stage: "verifying",
          progress: 90,
          message: "Verifying installation...",
        })

        const verified = await this.verifyInstallation(pluginId, targetVersion)
        if (!verified) {
          throw new Error("Update verification failed")
        }
      }

      // Step 6: Return the plugin to the state it was in: an update is not a
      // reason to activate a plugin that was only loaded, or to wake one that
      // was idle-suspended. Live activation performs the runtime/proxy
      // handshake; the code-server host first attempts a hot activation,
      // restarts only the extension host if necessary, and restores the old
      // proxy on failure.
      owner.throwIfAborted()
      if (stagedProxy && (resumeState === "enabled" || resumeState === "suspended")) {
        await codeServerClient.activateProxy(stagedProxy)
        owner.throwIfAborted()
      }
      // Persist newly approved WASM preopens before restoring/activating so
      // normal load, restart and recovery share the same approved scope.
      // Any explicit subset is intersected with the reviewed widened set so
      // unreviewed paths can never enter the ledger, and prior preopens are
      // snapshotted for rollback if post-commit activation fails.
      if (approvedReview && approvedReview.details.wasmPreopens.length > 0) {
        const allowedSet = new Set(approvedReview.details.wasmPreopens)
        const requested = options.approvedScopeReview?.approvedWasmPreopens
        const preopensToGrant = requested
          ? requested.filter((path) => allowedSet.has(path))
          : approvedReview.details.wasmPreopens
        if (preopensToGrant.length > 0) {
          priorWasmPreopens = await getGrantedPreopens(pluginId)
          owner.throwIfAborted()
          await addApprovedWasmPreopens(pluginId, preopensToGrant, "user")
          owner.throwIfAborted()
        }
      }
      await restoreRuntimeState(manager, pluginId, resumeState, "transactional-update")
      owner.throwIfAborted()
      await marketplace.finalizeStagedPluginUpdate(stagedUpdate)
      owner.throwIfAborted()
      getPluginBackupManager().completeUpdateRecovery(backupId)

      // The origin describes the bytes now installed. Left at the previous
      // version, a cogpack export would no longer recognise this install as
      // the registry release and would embed it instead (ADR-0209).
      await this.recordOrigin({ pluginId, version: targetVersion, origin: release.origin })
      if (release.details && !owner.aborted) {
        // Descriptive source metadata is not part of the update.
        await updatePlugin(pluginId, release.details).catch((error) =>
          loggers.manager.warn(`[Updater] Source details of ${pluginId} were not saved:`, error)
        )
      }

      const result: UpdateResult = {
        success: true,
        pluginId,
        previousVersion: currentVersion,
        newVersion: targetVersion,
        duration: Date.now() - startTime,
        requiresRestart: await this.requiresRestart(),
        ...(await missingProgramsOf(staged.manifest)),
      }

      if (!owner.aborted) {
        this.pendingUpdates.delete(pluginId)
        this.updateHistory.push(result)
        this.emitProgress({
          pluginId,
          stage: "complete",
          progress: 100,
          message: "Update complete!",
        })
      }
      return result
    } catch (error) {
      const originalError = error instanceof Error ? error.message : String(error)
      let errorMessage = originalError
      let rollback: UpdateResult["rollback"]
      let requiresRestart =
        restartRequired ||
        (error instanceof Error && error.name === "PluginActivationConflictError") ||
        Boolean(lifecycleManager?.hasUnresolvedActivationResources(pluginId))

      if (requiresRestart && !packageMutationStarted) {
        errorMessage = `${originalError}; a restart is required before updating ${pluginId}`
      }

      if (!packageMutationStarted && stagedUpdate) {
        await marketplace.discardStagedPluginUpdate(stagedUpdate).catch((discardError) => {
          errorMessage = `${errorMessage}; discard staged update: ${String(discardError)}`
        })
      }
      if (owner.aborted) {
        return {
          success: false,
          pluginId,
          previousVersion: currentVersion,
          newVersion: targetVersion,
          duration: Date.now() - startTime,
          error: errorMessage,
          requiresRestart: quiesced || requiresRestart,
          ...(packageMutationStarted ? {} : { cancelled: true }),
        }
      }
      if (!packageMutationStarted && quiesced && !requiresRestart && lifecycleManager) {
        // The package never changed, so the plugin that was running is still
        // on disk: bring it back instead of leaving a working install stopped.
        try {
          await restoreRuntimeState(
            lifecycleManager,
            pluginId,
            resumeState,
            "transactional-update-restore"
          )
        } catch (restoreError) {
          requiresRestart = true
          errorMessage = `${errorMessage}; restore previous runtime: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
        }
      } else if (packageMutationStarted && backupId) {
        rollback = { attempted: true, succeeded: false }
        const failures: string[] = []
        let packageRestored = false
        try {
          const manager = lifecycleManager ?? getPluginManager()
          const liveStatus = usePluginStore.getState().plugins[pluginId]?.status
          if (liveStatus === "enabled" || liveStatus === "suspended") {
            await manager
              .disablePlugin(pluginId, "transactional-update-rollback", { temporary: true })
              .catch((rollbackError) =>
                failures.push(`disable updated runtime: ${String(rollbackError)}`)
              )
            owner.throwIfAborted()
          }
          await manager
            .unloadPlugin(pluginId, { temporary: true })
            .catch((rollbackError) =>
              failures.push(`unload updated runtime: ${String(rollbackError)}`)
            )
          const restored = await manager.withPluginPackageMutation(pluginId, async () => {
            owner.throwIfAborted()
            if (!(await this.isRuntimeStopped(manager, pluginId))) {
              requiresRestart = true
              throw new Error(
                `Pending restore from backup ${backupId} for ${pluginId}; a restart is required, then retry rollback or cleanup`
              )
            }
            owner.throwIfAborted()
            return getPluginBackupManager().restore(backupId!, manager, undefined, {
              keepPending: true,
            })
          })
          if (!restored.success) {
            failures.push(restored.error || "host backup restore failed")
          } else {
            packageRestored = true
            await this.refreshRuntimePlugins(owner)
            try {
              // The update may have migrated the data before it failed; its
              // snapshot puts it back where the restored package can read it.
              await restoreDataTakenSince(
                () => {
                  owner.throwIfAborted()
                  return getDb()
                },
                pluginId,
                currentVersion,
                startTime
              )
              owner.throwIfAborted()
              const meta = await getPluginDexieMeta(pluginId)
              owner.throwIfAborted()
              assertPluginDataVersion(
                pluginId,
                Number.parseInt(currentVersion.split(".")[0], 10),
                meta?.appliedMigrationVersion
              )
            } catch (versionError) {
              owner.throwIfAborted()
              if (versionError instanceof PluginDataVersionError) {
                getPluginBackupManager().completeUpdateRecovery(backupId)
              }
              const message =
                versionError instanceof Error ? versionError.message : String(versionError)
              usePluginStore.setState((state) => ({
                plugins: {
                  ...state.plugins,
                  [pluginId]: { ...state.plugins[pluginId], status: "error", error: message },
                },
              }))
              throw versionError
            }
            getPluginBackupManager().completeUpdateRecovery(backupId)
            // Once teardown began, never resurrect the old runtime object
            // graph. The package is restored, while desired intent remains in
            // the lifecycle record for an explicit retry/restart.
            requiresRestart = resumeState !== "stopped"
          }
        } catch (rollbackError) {
          if (
            rollbackError instanceof Error &&
            rollbackError.name === "PluginActivationConflictError"
          ) {
            requiresRestart = true
            failures.push(
              `Pending restore from backup ${backupId} for ${pluginId}; a restart is required: ${rollbackError.message}`
            )
          } else {
            failures.push(String(rollbackError))
          }
        }
        if (!owner.aborted && priorWasmPreopens !== undefined) {
          try {
            await replaceApprovedWasmPreopens(pluginId, priorWasmPreopens, "user")
            priorWasmPreopens = undefined
          } catch (preopenRestoreError) {
            failures.push(`restore WASM preopens: ${String(preopenRestoreError)}`)
          }
        }
        rollback = {
          attempted: true,
          succeeded: packageRestored && failures.length === 0,
          ...(failures.length > 0 ? { error: failures.join("; ") } : {}),
        }
        if (failures.length > 0) {
          errorMessage = `${originalError}; rollback: ${failures.join("; ")}`
        }
      }
      // Also restore newly persisted preopens if activation failed without a
      // package backup (e.g. `backup: false`).
      if (!owner.aborted && priorWasmPreopens !== undefined) {
        try {
          await replaceApprovedWasmPreopens(pluginId, priorWasmPreopens, "user")
        } catch (preopenRestoreError) {
          errorMessage = `${errorMessage}; restore WASM preopens: ${String(preopenRestoreError)}`
        }
      }

      const result: UpdateResult = {
        success: false,
        pluginId,
        previousVersion: currentVersion,
        newVersion: targetVersion,
        duration: Date.now() - startTime,
        error: errorMessage,
        requiresRestart: requiresRestart || owner.aborted,
        ...(signal.aborted && error === signal.reason ? { cancelled: true as const } : {}),
        ...(error instanceof PluginUpdateScopeReviewError ? { reviewRequired: error.review } : {}),
        ...(rollback ? { rollback } : {}),
      }

      if (!owner.aborted) {
        this.updateHistory.push(result)
        this.emitProgress({
          pluginId,
          stage: "error",
          progress: 0,
          message: "Update failed",
          error: errorMessage,
        })
      }
      return result
    } finally {
      if (backupId) {
        const backups = getPluginBackupManager()
        backups.endUpdateRecoveryAttempt(backupId)
        if (!owner.aborted && lifecycleManager && backups.getPendingUpdateRestore(pluginId)) {
          await lifecycleManager.getPluginLifecycleState(pluginId).catch((recoveryError) => {
            loggers.manager.error("[Updater] Failed to publish pending restore", recoveryError)
          })
        }
      }
      if (graphReservation && lifecycleManager) {
        lifecycleManager.releasePluginRuntimeGraph(graphReservation)
      }
    }
  }

  private async stageFromRegistry(
    pluginId: string,
    registryUrl: string,
    targetVersion: string,
    signal: AbortSignal
  ): Promise<StagedRelease> {
    const marketplace = getPluginMarketplace()
    const versions = await marketplace.getVersions(pluginId)
    signal.throwIfAborted()
    const matched = versions.find((version) => version.version === targetVersion)
    if (!matched) throw new Error(`Version ${targetVersion} is not available in marketplace`)
    return {
      staged: await marketplace.stagePluginUpdate(pluginId, matched),
      origin: {
        kind: "registry",
        registryUrl,
        version: targetVersion,
        ...(matched.checksum ? { checksum: matched.checksum } : {}),
      },
    }
  }

  private async stageFromGithub(
    pluginId: string,
    origin: GithubInstallOrigin,
    targetVersion: string,
    signal: AbortSignal
  ): Promise<StagedRelease> {
    const answer = (await lookupGithubReleases([{ id: pluginId, origin }])).get(pluginId)!
    signal.throwIfAborted()
    const release = answer.releases.find((candidate) => candidate.version === targetVersion)
    if (!release) {
      const reason = answer.failures.length
        ? answer.failures.join("; ")
        : `no saved marketplace of ${origin.owner}/${origin.repo} lists it`
      throw new Error(`Version ${targetVersion} of ${pluginId} is not available: ${reason}`)
    }
    return stageGithubUpdate(pluginId, release)
  }

  /**
   * Install a specific version of a plugin. Thin, explicitly-versioned wrapper
   * over {@link update} — this is the method the update dialog and the batch
   * actions bar call. `force` lets it install the requested version even when
   * no pending-update record was seeded first (e.g. a direct batch install).
   */
  async installUpdate(
    pluginId: string,
    version: string,
    options?: { approvedScopeReview?: ApprovedUpdateScopeReview }
  ): Promise<UpdateResult> {
    return this.update(pluginId, {
      version,
      force: true,
      ...(options?.approvedScopeReview ? { approvedScopeReview: options.approvedScopeReview } : {}),
    })
  }

  /**
   * Cancel before commit at the next transaction boundary. In-flight host
   * operations finish so staged artifacts and the previous runtime can be restored.
   */
  cancelUpdate(pluginId: string): void {
    this.activeUpdates.get(pluginId)?.abort(new Error(`Update cancelled for ${pluginId}`))
    this.clearPendingUpdate(pluginId)
  }

  async updateAll(options: { skipBreaking?: boolean } = {}): Promise<UpdateResult[]> {
    const owner = this.currentOwner()
    const results: UpdateResult[] = []
    const pending = Array.from(this.pendingUpdates.values())

    for (const update of pending) {
      if (owner.aborted) break
      if (options.skipBreaking && update.breaking) {
        loggers.manager.info(`[Updater] Skipping breaking update for ${update.pluginId}`)
        continue
      }

      const result = await this.update(update.pluginId)
      results.push(result)
    }

    return results
  }

  private async verifyInstallation(pluginId: string, expectedVersion: string): Promise<boolean> {
    return this.getPluginVersion(pluginId) === expectedVersion
  }

  private async isRuntimeStopped(
    manager: ReturnType<typeof getPluginManager>,
    pluginId: string
  ): Promise<boolean> {
    return isPluginRuntimeStopped(
      {
        statusOf: (id) => usePluginStore.getState().plugins[id]?.status,
        getPluginLifecycleState: (id) => manager.getPluginLifecycleState(id),
        hasUnresolvedActivationResources: (id) => manager.hasUnresolvedActivationResources(id),
        hasActiveActivationLease: (id) => manager.hasActiveActivationLease?.(id) ?? false,
      },
      pluginId
    )
  }

  private async requiresRestart(): Promise<boolean> {
    return false
  }

  // ===========================================================================
  // Auto Update
  // ===========================================================================

  configureAutoUpdate(config: AutoUpdateConfig): void {
    this.autoUpdateConfig = config

    // Clear existing interval
    if (this.checkInterval) {
      clearInterval(this.checkInterval)
      this.checkInterval = null
    }

    // Set up new interval if enabled
    if (config.enabled) {
      this.checkInterval = setInterval(() => {
        this.runAutoUpdate()
      }, config.checkInterval)
    }
  }

  private async runAutoUpdate(): Promise<void> {
    await this.runAutoUpdateOnce()
  }

  /** One auto-update pass: what the interval runs. Public for tests. */
  async runAutoUpdateOnce(): Promise<void> {
    const config = this.autoUpdateConfig
    if (!config) return
    const owner = this.currentOwner()
    const current = () => !owner.aborted && this.autoUpdateConfig === config

    let updates: UpdateInfo[]
    try {
      updates = await this.checkForUpdates()
    } catch (error) {
      if (error instanceof PluginInstallCancelledError) return
      throw error
    }
    if (!current()) return
    let pins: Map<string, CogsetPin>
    try {
      pins = await this.resolveCogsetPins()
    } catch {
      // Without knowing the pins, installing could break one; hold everything
      // for the user rather than guess.
      pins = new Map(updates.map((u) => [u.pluginId, UNKNOWN_PIN]))
    }
    if (!current()) return
    const filteredUpdates = updates
      .filter((u) => !config.excludePlugins.includes(u.pluginId))
      .map((u) => {
        const pin = pins.get(u.pluginId)
        return pin && pin.pinnedVersion !== u.latestVersion ? { ...u, pinnedByCogset: pin } : u
      })

    if (filteredUpdates.length === 0) return

    if (config.notifyOnly) {
      // "Notify only" is the cadence the Policy tab presents as the default,
      // and for a long time it notified nobody: this event had no listener
      // anywhere in the repo. `components/plugins/plugin-update-toaster.tsx`
      // is that listener now.
      window.dispatchEvent(
        new CustomEvent<PluginUpdatesAvailableDetail>(PLUGIN_UPDATES_AVAILABLE_EVENT, {
          detail: { updates: filteredUpdates },
        })
      )
      return
    }

    if (config.autoInstall) {
      // A cogset pin is a request not to move this plugin (ADR-0209), and an
      // unsigned package needs the user's say. Both are offered instead.
      const isHeld = (u: UpdateInfo) => Boolean(u.pinnedByCogset || u.unsigned)
      const held = filteredUpdates.filter(isHeld)
      for (const update of filteredUpdates) {
        if (!update.breaking && !isHeld(update)) {
          await this.update(update.pluginId)
          if (!current()) return
        }
      }
      if (held.length > 0) {
        window.dispatchEvent(
          new CustomEvent<PluginUpdatesAvailableDetail>(PLUGIN_UPDATES_AVAILABLE_EVENT, {
            detail: { updates: held },
          })
        )
      }
    }
  }

  stopAutoUpdate(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval)
      this.checkInterval = null
    }
    this.autoUpdateConfig = null
  }

  // ===========================================================================
  // Progress Handling
  // ===========================================================================

  onProgress(handler: ProgressHandler): () => void {
    this.progressHandlers.add(handler)
    return () => this.progressHandlers.delete(handler)
  }

  private emitProgress(progress: UpdateProgress): void {
    for (const handler of this.progressHandlers) {
      try {
        handler(progress)
      } catch (error) {
        loggers.manager.error("[Updater] Progress handler error:", error)
      }
    }
  }

  // ===========================================================================
  // Version Utilities
  // ===========================================================================

  private isNewerVersion(current: string, latest: string): boolean {
    return compareVersions(latest, current) > 0
  }

  private isMajorUpdate(current: string, latest: string): boolean {
    const currentMajor = parseInt(current.split(".")[0]) || 0
    const latestMajor = parseInt(latest.split(".")[0]) || 0
    return latestMajor > currentMajor
  }

  private async getPluginVersions(pluginIds: string[]): Promise<InstalledPluginRef[]> {
    const result: InstalledPluginRef[] = []
    const plugins = usePluginStore.getState().plugins
    const missingIds: string[] = []

    for (const id of pluginIds) {
      const plugin = plugins[id]
      if (plugin?.manifest.version) {
        result.push(toInstalledRef(id, plugin.manifest, plugin))
      } else {
        missingIds.push(id)
      }
    }

    // Fall back to Dexie rows for any installed plugin not yet hydrated into
    // `usePluginStore` so registry sync checks every installed row consistently (M03).
    if (missingIds.length > 0) {
      try {
        for (const id of missingIds) {
          const row = await getPlugin(id)
          if (row?.version) {
            result.push(
              toInstalledRef(
                id,
                {
                  ...(row.manifest as unknown as PluginManifest),
                  id: row.id,
                  version: row.version,
                  type: row.type as PluginManifest["type"],
                },
                row
              )
            )
          }
        }
      } catch {
        // Store-only test environments without Dexie fall back silently.
      }
    }

    return result
  }

  private async getAllInstalledPlugins(): Promise<InstalledPluginRef[]> {
    const installedStatuses = new Set([
      "installed",
      "loading",
      "loaded",
      "enabling",
      "enabled",
      "suspended",
      "disabling",
      "disabled",
      "unloading",
      "updating",
      "error",
    ])

    return Object.values(usePluginStore.getState().plugins)
      .filter((plugin) => installedStatuses.has(plugin.status))
      .map((plugin) => toInstalledRef(plugin.manifest.id, plugin.manifest, plugin))
  }

  private getPluginVersion(pluginId: string): string | null {
    const plugin = usePluginStore.getState().plugins[pluginId]
    return plugin?.manifest.version || null
  }

  /** Whether the installed plugin is a VS Code extension (Open VSX-sourced). */
  private isVscodeExtension(pluginId: string): boolean {
    return usePluginStore.getState().plugins[pluginId]?.manifest.type === "vscode-extension"
  }

  private async refreshRuntimePlugins(owner: AbortSignal): Promise<void> {
    owner.throwIfAborted()
    const manager = getPluginManager()
    await manager.scanPlugins()
    owner.throwIfAborted()
    await manager.syncRuntimeState()
    owner.throwIfAborted()
  }

  // ===========================================================================
  // History
  // ===========================================================================

  getUpdateHistory(pluginId?: string): UpdateResult[] {
    if (pluginId) {
      return this.updateHistory.filter((r) => r.pluginId === pluginId)
    }
    return [...this.updateHistory]
  }

  clearHistory(): void {
    this.updateHistory = []
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  dispose(): void {
    this.activation?.dispose()
    this.activation = undefined
    this.stopAutoUpdate()
    for (const id of this.activeUpdates.keys()) this.cancelUpdate(id)
    this.progressHandlers.clear()
    this.pendingUpdates.clear()
  }
}

// =============================================================================
// Singleton Instance
// =============================================================================

let updaterInstance: PluginUpdater | null = null

export function getPluginUpdater(config?: Partial<UpdaterConfig>): PluginUpdater {
  if (!updaterInstance) {
    updaterInstance = new PluginUpdater(config)
  }
  return updaterInstance
}

export function resetPluginUpdater(): void {
  if (updaterInstance) {
    updaterInstance.dispose()
    updaterInstance = null
  }
}
