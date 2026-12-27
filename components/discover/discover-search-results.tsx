"use client"

/**
 * What the Discover home shows while its search box is not empty: every
 * category with a match, then every saved plugin source with one.
 *
 * Presentational over `useDiscoverHome().search`. A category item opens the same
 * detail as everywhere on the page. A plugin from a source opens the marketplace
 * detail and installs through the GitHub dialog, exactly as on the Plugins page;
 * one that is installed opens its own page there. Bundles and Cogpacks install
 * from the Plugins page only, so they open it on the thing that was found.
 */

import { useId, useState, type ReactNode } from "react"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { BoxesIcon, CompassIcon, GitBranchIcon, PackageIcon } from "lucide-react"

import {
  DISCOVER_CARD_CLASS,
  DISCOVER_GRID_CARD_CLASS,
  DiscoverItemCard,
} from "@/components/discover/discover-item-card"
import { DiscoverReadFailures } from "@/components/discover/discover-read-failures"
import { InstalledMarker } from "@/components/plugins/_shared/installed-marker"
import { PluginVersionBadge } from "@/components/plugins/_shared/plugin-version-badge"
import { PluginAvatar } from "@/components/plugins/plugin-avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { useDiscoverFavorites } from "@/hooks/discover/use-discover-favorites"
import {
  type DiscoverCategoryFailure,
  type DiscoverSearch,
  type DiscoverSourceResults,
} from "@/hooks/discover/use-discover-home"
import type { DiscoverItem } from "@/hooks/discover/use-discover-query"
import { pluginDetailHref } from "@/hooks/plugins/plugin-links"
import { DISCOVER_VIEW_CONTAINER } from "@/lib/discover/view-classes"
import type { GithubMarketplaceEntry } from "@/lib/plugin/package/github-marketplace"
import { formatGithubPluginRef } from "@/lib/plugin/package/github-source"
import { cn } from "@/lib/utils"
import { usePluginsStore } from "@/stores/plugins"

const PluginMarketplaceDetail = dynamic(
  () =>
    import("@/components/plugins/marketplace/plugin-marketplace-detail").then(
      (m) => m.PluginMarketplaceDetail
    ),
  { ssr: false }
)
const PluginInstallFromGithubDialog = dynamic(
  () =>
    import("@/components/plugins/dialogs/plugin-install-from-github-dialog").then(
      (m) => m.PluginInstallFromGithubDialog
    ),
  { ssr: false }
)

/** Cards a group shows before "Show all". Fills whole rows at one, two and three columns. */
const GROUP_LIMIT = 6

export interface DiscoverSearchResultsProps {
  search: DiscoverSearch
  failures: readonly DiscoverCategoryFailure[]
  query: string
  isSelected: (item: DiscoverItem) => boolean
  onSelectItem: (id: string, kind: DiscoverItem["kind"]) => void
  className?: string
}

/** Kinds that sit in the results beside things the person has yet to install. */
function isInstalled(item: DiscoverItem): boolean {
  if (item.kind === "plugin") return item.data.source !== "builtin"
  return item.kind === "mcpServer"
}

