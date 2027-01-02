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

import { getDb } from "@/lib/db/schema"
import { assertPackageReadsPluginData } from "@/lib/plugin/dexie/data-rollback"
import { dispatchPluginError } from "@/lib/plugin/error-bus"
import { isTauri } from "@/lib/tauri"
import { loggers } from "@cognia/logging"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import {
  packageOwnerOf,
  replacePluginPackages,
  type PackageReplacementOutcome,
} from "@/lib/plugin/lifecycle/replace-package"
import { runtimeResumeStateOf } from "@/lib/plugin/lifecycle/runtime-state"
import {
  installCancellation,
  PluginInstallCancelledError,
  throwIfInstallCancelled,
} from "@/lib/plugin/lifecycle/install-cancellation"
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
  /**
   * Stops the install until the host is asked to write the files; the installed
   * package and its runtime are then as before, and the call throws
   * `PluginInstallCancelledError` without raising an error toast.
   */
  signal?: AbortSignal
}

export interface ReplaceLocalPluginPackageInput<T> {
  pluginId: string
  version: string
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

/** What became of one package: the host's receipt, or why it did not install. */
export type LocalPackageOutcome<T> =
  { pluginId: string; result: T } | { pluginId: string; error: unknown }

/**
 * Replace plugins' packages with files the host writes from this machine, the
 * way ADR-0258 says: stop what runs, commit, register the manifests now on
 * disk, and bring each plugin back to the state it was in. Shared by "Load
 * unpacked" and a cogpack's embedded members.
 *
 * Several packages are one replacement: discovery reads the plugin directory
 * once, after the last package is written and before anything starts, however
 * many there are. Each still has its own outcome. A package the host refuses
 * leaves that plugin's old one running and the others go on.
 *
 * A receipt means discovery registered `pluginId@version` and the runtime came
 * back in its earlier state. A failure after the files are on disk is
 * `plugin_restart_required`, never a receipt over an old runtime.
 *
 * `signal` is checked before each package is written. Packages written by then
 * stay and are finished like any other; every other plugin keeps its old
 * package and runtime, with a `PluginInstallCancelledError` as its outcome.
 */
export async function replaceLocalPluginPackages<T>(
  inputs: readonly ReplaceLocalPluginPackageInput<T>[],
  /** Names the replacement in lifecycle reasons. */
  reason: string,
  signal?: AbortSignal
): Promise<LocalPackageOutcome<T>[]> {
  if (inputs.length === 0) return []
  const cancelled = installCancellation(signal)
  if (cancelled) return inputs.map(({ pluginId }) => ({ pluginId, error: cancelled }))
  const { getPluginManager } = await import("@/lib/plugin/core/manager")
  const manager = getPluginManager()
  const byId = new Map(inputs.map((input) => [input.pluginId, input]))
  const refused = new Map<string, unknown>()
  let committing = false
  let discovery: ReturnType<typeof manager.scanPlugins> | undefined

  const discover = async (written: ReadonlyMap<string, T>) => {
    // Discovery reads the origins, so every one is recorded before it.
    for (const pluginId of written.keys()) {
      const { version, origin, viaCogpack, sourceDir } = byId.get(pluginId)!
      await recordInstallOrigin({ pluginId, version, origin, viaCogpack })
      if (sourceDir && origin.kind === "local" && origin.via === "directory")
        recordUnpackedSource(pluginId, sourceDir)
      else forgetUnpackedSource(pluginId)
    }
    return manager.scanPlugins()
  }

  let replacement: PackageReplacementOutcome<Map<string, T>>
  try {
    replacement = await replacePluginPackages(packageOwnerOf(manager), {
      pluginIds: [...byId.keys()],
      reason,
      commit: async () => {
        committing = true
        const written = new Map<string, T>()
        for (const input of inputs) {
          try {
            throwIfInstallCancelled(signal)
            await assertPackageReadsPluginData(() => getDb(), input.pluginId, input.version)
            written.set(input.pluginId, await input.commit())
          } catch (error) {
            refused.set(input.pluginId, error)
          }
        }
        return written
      },
      replaced: (written) => [...written.keys()],
      register: async (pluginId, written) => {
        const { version } = byId.get(pluginId)!
        const discovered = await (discovery ??= discover(written))
        if (
          !discovered.some(
            (row) => row.manifest.id === pluginId && row.manifest.version === version
          )
        ) {
          throw new Error(`Discovery did not register ${pluginId}@${version}`)
        }
        await manager.assertPluginRecorded(pluginId, version)
      },
    })
  } catch (error) {
    // One plugin that would not stop holds the whole replacement back before
    // anything is written. Alone, it fails alone. An AggregateError says the
    // old runtimes did not all come back, so there is no state to start from.
    if (inputs.length === 1 || committing || error instanceof AggregateError)
      return inputs.map(({ pluginId }) => ({ pluginId, error }))
    const outcomes: LocalPackageOutcome<T>[] = []
    for (const input of inputs)
      outcomes.push(...(await replaceLocalPluginPackages([input], reason, signal)))
    return outcomes
  }

  const failures = new Map(replacement.failures.map((entry) => [entry.pluginId, entry.error]))
  return inputs.map(({ pluginId, version }) => {
    const failure = failures.get(pluginId)
    if (refused.has(pluginId)) {
      const error = refused.get(pluginId)
      if (!failure) return { pluginId, error }
      return {
        pluginId,
        error: new AggregateError(
          [error, failure],
          `${messageOf(error)}; restoring the previous runtime also failed: ${messageOf(failure)}`
        ),
      }
    }
    const installed = manager.getPlugin(pluginId)
    const runtime = replacement.runtime[pluginId]
    const problem =
      failure ??
      (installed?.manifest.version !== version || runtimeResumeStateOf(installed.status) !== runtime
        ? new Error(`The runtime did not resume ${pluginId}@${version} in state ${runtime}`)
        : undefined)
    if (!problem) return { pluginId, result: replacement.result.get(pluginId)! }
    return {
      pluginId,
      error: new Error(
        `plugin_restart_required: installed ${pluginId}@${version}, but runtime verification failed: ${messageOf(problem)}`,
        { cause: problem }
      ),
    }
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Install the plugin whose `plugin.json` lives at `<sourceDir>/plugin.json`.
 * Returns the receipt on success; on failure, throws *and* dispatches a
 * `plugin:error` event so the central toaster surfaces the failure. A cancel
 * (`options.signal`) only throws.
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
    throwIfInstallCancelled(options.signal)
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
    const input: ReplaceLocalPluginPackageInput<InstallFromDirectoryReceipt> = {
      pluginId,
      version,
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
    }
    const [outcome] = await replaceLocalPluginPackages([input], "load-unpacked", options.signal)
    if ("error" in outcome) throw outcome.error
    loggers.plugin.info(`[local-install] installed ${pluginId} from ${sourceDir}`)
    return { pluginId, warnings: outcome.result.warnings ?? [] }
  } catch (err) {
    if (err instanceof PluginInstallCancelledError) throw err
    const message = messageOf(err)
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
