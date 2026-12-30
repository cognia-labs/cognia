"use client"

/**
 * Aggregated data for the "For You" landing (`foryou` pseudo-category).
 *
 * Without a query it composes the home-featured categories into sections plus a
 * featured strip and a recent strip. With one it is the page's global search:
 * every category Discover has, and the catalogs of the saved plugin sources this
 * session already holds (`useHeldPluginCatalogs`), grouped by where they come
 * from. The categories the home does not feature are read only while searching.
 *
 * What could not be searched is part of the answer. A category that failed, a
 * source that failed and a source nobody has read yet are each named, so an
 * empty result only ever means that nothing matched.
 *
 * The flat `items` list (deduped) is the single source the inspector reads when
 * an item is selected on the landing page.
 */

import { useMemo } from "react"

import {
  DISCOVER_CATEGORIES,
  FORYOU_CATEGORY,
  type DiscoverCategoryId,
  type DiscoverGroup,
} from "@/lib/discover/categories"
import {
  useDiscoverCategoryRead,
  type DiscoverCategoryRead,
  type DiscoverItem,
} from "@/hooks/discover/use-discover-query"
import {
  useHeldPluginCatalogs,
  type HeldPluginCatalog,
} from "@/hooks/discover/use-held-plugin-catalogs"
import {
  cogpackFields,
  matchesQuery,
  pluginEntryFields,
  presetFields,
} from "@/lib/plugin/package/entry-identity"
import type {
  CatalogCogpack,
  GithubMarketplaceEntry,
  MarketplacePreset,
} from "@/lib/plugin/package/github-marketplace"

/** Max items shown per quick-browse row. */
const SECTION_LIMIT = 8
/** Max items in the featured strip / recent strip. */
const STRIP_LIMIT = 12

/** The categories the landing shows without a query. */
const HOME_CATEGORIES: ReadonlySet<DiscoverCategoryId> = new Set<DiscoverCategoryId>([
  "characters",
  "teams",
  "skills",
  "teamTemplates",
  "agentPresets",
  "plugins",
  "mcpPresets",
  "slashCommands",
  "workflowTemplates",
])

export interface DiscoverHomeSection {
  category: DiscoverCategoryId
  group: DiscoverGroup
  items: DiscoverItem[]
  /** Total matches in the category (before the row is truncated to SECTION_LIMIT). */
  total: number
}

export interface DiscoverCategoryFailure {
  category: DiscoverCategoryId
  reason: string
}

/** What one saved plugin source lists for the query. */
export interface DiscoverSourceResults {
  source: HeldPluginCatalog
  plugins: GithubMarketplaceEntry[]
  presets: MarketplacePreset[]
  cogpacks: CatalogCogpack[]
}

export interface DiscoverSearch {
  /** Categories with a match, in registry order. */
  categories: Array<{ category: DiscoverCategoryId; items: DiscoverItem[] }>
  /** Saved plugin sources with a match. */
  sources: DiscoverSourceResults[]
  total: number
  /** Something is still being read, so more may be found. */
  pending: boolean
  /** Sources whose last read failed. A catalog read before that is still searched. */
  failedSources: HeldPluginCatalog[]
  /** Sources this session has not read, so their plugins are not in the results. */
  unreadSources: HeldPluginCatalog[]
  /** Why the list of saved sources could not be read, or `null`. */
  sourcesFailure: string | null
  installedPluginIds: ReadonlySet<string>
  /** Read the failed and unread sources. */
  readSources: () => Promise<void>
}

export interface DiscoverHomeResult {
  installedPlugins?: DiscoverCategoryRead["installedPlugins"]
  /** Curated highlights (built-in personas/skills/teams + templates). */
  featured: DiscoverItem[]
  /** Most-recently-updated user content across kinds. */
  recent: DiscoverItem[]
  /** Per-category quick-browse rows (non-empty only). */
  sections: DiscoverHomeSection[]
  /** Flat, deduped union of everything surfaced — feeds the inspector. */
  items: DiscoverItem[]
  /** Categories that could not be read, with why. */
  failures: DiscoverCategoryFailure[]
  /** The global search, or `null` while the search box is empty. */
  search: DiscoverSearch | null
  /** True while any listed category's first read is in flight. */
  loading: boolean
}

