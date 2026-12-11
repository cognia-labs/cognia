"use client"

/**
 * "Refresh the catalog and tell me which installed plugins have a newer
 * version", as one hook.
 *
 * This lived inline in `components/plugins/plugin-panel.tsx` and was reachable
 * only from that panel's toolbar, so the phone surface had no way to ask the
 * same question. Extracting it keeps ONE implementation of the two rules that
 * make the answer correct:
 *
 *   - VS Code extensions are excluded from the cognia registry check. Their ids
 *     (`esbenp.prettier-vscode`) can never resolve there, and asking would tell
 *     cognia's registry which extensions this user has. `PluginUpdater` checks
 *     them against Open VSX instead, routed by the same field.
 *   - `manifest.updateAvailable` is written only when it actually changes, so a
 *     sync over a large library is not a full table rewrite.
 *
 * It is also the only moment `manifest.rating` and `manifest.downloads` can be
 * refreshed. The library offered a "rating" sort that read `manifest.rating`,
 * and no install path ever wrote that field, so the option was permanently
 * equivalent to no sort at all. The catalog carries both numbers, and this is
 * the one place the catalog and the installed rows meet.
 */

import { useCallback, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { listPlugins, patchPluginManifestProjection } from "@/lib/db/plugins"

import { loadPluginMarketplaceClient } from "./use-plugin-marketplace"

export interface PluginRegistrySync {
  syncing: boolean
  /** Never rejects. Failures surface as a toast, like the toolbar expects. */
  sync: () => Promise<void>
}

interface PluginManifestMetrics {
  updateAvailable?: boolean
  rating?: number
  downloads?: number
}

/**
 * The catalog's rating / download numbers, keyed by plugin id.
 *
 * Best-effort: a registry that cannot answer leaves the installed manifests
 * exactly as they were, which keeps the sort honest rather than zeroing every
 * rating on a bad network.
 */
async function readCatalogMetrics(): Promise<Map<string, { rating?: number; downloads?: number }>> {
  try {
    const client = await loadPluginMarketplaceClient()
    const result = await client.searchPlugins({ query: "" })
    const entries = Array.isArray(result)
      ? result
      : ((result as { entries?: unknown; plugins?: unknown }).entries ??
        (result as { plugins?: unknown }).plugins ??
        [])
    if (!Array.isArray(entries)) return new Map()
    return new Map(
      entries
        .filter((e): e is { id: string; rating?: number; downloads?: number } =>
          Boolean(e && typeof (e as { id?: unknown }).id === "string")
        )
        .map((e) => [
          e.id,
          {
            rating: typeof e.rating === "number" ? e.rating : undefined,
            downloads: typeof e.downloads === "number" ? e.downloads : undefined,
          },
        ])
    )
  } catch {
    return new Map()
  }
}

interface CanonicalPluginUpdater {
  getPluginUpdater: () => {
    checkForUpdates: (
      pluginIds?: string[]
    ) => Promise<{ pluginId: string; latestVersion: string }[]>
    checkForUpdatesDetailed?: (pluginIds?: string[]) => Promise<{
      updates: { pluginId: string; latestVersion: string }[]
      checkedIds: ReadonlySet<string>
      failedIds: ReadonlySet<string>
    }>
  }
}

export function usePluginRegistrySync(refreshCatalog: () => Promise<void>): PluginRegistrySync {
  const t = useTranslations("plugins.toolbar")
  const [syncing, setSyncing] = useState(false)
  const inFlightRef = useRef(false)

  const sync = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setSyncing(true)
    try {
      await refreshCatalog()
      const rows = await listPlugins()
      // M03: Delegate update detection to the canonical PluginUpdater so badges
      // obey ADR-0209 install origin routing (excluding local/git/builtin rows),
      // Open VSX routing for VS Code extensions, prerelease policy, and strict
      // semver comparison (`compareVersions(latest, current) > 0`).
      const updaterMod =
        (await import("@/lib/plugin/lifecycle/updater")) as unknown as CanonicalPluginUpdater
      const updater = updaterMod.getPluginUpdater()
      const ids = rows.map((r) => r.id)
      let updates: { pluginId: string; latestVersion: string }[] = []
      let checkedIds: ReadonlySet<string> | null = null
      let failedIds: ReadonlySet<string> = new Set()
      if (ids.length > 0) {
        if (typeof updater.checkForUpdatesDetailed === "function") {
          const report = await updater.checkForUpdatesDetailed(ids)
          updates = report.updates
          checkedIds = report.checkedIds
          failedIds = report.failedIds
        } else {
          updates = await updater.checkForUpdates(ids)
        }
      }
      const updateIds = new Set(updates.map((u) => u.pluginId))
      const catalog = await readCatalogMetrics()

      await Promise.all(
        rows.map((row) => {
          const manifest = row.manifest as PluginManifestMetrics
          // M03: Preserve the existing badge when an upstream lookup failed or
          // when the row was not loaded in the local runtime store (e.g. mobile
          // Host-mirrored rows) instead of falsely clearing it.
          const rowChecked = checkedIds ? checkedIds.has(row.id) : true
          const wantsFlag =
            failedIds.has(row.id) || !rowChecked
              ? !!manifest.updateAvailable
              : updateIds.has(row.id)
          // Only apply Cognia marketplace rating/download metrics to Cognia
          // marketplace plugins — never stamp them onto VS Code extensions or
          // local/git/builtin plugins on an ID collision.
          const metrics =
            row.type !== "vscode-extension" && (!row.source || row.source === "marketplace")
              ? catalog.get(row.id)
              : undefined
          const nextRating = metrics?.rating ?? manifest.rating
          const nextDownloads = metrics?.downloads ?? manifest.downloads
          if (
            wantsFlag === !!manifest.updateAvailable &&
            nextRating === manifest.rating &&
            nextDownloads === manifest.downloads
          ) {
            return Promise.resolve(false)
          }
          // M03 P1: Never write back the pre-network `row.manifest` snapshot.
          // Merge only projection fields inside a version+source-checked
          // transaction so a concurrent upgrade or reinstall cannot be clobbered.
          return patchPluginManifestProjection(
            row.id,
            row.version,
            {
              updateAvailable: wantsFlag,
              ...(nextRating === undefined ? {} : { rating: nextRating }),
              ...(nextDownloads === undefined ? {} : { downloads: nextDownloads }),
            },
            row.source
          )
        })
      )
      toast.success(t("syncDone", { count: updateIds.size }))
    } catch (err) {
      // Callers fire this with `void`, so a rejection here becomes an
      // unhandled rejection over a UI that just sits there.
      toast.error(t("syncFailed", { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      inFlightRef.current = false
      setSyncing(false)
    }
  }, [refreshCatalog, t])

  return { syncing, sync }
}
