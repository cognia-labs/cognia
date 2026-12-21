/**
 * Renderer-side wrapper around the `plugin_install_from_directory` Tauri
 * command (declared in `src-tauri/src/cli_bridge/mod.rs`). Used by the
 * "Load unpacked" UI in the plugin DevTools — the user picks a directory
 * containing `plugin.json` and we hand the absolute path over to the
 * native side, which copies it under the plugin runtime root and
 * registers a snapshot.
 *
 * The native command emits the same `cli-bridge:plugin-installed` event
 * the loopback HTTP bridge emits when a `cognia plugin install` lands,
 * so DevTools can record the install. This owner refreshes discovery and
 * verifies the installed version before resuming any previous runtime.
 *
 * Failures are surfaced via the central error bus so the user sees a
 * toast even when the caller is fire-and-forget (e.g. DnD drop).
 */

import { invoke } from "@tauri-apps/api/core"

import { dispatchPluginError } from "@/lib/plugin/error-bus"
import { isTauri } from "@/lib/tauri"
import { loggers } from "@cognia/logging"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { packageOwnerOf, replacePluginPackage } from "@/lib/plugin/lifecycle/replace-package"
import { runtimeResumeStateOf } from "@/lib/plugin/lifecycle/runtime-state"
import { recordInstallOrigin } from "@/lib/plugin/origin/install-origin"
import { forgetUnpackedSource, recordUnpackedSource } from "./unpacked-sources"
import type {
  CogpackProvenance,
  PluginInstallOrigin,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

export interface InstallFromDirectoryReceipt {
  pluginId: string
  warnings: string[]
}

export interface InstallFromDirectoryOptions {
  /** Override the plugin display name fed to the error-bus dispatch on
   *  failure — useful when the caller already resolved the manifest. */
  pluginName?: string
  /**
   * Conversion overlay for a foreign bundle, from `inspectLocalPluginSource`.
   *
   * The native side copies the source tree into staging, applies these on top,
   * and only then reads the manifest, so a Claude Code bundle whose manifest
   * lives at `.claude-plugin/plugin.json` installs as a Cognia plugin. Omitted
   * for a native directory, which takes the original path unchanged. The
   * overlay is allowlisted to `plugin.json` and `dist/index.js` in Rust; the
   * renderer cannot widen it.
   */
  generatedFiles?: Record<string, string>
  /**
   * Where this directory came from (ADR-0209). Defaults to a local directory,
   * which exports embedded; a cogpack passes `cogpack-embedded` and its
   * provenance.
   */
  origin?: PluginInstallOrigin
  viaCogpack?: CogpackProvenance
  /** The manifest version, when the caller already knows it. */
  version?: string
  /**
   * The plugin id the user reviewed. The host refuses a directory whose
   * manifest names another plugin before it touches anything installed.
   */
  expectedPluginId?: string
  /**
   * The `plugin.json` the user reviewed, for a native directory. The host
   * refuses one that changed since (a widened permission list, another
   * version). A converted bundle's manifest is the overlay this call passes
   * itself, so it needs none.
   */
  expectedManifest?: PluginManifest
}

export interface ReplaceLocalPluginPackageInput<T> {
  pluginId: string
  version: string
  /** Names the replacement in lifecycle reasons. */
  reason: string
  /** Recorded once the files are on disk, before discovery reads them. */
  origin: PluginInstallOrigin
  viaCogpack?: CogpackProvenance
  /** A folder install's source, remembered for the watcher; any other origin forgets it. */
  sourceDir?: string
  /**
   * Put the files on disk through the host. Resolves only for the reviewed
   * plugin id; throws (leaving the old package in place) otherwise.
   */
  commit: () => Promise<T>
}

/**
 * Replace a plugin's package with files the host writes from this machine,
 * the way ADR-0258 says: stop what runs, commit, register the manifest now on
 * disk, and bring the plugin back to the state it was in. Shared by "Load
 * unpacked" and a cogpack's embedded members.
 *
 * Success means discovery registered `pluginId@version` and the runtime came
 * back in its earlier state. A failure after the files are on disk throws
 * `plugin_restart_required`, never a success over an old runtime.
 */
export async function replaceLocalPluginPackage<T>(
  input: ReplaceLocalPluginPackageInput<T>
): Promise<T> {
  const { pluginId, version } = input
  const { getPluginManager } = await import("@/lib/plugin/core/manager")
  const manager = getPluginManager()
  let committed = false
  try {
    const { result, runtime } = await replacePluginPackage(packageOwnerOf(manager), {
      pluginId,
      reason: input.reason,
      commit: async () => {
        const result = await input.commit()
        committed = true
        return result
      },
      register: async () => {
        await recordInstallOrigin({
          pluginId,
          version,
          origin: input.origin,
          viaCogpack: input.viaCogpack,
        })
        if (input.sourceDir && input.origin.kind === "local" && input.origin.via === "directory")
          recordUnpackedSource(pluginId, input.sourceDir)
        else forgetUnpackedSource(pluginId)
        const discovered = await manager.scanPlugins()
        if (
          !discovered.some(
            (row) => row.manifest.id === pluginId && row.manifest.version === version
          ) ||
          manager.getPlugin(pluginId)?.manifest.version !== version
        ) {
          throw new Error(`Discovery did not register ${pluginId}@${version}`)
        }
      },
    })
    const installed = manager.getPlugin(pluginId)
    if (
      installed?.manifest.version !== version ||
      runtimeResumeStateOf(installed.status) !== runtime
    ) {
      throw new Error(`The runtime did not resume ${pluginId}@${version} in state ${runtime}`)
    }
    return result
  } catch (error) {
    if (!committed) throw error
    throw new Error(
      `plugin_restart_required: installed ${pluginId}@${version}, but runtime verification failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
}

/**
 * Install the plugin whose `plugin.json` lives at `<sourceDir>/plugin.json`.
 * Returns the receipt on success; on failure, throws *and* dispatches a
 * `plugin:error` event so the central toaster surfaces the failure.
 *
 * On web (and Capacitor mobile) this is a no-op — the bridge doesn't
 * exist there, and shelling out to a file picker isn't meaningful in a
 * static-export bundle. The caller should gate the UI with `isTauri()`.
 */
export async function installPluginFromDirectory(
  sourceDir: string,
  options: InstallFromDirectoryOptions = {}
): Promise<InstallFromDirectoryReceipt> {
  if (!isTauri()) {
    const message = "Local plugin install is only available in the desktop app."
    dispatchPluginError({
      pluginId: sourceDir,
      pluginName: options.pluginName,
      stage: "local-install",
      message,
      severity: "error",
      recoverable: false,
    })
    throw new Error(message)
  }
  try {
    // Resolve the identity before teardown. The native installer checks the
    // same id and manifest again after staging, including watcher refreshes.
    const overlay = options.generatedFiles?.["plugin.json"]
    const manifest =
      options.expectedManifest ??
      (overlay ? (JSON.parse(overlay) as PluginManifest) : await previewLocalManifest(sourceDir))
    const { id: pluginId, version } = manifest
    if (
      !pluginId ||
      !version ||
      (options.expectedPluginId && options.expectedPluginId !== pluginId) ||
      (options.version && options.version !== version)
    ) {
      throw new Error("The directory no longer matches the reviewed plugin")
    }
    const receipt = await replaceLocalPluginPackage({
      pluginId,
      version,
      reason: "load-unpacked",
      origin: options.origin ?? { kind: "local", via: "directory" },
      viaCogpack: options.viaCogpack,
      sourceDir,
      commit: async () => {
        const installed = await invoke<InstallFromDirectoryReceipt>(
          "plugin_install_from_directory",
          {
            sourceDir,
            generatedFiles: options.generatedFiles,
            expectedPluginId: pluginId,
            expectedManifest: overlay ? undefined : manifest,
          }
        )
        if (installed.pluginId !== pluginId)
          throw new Error(
            `The host installed "${installed.pluginId}" from ${sourceDir}, not the reviewed "${pluginId}"`
          )
        return installed
      },
    })
    loggers.plugin.info(`[local-install] installed ${pluginId} from ${sourceDir}`)
    return { pluginId, warnings: receipt.warnings ?? [] }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    dispatchPluginError({
      pluginId: sourceDir,
      pluginName: options.pluginName,
      stage: "local-install",
      message,
      severity: "error",
      recoverable: true,
    })
    throw err instanceof Error ? err : new Error(message)
  }
}

/**
 * Read and parse `plugin.json` at `<source>/plugin.json` (or directly
 * from a `plugin.json` file path) without installing it. Backs the
 * "preview the manifest before approving install" step in the Load
 * unpacked dialog and the standalone manifest validator panel.
 *
 * Does NOT dispatch to the error bus — failures are part of the normal
 * validator flow and the caller renders them inline.
 */
export async function previewLocalManifest(sourcePath: string): Promise<PluginManifest> {
  if (!isTauri()) {
    throw new Error("Local manifest preview is only available in the desktop app.")
  }
  const parsed = await invoke<unknown>("preview_local_manifest", {
    sourceDir: sourcePath,
  })
  return parsed as PluginManifest
}
