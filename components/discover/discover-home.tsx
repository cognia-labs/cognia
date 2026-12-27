"use client"

/**
 * "For You" aggregated landing for the discover page (`foryou` pseudo-category).
 *
 * Presentational: the body owns `useDiscoverHome(query)` and passes the result
 * down so the same `home.items` list also feeds the inspector. Reuses
 * `DiscoverItemCard` for the horizontal strips. While the search box is not
 * empty the global search (`DiscoverSearchResults`) takes the strips' place.
 */

import { useTranslations } from "next-intl"
import { ChevronRightIcon } from "lucide-react"

import { DiscoverItemCard } from "@/components/discover/discover-item-card"
import { DiscoverReadFailures } from "@/components/discover/discover-read-failures"
import { DiscoverSearchResults } from "@/components/discover/discover-search-results"
import { EmptyState } from "@/components/mobile/empty-state"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useDiscoverFavorites } from "@/hooks/discover/use-discover-favorites"
import type { DiscoverHomeResult, DiscoverHomeSection } from "@/hooks/discover/use-discover-home"
import type { DiscoverItem } from "@/hooks/discover/use-discover-query"
import type { DiscoverView } from "@/lib/discover/categories"
import { cn } from "@/lib/utils"

export interface DiscoverHomeProps {
  home: DiscoverHomeResult
  query: string
  selectedItemId: string | null
  /** Tells apart kinds that share an id; null when the link names no kind. */
  selectedItemKind?: string | null
  onSelectItem: (id: string, kind: DiscoverItem["kind"]) => void
  /** Jump to a full category (from a "View all" affordance). */
  onSelectCategory: (id: DiscoverView) => void
  className?: string
}

export function DiscoverHome({
  home,
  query,
  selectedItemId,
  selectedItemKind = null,
  onSelectItem,
  onSelectCategory,
  className,
}: DiscoverHomeProps) {
  const t = useTranslations("discover")
  const isSelected = (item: DiscoverItem) =>
    item.id === selectedItemId && (selectedItemKind === null || item.kind === selectedItemKind)

  if (home.search) {
    return (
      <DiscoverSearchResults
        search={home.search}
        failures={home.failures}
        query={query}
        isSelected={isSelected}
        onSelectItem={onSelectItem}
        className={className}
      />
    )
  }

  if (home.loading) {
    return (
      <div
        className={cn("flex flex-col gap-4 overflow-y-auto p-4", className)}
        data-testid="discover-home-loading"
        aria-busy="true"
      >
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="flex flex-col gap-2">
            <Skeleton className="h-5 w-32" />
            <div className="flex gap-3">
              {Array.from({ length: 3 }).map((_, j) => (
                <Skeleton key={j} className="h-24 w-56 shrink-0 rounded-md" />
              ))}
            </div>
          </div>
        ))}
      </div>
    )
  }

  const hasContent =
    home.featured.length > 0 ||
    home.recent.length > 0 ||
    home.sections.length > 0 ||
    home.failures.length > 0

  if (!hasContent) {
    return (
      <div
        className={cn("flex flex-1 items-center justify-center p-6", className)}
        data-testid="discover-home-empty"
      >
        <EmptyState spotIcon="discover" title={t("home.empty")} description={t("home.emptyHint")} />
      </div>
    )
  }

  return (
    <div
      className={cn("flex flex-col gap-6 overflow-y-auto p-4", className)}
      data-testid="discover-home"
    >
      <DiscoverReadFailures categories={home.failures} />

      {home.featured.length > 0 ? (
        <HomeStrip
          title={t("home.featured")}
          items={home.featured}
          isSelected={isSelected}
          onSelectItem={onSelectItem}
          testid="discover-home-featured"
        />
      ) : null}

      {home.recent.length > 0 ? (
        <HomeStrip
          title={t("home.recent")}
          items={home.recent}
          isSelected={isSelected}
          onSelectItem={onSelectItem}
          testid="discover-home-recent"
        />
      ) : null}

      {home.sections.map((section) => (
        <HomeSectionRow
          key={section.category}
          section={section}
          isSelected={isSelected}
          onSelectItem={onSelectItem}
          onSelectCategory={onSelectCategory}
        />
      ))}
    </div>
  )
}

function HomeSectionRow({
  section,
  isSelected,
  onSelectItem,
  onSelectCategory,
}: {
  section: DiscoverHomeSection
  isSelected: (item: DiscoverItem) => boolean
  onSelectItem: DiscoverHomeProps["onSelectItem"]
  onSelectCategory: (id: DiscoverView) => void
}) {
  const t = useTranslations("discover")
  return (
    <HomeStrip
      title={t(`categories.${section.category}`)}
      items={section.items}
      isSelected={isSelected}
      onSelectItem={onSelectItem}
      testid={`discover-home-section-${section.category}`}
      action={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-1 text-xs"
          onClick={() => onSelectCategory(section.category)}
          data-testid={`discover-home-viewall-${section.category}`}
        >
          {t("home.viewAll", { count: section.total })}
          <ChevronRightIcon className="size-3.5" />
        </Button>
      }
    />
  )
}

function HomeStrip({
  title,
  items,
  isSelected,
  onSelectItem,
  testid,
  action,
}: {
  title: string
  items: DiscoverItem[]
  isSelected: (item: DiscoverItem) => boolean
  onSelectItem: DiscoverHomeProps["onSelectItem"]
  testid: string
  action?: React.ReactNode
}) {
  const { isFavorite, toggleFavorite } = useDiscoverFavorites()
  return (
    <section className="flex flex-col gap-2" data-testid={testid}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {/* The scrollbar is hidden, so without the edge fade the last card was
          simply cut mid-word at the pane edge and read as clipped, not as a
          strip that scrolls. Same utility `ScrollShadowRow` uses. */}
      <ul
        className="scroll-fade-x flex gap-3 overflow-x-auto overscroll-x-contain pb-1 [&::-webkit-scrollbar]:hidden"
        data-testid={`${testid}-strip`}
      >
        {items.map((item) => (
          <li key={`${item.kind}-${item.id}`} className="w-56 shrink-0">
            <DiscoverItemCard
              item={item}
              view="grid"
              selected={isSelected(item)}
              onSelect={() => onSelectItem(item.id, item.kind)}
              favorited={isFavorite(item.kind, item.id)}
              onToggleFavorite={() => void toggleFavorite(item.kind, item.id)}
            />
          </li>
        ))}
      </ul>
    </section>
  )
}
