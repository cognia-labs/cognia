"use client"

/**
 * The account's favorite plugins with what their source says about them now.
 *
 * A favorite whose entry the page already holds shows that entry. The registry
 * and Open VSX answer page by page, so an entry missing from the page proves
 * nothing: those are asked for the exact plugin, and only while the favorites
 * view is open. A favorite its source no longer lists stays, marked, so the
 * person can see what it was and remove it.
 */

import { useEffect, useMemo, useState } from "react"

import type { PluginRow } from "@/lib/db/plugin-types"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { isVscodeHostAvailable } from "@/lib/plugin/core/vscode-loader"
import {
  githubEntrySource,
  matchesQuery,
  pluginEntryKey,
} from "@/lib/plugin/package/entry-identity"
import { parseGithubPluginRef } from "@/lib/plugin/package/github-source"
import { usePluginCatalogStore } from "@/stores/plugin-runtime/plugin-catalog-store"
import {
  usePluginMarketplaceStore,
  type PluginFavorite,
} from "@/stores/plugin-runtime/plugin-marketplace-store"
import type { PluginDiscoverOrigin } from "@/stores/plugins"

import type { UseGithubMarketplaceSources } from "./use-github-marketplace-sources"
import { toMarketplaceEntry } from "./use-openvsx-marketplace"
import type { PluginMarketplaceEntry } from "./use-plugin-marketplace"

const LOOKUP_CONCURRENCY = 4

/** Why a favorite has no live entry to show. */
export type FavoriteWithoutEntry =
  | "checking"
  /** Its source answered and does not list it, or the source was removed. */
  | "unavailable"
  /** Its source could not be asked, so whether it still exists is unknown. */
  | "unreachable"
  /** A VS Code extension on a host that cannot run them. */
  | "unsupported"

export interface FavoritePlugin {
  key: string
  favorite: PluginFavorite
  state: { kind: "available"; entry: PluginMarketplaceEntry } | { kind: FavoriteWithoutEntry }
}

export interface UsePluginFavoritesOptions {
  /** Entries the page already holds, from any source. */
  held: readonly PluginMarketplaceEntry[]
  sources: Pick<UseGithubMarketplaceSources, "sources" | "syncingIds">
  /** Installed plugins, built-in ones included; `undefined` while being read. */
  installed: readonly PluginRow[] | undefined
  query: string
  origin: PluginDiscoverOrigin
  /** Under a ranking, the keys that ranking lists; `null` without one. */
  rankedKeys: ReadonlySet<string> | null
}

type Answer = PluginMarketplaceEntry | "unavailable" | "unreachable"

async function lookUp({ source, id }: PluginFavorite): Promise<Answer> {
  if (source === "openvsx") {
    const { getOpenVsxClient } = await import("@/lib/plugin/vscode-shim/openvsx-client")
    const { extensions } = await getOpenVsxClient().queryExtension({ extensionId: id })
    // One answer per target platform; pre-releases are not what browsing offers.
    const match = extensions.find((extension) => !extension.preRelease) ?? extensions[0]
    return match ? toMarketplaceEntry(match) : "unavailable"
  }
  const { getPluginMarketplace } = await import("@/lib/plugin/package/marketplace")
  const entry = await getPluginMarketplace().getPlugin(id, { strict: true })
  return entry ? { ...entry, type: "plugin" } : "unavailable"
}

function originOf(source: string): PluginDiscoverOrigin {
  if (source === "builtin" || source === "registry") return source
  return source === "openvsx" ? "vscode" : "workspace"
}

function catalogSource(repoRef: string): string | null {
  try {
    return githubEntrySource(parseGithubPluginRef(repoRef))
  } catch {
    return null
  }
}

export function usePluginFavorites(options: UsePluginFavoritesOptions): FavoritePlugin[] {
  const { held, sources, installed, query, origin, rankedKeys } = options
  const favorites = usePluginMarketplaceStore((state) => state.favorites)
  const catalogs = usePluginCatalogStore((state) => state.sources)
  const registryRevision = usePluginCatalogStore((state) => state.registryRevision)
  const vscodeAvailable = isVscodeHostAvailable()
  const [answers, setAnswers] = useState<Record<string, Answer>>({})

  const heldByKey = useMemo(() => {
    const map = new Map<string, PluginMarketplaceEntry>()
    for (const entry of held) {
      const key = pluginEntryKey(entry)
      if (!map.has(key)) map.set(key, entry)
    }
    return map
  }, [held])

  const lookups = Object.entries(favorites).filter(
    ([key, { source }]) =>
      !heldByKey.has(key) && (source === "registry" || (source === "openvsx" && vscodeAvailable))
  )
  const lookupsKey = JSON.stringify(lookups.map(([key]) => key))

  // The clients cache what they answered, so asking again after a favorite is
  // removed costs no request; a header refresh drops the registry's cache.
  useEffect(() => {
    let cancelled = false
    void runWithConcurrency(lookups, LOOKUP_CONCURRENCY, async ([key, favorite]) => {
      if (cancelled) return
      const answer = await lookUp(favorite).catch((): Answer => "unreachable")
      if (!cancelled) setAnswers((current) => ({ ...current, [key]: answer }))
    })
    return () => {
      cancelled = true
    }
    // `lookupsKey` stands for `lookups`, which is a new array every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookupsKey, registryRevision])

  const stateOf = (key: string, favorite: PluginFavorite): FavoritePlugin["state"] => {
    const entry = heldByKey.get(key)
    if (entry) return { kind: "available", entry }
    if (favorite.source === "builtin") return { kind: installed ? "unavailable" : "checking" }
    if (favorite.source === "openvsx" && !vscodeAvailable) return { kind: "unsupported" }
    if (favorite.source === "registry" || favorite.source === "openvsx") {
      const answer = answers[key]
      if (!answer) return { kind: "checking" }
      return typeof answer === "string" ? { kind: answer } : { kind: "available", entry: answer }
    }
    const row = sources.sources.find(({ repoRef }) => catalogSource(repoRef) === favorite.source)
    if (!row) return { kind: "unavailable" }
    const catalog = catalogs[row.repoRef]
    if (!catalog || sources.syncingIds.has(row.id)) return { kind: "checking" }
    // A coded failure means the catalog itself is gone or no longer readable.
    return { kind: catalog.error && !catalog.error.code ? "unreachable" : "unavailable" }
  }

  const needle = query.trim().toLowerCase()
  return Object.entries(favorites)
    .map(([key, favorite]) => ({ key, favorite, state: stateOf(key, favorite) }))
    .filter(({ key, favorite, state }) => {
      if (origin !== "all" && originOf(favorite.source) !== origin) return false
      if (rankedKeys && !rankedKeys.has(key)) return false
      const live = state.kind === "available" ? state.entry : undefined
      return matchesQuery(needle, [
        favorite.id,
        live?.name ?? favorite.name,
        live?.description ?? favorite.description,
        live?.author ?? favorite.author,
      ])
    })
    .sort(
      (a, b) =>
        b.favorite.addedAt - a.favorite.addedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    )
}

/** Whether `source|id` is a favorite; for the toggle on a card. */
export function useIsPluginFavorite(entry: PluginMarketplaceEntry): boolean {
  const key = pluginEntryKey(entry)
  return usePluginMarketplaceStore((state) => key in state.favorites)
}
