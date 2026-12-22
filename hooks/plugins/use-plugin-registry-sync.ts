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
 *
 * The result says what was not checked. A plugin whose lookup failed keeps its
 * badge, so "synced" over it would vouch for an answer nobody gave.
 */

import { useCallback, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { listPlugins, patchPluginManifestProjection } from "@/lib/db/plugins"

import { refreshPluginCatalogs, type CatalogRefreshReport } from "./refresh-plugin-catalogs"
import { loadPluginMarketplaceClient, type PluginMarketplaceEntry } from "./use-plugin-marketplace"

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

interface CatalogMetrics {
  rating?: number
  downloads?: number
}

function metricsOf(entry: object): CatalogMetrics {
  const { rating, downloads } = entry as { rating?: unknown; downloads?: unknown }
  return {
    ...(typeof rating === "number" ? { rating } : {}),
    ...(typeof downloads === "number" ? { downloads } : {}),
  }
}

/**
 * The catalog's rating / download numbers for `ids`.
 *
 * The refresh read the registry's first page only. The update check has just
 * looked up each remaining plugin by id, so those come from the client's cache.
 * Best-effort: a plugin the registry has no answer for keeps its numbers.
 */
async function readCatalogMetrics(
  ids: readonly string[],
  firstPage: readonly PluginMarketplaceEntry[]
): Promise<Map<string, CatalogMetrics>> {
  const metrics = new Map(firstPage.map((entry) => [entry.id, metricsOf(entry)]))
  const missing = ids.filter((id) => !metrics.has(id))
  if (missing.length === 0) return metrics
  const client = await loadPluginMarketplaceClient()
  await Promise.all(
    missing.map(async (id) => {
      const entry = await client.getPlugin(id).catch(() => null)
      if (entry) metrics.set(id, metricsOf(entry))
    })
  )
  return metrics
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
      uncheckableIds?: ReadonlySet<string>
    }>
  }
}

/** Metrics belong to registry plugins only, never to another origin with the same id. */
function isRegistryRow(row: { type: string; source?: string }): boolean {
  return row.type !== "vscode-extension" && (!row.source || row.source === "marketplace")
}

export function usePluginRegistrySync(
  refreshCatalogs: () => Promise<CatalogRefreshReport> = refreshPluginCatalogs
): PluginRegistrySync {
  const t = useTranslations("plugins.toolbar")
  const tOrigin = useTranslations("plugins.discover.origin")
  const [syncing, setSyncing] = useState(false)
  const inFlightRef = useRef(false)

  const sync = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setSyncing(true)
    try {
      const { outcomes, registryEntries } = await refreshCatalogs()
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
      let uncheckableIds: ReadonlySet<string> = new Set()
      if (ids.length > 0) {
        if (typeof updater.checkForUpdatesDetailed === "function") {
          const report = await updater.checkForUpdatesDetailed(ids)
          updates = report.updates
          checkedIds = report.checkedIds
          failedIds = report.failedIds
          uncheckableIds = report.uncheckableIds ?? uncheckableIds
        } else {
          updates = await updater.checkForUpdates(ids)
        }
      }
      const updateIds = new Set(updates.map((u) => u.pluginId))
      // Whether an upstream answered for this row, as opposed to the row having
      // no upstream or its lookup having failed.
      const wasAnswered = (id: string) =>
        !failedIds.has(id) && !uncheckableIds.has(id) && (checkedIds?.has(id) ?? true)
      const catalog = await readCatalogMetrics(
        rows.filter((row) => isRegistryRow(row) && wasAnswered(row.id)).map((row) => row.id),
        registryEntries
      )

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
          const metrics = isRegistryRow(row) ? catalog.get(row.id) : undefined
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
      const failedCatalogs = outcomes.filter((outcome) => !outcome.ok)
      const nothingAnswered =
        failedCatalogs.length > 0 &&
        failedCatalogs.length === outcomes.length &&
        !rows.some((row) => wasAnswered(row.id))
      if (nothingAnswered) {
        toast.error(t("syncFailed", { message: failedCatalogs[0].message }))
      } else if (failedCatalogs.length > 0 || failedIds.size > 0) {
        toast.warning(t("syncPartial", { count: updateIds.size }), {
          description: [
            failedIds.size > 0 ? t("syncUncheckedPlugins", { count: failedIds.size }) : null,
            failedCatalogs.length > 0
              ? t("syncFailedCatalogs", {
                  names: failedCatalogs
                    .map((outcome) => outcome.repoRef ?? tOrigin("registry"))
                    .join(", "),
                })
              : null,
          ]
            .filter(Boolean)
            .join(" "),
        })
      } else {
        toast.success(t("syncDone", { count: updateIds.size }))
      }
    } catch (err) {
      // Callers fire this with `void`, so a rejection here becomes an
      // unhandled rejection over a UI that just sits there.
      toast.error(t("syncFailed", { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      inFlightRef.current = false
      setSyncing(false)
    }
  }, [refreshCatalogs, t, tOrigin])

  return { syncing, sync }
}