/** Loosely read an updated/created timestamp; registry items have none (→ 0). */
function itemTimestamp(item: DiscoverItem): number {
  const d = item.data as { updatedAt?: number; createdAt?: number; importedAt?: number }
  return d.updatedAt ?? d.createdAt ?? d.importedAt ?? 0
}

/** Curated "featured" predicate — built-in personas/skills/teams/templates. */
function isFeatured(item: DiscoverItem): boolean {
  switch (item.kind) {
    case "character":
    case "team":
    case "skill":
    case "teamTemplate":
      return Boolean((item.data as { isBuiltIn?: boolean }).isBuiltIn)
    case "workflowTemplate":
      return true
    default:
      return false
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function searchSource(source: HeldPluginCatalog, needle: string): DiscoverSourceResults {
  const { entries = [], presets = [], cogpacks = [] } = source.catalog ?? {}
  return {
    source,
    plugins: entries.filter((entry) => matchesQuery(needle, pluginEntryFields(entry))),
    presets: presets.filter((preset) => matchesQuery(needle, presetFields(preset))),
    cogpacks: cogpacks.filter((pack) => matchesQuery(needle, cogpackFields(pack))),
  }
}

/** How many results a source contributes. */
export function sourceResultCount({ plugins, presets, cogpacks }: DiscoverSourceResults): number {
  return plugins.length + presets.length + cogpacks.length
}

const NO_INSTALLED_PLUGINS: ReadonlySet<string> = new Set()

export function useDiscoverHome(searchText: string, active = true): DiscoverHomeResult {
  const query = active ? searchText : ""
  const needle = query.trim().toLowerCase()
  const searching = needle.length > 0

  // One subscription per category. The calls are unconditional and in a fixed
  // order so React's hook order never changes; For You is the view the query
  // hook does not read, which keeps the other categories idle on the landing.
  const characters = useDiscoverCategoryRead(active ? "characters" : FORYOU_CATEGORY, query)
  const teams = useDiscoverCategoryRead(active ? "teams" : FORYOU_CATEGORY, query)
  const skills = useDiscoverCategoryRead(active ? "skills" : FORYOU_CATEGORY, query)
  const teamTemplates = useDiscoverCategoryRead(active ? "teamTemplates" : FORYOU_CATEGORY, query)
  const agentPresets = useDiscoverCategoryRead(active ? "agentPresets" : FORYOU_CATEGORY, query)
  const plugins = useDiscoverCategoryRead(active ? "plugins" : FORYOU_CATEGORY, query)
  const mcpPresets = useDiscoverCategoryRead(active ? "mcpPresets" : FORYOU_CATEGORY, query)
  const slashCommands = useDiscoverCategoryRead(active ? "slashCommands" : FORYOU_CATEGORY, query)
  const workflowTemplates = useDiscoverCategoryRead(
    active ? "workflowTemplates" : FORYOU_CATEGORY,
    query
  )
  const mcpTools = useDiscoverCategoryRead(searching ? "mcpTools" : FORYOU_CATEGORY, query)
  const connectors = useDiscoverCategoryRead(searching ? "connectors" : FORYOU_CATEGORY, query)
  const docsProviders = useDiscoverCategoryRead(
    searching ? "docsProviders" : FORYOU_CATEGORY,
    query
  )
  const externalServices = useDiscoverCategoryRead(
    searching ? "externalServices" : FORYOU_CATEGORY,
    query
  )
  const integrations = useDiscoverCategoryRead(searching ? "integrations" : FORYOU_CATEGORY, query)
  const ocrProviders = useDiscoverCategoryRead(searching ? "ocrProviders" : FORYOU_CATEGORY, query)
  const twinIngest = useDiscoverCategoryRead(searching ? "twinIngest" : FORYOU_CATEGORY, query)
  const twinDrafts = useDiscoverCategoryRead(searching ? "twinDrafts" : FORYOU_CATEGORY, query)
  const held = useHeldPluginCatalogs(searching)

  return useMemo<DiscoverHomeResult>(() => {
    // A `Record` over the union: a new category that is not read above is a type
    // error here, not a category the search silently leaves out.
    const reads: Record<DiscoverCategoryId, DiscoverCategoryRead> = {
      characters,
      teams,
      skills,
      teamTemplates,
      agentPresets,
      plugins,
      mcpTools,
      mcpPresets,
      connectors,
      docsProviders,
      externalServices,
      integrations,
      ocrProviders,
      slashCommands,
      workflowTemplates,
      twinIngest,
      twinDrafts,
    }
    const listed = DISCOVER_CATEGORIES.filter(({ id }) => searching || HOME_CATEGORIES.has(id))

    // Flat, deduped union (a plugin/preset could appear under favorites too).
    const seen = new Set<string>()
    const flat: DiscoverItem[] = []
    for (const { id } of listed) {
      for (const item of reads[id].items) {
        const key = `${item.kind}:${item.id}`
        if (seen.has(key)) continue
        seen.add(key)
        flat.push(item)
      }
    }

    const failures = listed.flatMap<DiscoverCategoryFailure>(({ id }) =>
      reads[id].error === null ? [] : [{ category: id, reason: reasonOf(reads[id].error) }]
    )
    const loading = listed.some(({ id }) => reads[id].loading)
    const matched = listed.filter(({ id }) => reads[id].items.length > 0)

    if (searching) {
      const sources = held.catalogs
        .map((source) => searchSource(source, needle))
        .filter((result) => sourceResultCount(result) > 0)
      return {
        installedPlugins: plugins.installedPlugins,
        featured: [],
        recent: [],
        sections: [],
        items: flat,
        failures,
        search: {
          categories: matched.map(({ id }) => ({ category: id, items: reads[id].items })),
          sources,
          total: flat.length + sources.reduce((sum, result) => sum + sourceResultCount(result), 0),
          pending:
            loading ||
            held.loading ||
            held.catalogs.some((source) => source.reading && !source.catalog),
          failedSources: held.catalogs.filter((source) => source.error !== undefined),
          unreadSources: held.catalogs.filter(
            (source) => !source.catalog && source.error === undefined && !source.reading
          ),
          sourcesFailure: held.error === null ? null : reasonOf(held.error),
          installedPluginIds: plugins.installedPluginIds ?? NO_INSTALLED_PLUGINS,
          readSources: held.readMissing,
        },
        loading,
      }
    }

    return {
      installedPlugins: plugins.installedPlugins,
      featured: flat.filter(isFeatured).slice(0, STRIP_LIMIT),
      recent: [...flat]
        .filter((i) => itemTimestamp(i) > 0)
        .sort((a, b) => itemTimestamp(b) - itemTimestamp(a))
        .slice(0, STRIP_LIMIT),
      sections: matched.map(({ id, group }) => ({
        category: id,
        group,
        items: reads[id].items.slice(0, SECTION_LIMIT),
        total: reads[id].items.length,
      })),
      items: flat,
      failures,
      search: null,
      loading,
    }
  }, [
    characters,
    teams,
    skills,
    teamTemplates,
    agentPresets,
    plugins,
    mcpTools,
    mcpPresets,
    connectors,
    docsProviders,
    externalServices,
    integrations,
    ocrProviders,
    slashCommands,
    workflowTemplates,
    twinIngest,
    twinDrafts,
    held,
    needle,
    searching,
  ])
}