export function DiscoverSearchResults({
  search,
  failures,
  query,
  isSelected,
  onSelectItem,
  className,
}: DiscoverSearchResultsProps) {
  const t = useTranslations("discover")
  const { isFavorite, toggleFavorite } = useDiscoverFavorites()
  // Expanding a group is about the results on screen; a new query starts over.
  const [expanded, setExpanded] = useState<{ query: string; groups: ReadonlySet<string> }>({
    query,
    groups: new Set(),
  })
  const expandedGroups = expanded.query === query ? expanded.groups : new Set<string>()
  const expand = (group: string) =>
    setExpanded({ query, groups: new Set([...expandedGroups, group]) })

  const { categories, sources, total, pending, failedSources, unreadSources } = search
  const readSources = () => void search.readSources()
  const incomplete =
    failures.length > 0 ||
    failedSources.length > 0 ||
    unreadSources.length > 0 ||
    search.sourcesFailure !== null

  return (
    <div
      className={cn("@container/discover-grid flex flex-col gap-5 overflow-y-auto p-4", className)}
      data-testid="discover-home-search"
      aria-busy={pending}
    >
      <DiscoverReadFailures
        categories={failures}
        sources={failedSources}
        sourcesFailure={search.sourcesFailure}
        onRetrySources={readSources}
      />

      {unreadSources.length > 0 ? (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground"
          data-testid="discover-unread-sources"
        >
          <p className="min-w-0 flex-1 basis-60 break-words">
            {t("home.search.unread", {
              count: unreadSources.length,
              sources: unreadSources.map((source) => source.id).join(", "),
            })}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={readSources}
            data-testid="discover-read-sources"
          >
            {t("home.search.readSources")}
          </Button>
        </div>
      ) : null}

      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {total > 0 ? t("resultCount", { count: total }) : null}
        {total > 0 && pending ? " · " : null}
        {pending ? t("home.search.pending") : null}
      </p>

      {categories.map(({ category, items }) => (
        <ResultGroup
          key={category}
          id={category}
          title={t(`categories.${category}`)}
          expanded={expandedGroups.has(category)}
          onExpand={() => expand(category)}
          cards={items.map((item) => ({
            key: `${item.kind}-${item.id}`,
            node: (
              <DiscoverItemCard
                item={item}
                view="grid"
                selected={isSelected(item)}
                onSelect={() => onSelectItem(item.id, item.kind)}
                favorited={isFavorite(item.kind, item.id)}
                onToggleFavorite={() => void toggleFavorite(item.kind, item.id)}
                installed={isInstalled(item)}
              />
            ),
          }))}
        />
      ))}

      <SourceGroups
        sources={sources}
        installedIds={search.installedPluginIds}
        expandedGroups={expandedGroups}
        onExpand={expand}
      />

      {total > 0 ? null : pending ? (
        <div
          className={DISCOVER_VIEW_CONTAINER.grid}
          aria-hidden="true"
          data-testid="discover-search-loading"
        >
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-28 w-full rounded-md" />
          ))}
        </div>
      ) : (
        <Empty
          className="gap-2 border border-dashed border-border bg-card/40 px-6 py-10 md:p-10"
          data-testid="discover-search-empty"
        >
          <EmptyHeader>
            <EmptyMedia>
              <CompassIcon className="size-10 text-muted-foreground/70" aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle className="max-w-full text-sm font-semibold tracking-normal break-words">
              {incomplete
                ? t("home.search.emptyIncomplete", { query: query.trim() })
                : t("emptyFiltered", { query: query.trim() })}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  )
}

interface ResultCard {
  key: string
  node: ReactNode
}

function ResultGroup({
  id,
  title,
  origin,
  expanded,
  onExpand,
  cards,
}: {
  id: string
  title: string
  /** Where the group comes from, when its title does not say. */
  origin?: ReactNode
  expanded: boolean
  onExpand: () => void
  cards: ResultCard[]
}) {
  const t = useTranslations("discover")
  const headingId = useId()
  const shown = expanded ? cards : cards.slice(0, GROUP_LIMIT)
  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby={headingId}
      data-testid={`discover-search-group-${id}`}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h2 id={headingId} className="min-w-0 break-words text-sm font-semibold">
          {title}
        </h2>
        <span className="text-xs tabular-nums text-muted-foreground">{cards.length}</span>
        {origin}
      </div>
      <ul role="list" className={DISCOVER_VIEW_CONTAINER.grid}>
        {shown.map(({ key, node }) => (
          <li key={key} className="h-full min-w-0">
            {node}
          </li>
        ))}
      </ul>
      {shown.length < cards.length ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start text-xs"
          onClick={onExpand}
          data-testid={`discover-search-showall-${id}`}
        >
          {t("home.search.showAll", { count: cards.length })}
        </Button>
      ) : null}
    </section>
  )
}

