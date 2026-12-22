/**
 * An installed plugin's files as data (ADR-0209): read for an embedded cogpack
 * member, written back when a cogpack is imported.
 *
 * Both directions run in the Rust host (`plugin_export_tree`,
 * `plugin_install_from_files`). Reading there applies the same rules the
 * directory installer does; writing there is the only option, because the
 * webview's file-system scope cannot reach a staging directory.
 */

import { localTransport } from "@/lib/tauri/transport-instance"

import { decodeBase64, encodeBase64 } from "@/lib/share/encoding"
import { dispatchPluginError } from "@/lib/plugin/error-bus"
import { isTauri } from "@/lib/tauri"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import type { WasmCapabilityGrantDecision } from "@/lib/plugin/security/wasm-grant"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import type { CogpackProvenance } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import type { EmbeddedPluginFile } from "./package"

interface ExportedTreeResponse {
  pluginId: string
  files: Array<{ path: string; base64: string; size: number }>
  totalBytes: number
}

/** The files of an installed plugin, relative to its root. Desktop only. */
export async function readInstalledPluginTree(pluginId: string): Promise<EmbeddedPluginFile[]> {
  if (!isTauri()) throw new Error("Reading a plugin's files needs the desktop app")
  const tree = await localTransport.call<ExportedTreeResponse>("plugin_export_tree", { pluginId })
  return tree.files.map((file) => ({ path: file.path, bytes: decodeBase64(file.base64) }))
}

/** A plugin a cogpack embeds, as the review resolved it. */
export interface EmbeddedPluginInstall {
  /** The member id the review showed; the host refuses a tree that is another plugin. */
  pluginId: string
  pluginName: string
  version: string
  files: ReadonlyMap<string, Uint8Array>
  /** What the review granted a WASM plugin, saved before anything loads it. */
  wasmGrant?: { decision: WasmCapabilityGrantDecision; offered: PluginPermission[] }
}

export type EmbeddedPluginOutcome =
  { pluginId: string; warnings: string[] } | { pluginId: string; error: Error }

/**
 * Install the plugins a cogpack embeds, replacing installed copies the way
 * "Load unpacked" does (`replaceLocalPluginPackages`): running and suspended
 * copies are stopped before the host writes the files, the manifests now on
 * disk are registered by one discovery pass, and each plugin comes back in the
 * state it was in. Never reports success while discovery still holds the old
 * package. Every plugin has its own outcome, in the order given. Aborting
 * `signal` leaves the ones not written yet as they were, each with a
 * `PluginInstallCancelledError`.
 */
export async function installEmbeddedPlugins(
  plugins: readonly EmbeddedPluginInstall[],
  viaCogpack: CogpackProvenance,
  onSettled?: (pluginId: string) => void,
  signal?: AbortSignal
): Promise<EmbeddedPluginOutcome[]> {
  if (!isTauri()) throw new Error("Installing an embedded plugin needs the desktop app")
  const { replaceLocalPluginPackages } = await import("@/lib/plugin/local/install-from-directory")
  const outcomes = await replaceLocalPluginPackages(
    plugins.map(({ pluginId, version, files, wasmGrant }) => ({
      pluginId,
      version,
      origin: { kind: "local" as const, via: "cogpack-embedded" as const },
      viaCogpack,
      commit: async () => {
        try {
          const installed = await localTransport.call<{ pluginId: string; warnings?: string[] }>(
            "plugin_install_from_files",
            {
              pluginId,
              // Encoded one plugin at a time: a tree can be large.
              files: [...files.entries()].map(([path, bytes]) => ({
                path,
                base64: encodeBase64(bytes),
              })),
            }
          )
          if (installed.pluginId !== pluginId)
            throw new Error(
              `The host installed "${installed.pluginId}", not the reviewed "${pluginId}"`
            )
          if (wasmGrant) {
            const { applyWasmCapabilityGrant } = await import("@/lib/plugin/security/wasm-grant")
            await applyWasmCapabilityGrant(wasmGrant.decision, {
              offeredPermissions: wasmGrant.offered,
            })
          }
          return installed
        } finally {
          onSettled?.(pluginId)
        }
      },
    })),
    "cogpack-embedded",
    signal
  )
  return outcomes.map((outcome, index) => {
    const { pluginId } = outcome
    if (!("error" in outcome)) return { pluginId, warnings: outcome.result.warnings ?? [] }
    const error = outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error))
    if (!(error instanceof PluginInstallCancelledError))
      dispatchPluginError({
        pluginId,
        pluginName: plugins[index].pluginName,
        stage: "local-install",
        message: error.message,
        severity: "error",
        recoverable: true,
      })
    return { pluginId, error }
  })
}
