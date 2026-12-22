/**
 * `MarketplaceClient`-shaped adapter for on-disk plugin folders. The
 * pre-install chain in `lib/plugin/marketplace/install-flow.ts` was
 * written against a marketplace-fetch + Tauri-install pipeline; this
 * adapter lets the same chain run against a directory the user picked
 * locally so the conflict / permission / config dialogs and the
 * transactional rollback all stay shared with the marketplace path.
 *
 * The "plugin id" surfaced to the chain is the directory path itself —
 * the chain never needs the real manifest id until step 1 (`getPlugin`),
 * which we resolve by reading `plugin.json` from disk.
 *
 * The manifest read for review is the one installed: the first read is kept,
 * and the install hands its id (and, for a native directory, the manifest
 * itself) to the host, which refuses a directory that changed in between.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import {
  installPluginFromDirectory,
  previewLocalManifest,
} from "@/lib/plugin/local/install-from-directory"

/**
 * A conversion result to install instead of reading `plugin.json` from disk.
 *
 * Present when the picked directory holds a foreign bundle. The manifest is
 * the converted one, so the pre-install chain shows the permissions and
 * config of the plugin that will actually be installed rather than of a
 * `plugin.json` the source does not have.
 */
export interface LocalDirectoryConversion {
  manifest: PluginManifest
  generatedFiles: Record<string, string>
}

/**
 * Build a one-shot client bound to `sourceDir`. Each call returns a
 * fresh client because the chain caches nothing across runs and the
 * user can re-pick a different directory between attempts.
 */
export function createLocalDirectoryClient(
  sourceDir: string,
  conversion?: LocalDirectoryConversion
): {
  getPlugin: (id: string) => Promise<{ manifest: PluginManifest; name?: string } | null>
  installPlugin: (
    id: string,
    version?: string,
    options?: { signal?: AbortSignal }
  ) => Promise<unknown>
} {
  let reviewed: PluginManifest | null = conversion?.manifest ?? null
  return {
    async getPlugin(_id: string) {
      // A converted bundle has no `plugin.json` on disk to read, and its
      // converted manifest is what the chain must gate on.
      if (conversion) return { manifest: conversion.manifest, name: conversion.manifest.name }
      if (reviewed) return { manifest: reviewed, name: reviewed.name }
      try {
        const manifest = await previewLocalManifest(sourceDir)
        reviewed = manifest
        return { manifest, name: manifest.name }
      } catch {
        // Caller treats a null return as "plugin_not_found".
        return null
      }
    },
    async installPlugin(id: string, version?: string, options?: { signal?: AbortSignal }) {
      if (!reviewed) throw new Error(`${sourceDir} was not reviewed before installing`)
      if (id !== reviewed.id || (version && version !== reviewed.version)) {
        throw new Error(
          `Refusing to install ${id}@${version ?? "?"}: the review was of ${reviewed.id}@${reviewed.version}`
        )
      }
      return installPluginFromDirectory(sourceDir, {
        pluginName: reviewed.name,
        generatedFiles: conversion?.generatedFiles,
        version: reviewed.version,
        expectedPluginId: reviewed.id,
        ...(conversion ? {} : { expectedManifest: reviewed }),
        ...(options?.signal ? { signal: options.signal } : {}),
      })
    },
  }
}