function SourceGroups({
  sources,
  installedIds,
  expandedGroups,
  onExpand,
}: {
  sources: readonly DiscoverSourceResults[]
  installedIds: ReadonlySet<string>
  expandedGroups: ReadonlySet<string>
  onExpand: (group: string) => void
}) {
  const t = useTranslations("plugins")
  const router = useRouter()
  const setQuery = usePluginsStore((s) => s.setQuery)
  const setDiscoverOrigin = usePluginsStore((s) => s.setDiscoverOrigin)
  /** Kept after closing, so the sheet does not empty itself while it slides out. */
  const [detail, setDetail] = useState<{ entry: GithubMarketplaceEntry; open: boolean } | null>(
    null
  )
  const [installRef, setInstallRef] = useState<string | null>(null)

  const openPlugin = (entry: GithubMarketplaceEntry) => {
    if (installedIds.has(entry.id)) router.push(pluginDetailHref(entry.id))
    else setDetail({ entry, open: true })
  }
  const openPluginsPage = (name: string) => {
    setQuery(name)
    setDiscoverOrigin("workspace")
    router.push("/plugins?section=discover")
  }

  const cardsOf = ({ plugins, presets, cogpacks }: DiscoverSourceResults): ResultCard[] => [
    ...plugins.map((entry) => ({
      // A catalog may list one id at two paths of its repository.
      key: `plugin-${entry.id}-${entry.github.subdir ?? ""}`,
      node: (
        <CatalogCard
          testId={`discover-catalog-plugin-${entry.id}`}
          avatar={<PluginAvatar name={entry.name} seed={entry.id} icon={entry.icon} size={48} />}
          name={entry.name}
          description={entry.description}
          badges={
            <>
              {entry.version ? <PluginVersionBadge version={entry.version} /> : null}
              {installedIds.has(entry.id) ? <InstalledMarker className="text-[10px]" /> : null}
            </>
          }
          onSelect={() => openPlugin(entry)}
        />
      ),
    })),
    ...presets.map((preset) => ({
      key: `preset-${preset.id}`,
      node: (
        <CatalogCard
          testId={`discover-catalog-preset-${preset.id}`}
          avatar={<CardIcon icon={BoxesIcon} />}
          name={preset.name}
          description={preset.description}
          badges={<CardBadge>{t("marketplace.presets.badge")}</CardBadge>}
          onSelect={() => openPluginsPage(preset.name)}
        />
      ),
    })),
    ...cogpacks.map((pack) => ({
      key: `cogpack-${pack.id}`,
      node: (
        <CatalogCard
          testId={`discover-catalog-cogpack-${pack.id}`}
          avatar={<CardIcon icon={PackageIcon} />}
          name={pack.name}
          description={pack.description}
          badges={<CardBadge>{t("marketplaceSources.cogpack")}</CardBadge>}
          onSelect={() => openPluginsPage(pack.name)}
        />
      ),
    })),
  ]

  return (
    <>
      {sources.map((result) => {
        const group = `source-${result.source.id}`
        return (
          <ResultGroup
            key={group}
            id={group}
            title={result.source.name}
            origin={
              <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-all">{result.source.id}</span>
              </span>
            }
            expanded={expandedGroups.has(group)}
            onExpand={() => onExpand(group)}
            cards={cardsOf(result)}
          />
        )
      })}

      {detail ? (
        <PluginMarketplaceDetail
          open={detail.open}
          entry={detail.entry}
          installed={installedIds.has(detail.entry.id)}
          installing={false}
          onClose={() => setDetail({ ...detail, open: false })}
          onInstall={() => {
            setDetail({ ...detail, open: false })
            setInstallRef(formatGithubPluginRef(detail.entry.github))
          }}
          // Uninstalling asks for confirmation on the plugin's own page.
          onUninstall={(id) => router.push(pluginDetailHref(id))}
        />
      ) : null}
      {installRef !== null ? (
        <PluginInstallFromGithubDialog
          open
          initialRef={installRef}
          onOpenChange={(open) => {
            if (!open) setInstallRef(null)
          }}
        />
      ) : null}
    </>
  )
}

function CardIcon({ icon: Icon }: { icon: typeof PackageIcon }) {
  return (
    <span className="flex size-12 shrink-0 items-center justify-center rounded-md bg-secondary text-secondary-foreground">
      <Icon className="size-6" aria-hidden="true" />
    </span>
  )
}

function CardBadge({ children }: { children: ReactNode }) {
  return (
    <Badge variant="secondary" className="text-[10px]">
      {children}
    </Badge>
  )
}

/** One thing a catalog lists, on the face `DiscoverItemCard` gives its grid view. */
function CatalogCard({
  avatar,
  name,
  description,
  badges,
  onSelect,
  testId,
}: {
  avatar: ReactNode
  name: string
  description: string | undefined
  badges: ReactNode
  onSelect: () => void
  testId: string
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      onClick={onSelect}
      className={cn(DISCOVER_CARD_CLASS, DISCOVER_GRID_CARD_CLASS)}
      data-testid={testId}
    >
      {avatar}
      <div className="flex w-full min-w-0 flex-col gap-0.5">
        <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate text-sm font-medium">{name}</span>
          {badges}
        </div>
        {description ? (
          <span className="line-clamp-3 text-xs break-words text-muted-foreground">
            {description}
          </span>
        ) : null}
      </div>
    </Button>
  )
}
