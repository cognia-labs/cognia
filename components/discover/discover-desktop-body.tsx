"use client"

/**
 * Desktop Discover body — wraps the shared sidebar / grid / overview rail in
 * the canonical `FeaturePageShell` 3-pane layout. Tab state lives in the
 * URL via `useDiscoverRouteState`, and `?item=` opens `DiscoverItemSheet`, so
 * `/discover?category=…&item=…` deep links land directly on the item's detail
 * on every window width. The detail used to live in the right rail only, which
 * below `lg` folds into an overlay Sheet this body never opened: a card click
 * updated the URL and nothing appeared. The rail now carries the category
 * overview and its marketplace CTAs. The per-category view mode, the category
 * layout, and the default landing category all come from settings
 * (`useDiscoverView` / `useDiscoverLayout` / `useDiscoverPreferences`).
 */

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { CompassIcon } from "lucide-react"

import { ActiveFilterChips } from "@/components/discover/active-filter-chips"
import { DiscoverCategorySidebar } from "@/components/discover/discover-category-sidebar"
import { DiscoverGrid } from "@/components/discover/discover-grid"
import { DiscoverHome } from "@/components/discover/discover-home"
import { DiscoverInspector } from "@/components/discover/discover-inspector"
import { DiscoverItemSheet } from "@/components/discover/discover-item-sheet"
import { DiscoverViewToggle } from "@/components/discover/discover-view-toggle"
import { SortFilterSheet } from "@/components/discover/sort-filter-sheet"
import { FeaturePageShell } from "@/components/feature-shell/feature-page-shell"
import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { useDiscoverHome } from "@/hooks/discover/use-discover-home"
import { useDiscoverFavorites } from "@/hooks/discover/use-discover-favorites"
import { useDiscoverQuery } from "@/hooks/discover/use-discover-query"
import { useDiscoverRouteState } from "@/hooks/discover/use-discover-route-state"
import { useDiscoverView } from "@/hooks/discover/use-discover-view"
import { useSearchHotkey } from "@/hooks/discover/use-search-hotkey"
import { FORYOU_CATEGORY } from "@/lib/discover/categories"

export function DiscoverDesktopBody() {
  const t = useTranslations("discover")
  const {
    category,
    item,
    itemKind,
    sort,
    filter,
    setCategory,
    setItem,
    clearItem,
    setSort,
    setFilter,
  } = useDiscoverRouteState()
  const [query, setQuery] = useState("")
  const searchRef = useRef<HTMLInputElement>(null)
  const { view } = useDiscoverView()
  const { favoriteKeys } = useDiscoverFavorites()
  const isHome = category === FORYOU_CATEGORY
  const { items, loading, installedPluginIds, installedPlugins } = useDiscoverQuery(
    category,
    query,
    {
      sort,
      filter,
      favoriteKeys,
    }
  )
  const home = useDiscoverHome(query, isHome)
  // On the aggregated landing the inspector reads the home hook's flat list; a
  // real category reads its own query result.
  const inspectorItems = isHome ? home.items : items
  const inspectorLoading = isHome ? home.loading : loading

  // Press "/" anywhere on the page to jump to the search box.
  useSearchHotkey(searchRef)

  return (
    <FeaturePageShell
      storageId="discover"
      header={
        <FeaturePageHeader
          icon={<CompassIcon />}
          title={t("title")}
          description={t("description")}
          summary={
            !isHome && !loading ? (
              <span data-testid="discover-result-count">
                {t("resultCount", { count: items.length })}
              </span>
            ) : undefined
          }
          search={{
            value: query,
            onChange: setQuery,
            placeholder: t("search"),
            ariaLabel: t("searchAria"),
            // "/" anywhere on the page focuses it (`useSearchHotkey`).
            inputRef: searchRef,
            testId: "discover-search-input",
          }}
          // The landing aggregates every category, so it has nothing to
          // filter, sort or re-lay out.
          controls={
            isHome ? undefined : (
              <div
                className="flex min-w-max items-center gap-2"
                data-testid="discover-desktop-toolbar"
              >
                <ActiveFilterChips
                  sort={sort}
                  filter={filter}
                  onSortChange={setSort}
                  onFilterChange={setFilter}
                />
                <DiscoverViewToggle category={category} />
                <SortFilterSheet
                  sort={sort}
                  filter={filter}
                  onSortChange={setSort}
                  onFilterChange={setFilter}
                />
              </div>
            )
          }
        />
      }
      leftPane={{
        content: (
          <DiscoverCategorySidebar activeCategory={category} onSelect={(id) => setCategory(id)} />
        ),
        label: t("groups.aria"),
      }}
      rightPane={{
        // Overview only: the selected item opens in `DiscoverItemSheet` below.
        content: (
          <DiscoverInspector
            category={category}
            itemId={null}
            items={inspectorItems}
            count={isHome ? home.search?.total : undefined}
            installedPluginIds={installedPluginIds}
            onClose={clearItem}
          />
        ),
        label: t("inspector.aria"),
      }}
    >
      <DiscoverItemSheet
        itemId={item}
        itemKind={itemKind}
        items={inspectorItems}
        loading={inspectorLoading}
        installedPlugins={isHome ? home.installedPlugins : installedPlugins}
        category={category}
        onClose={clearItem}
      />
      {isHome ? (
        <DiscoverHome
          home={home}
          query={query}
          selectedItemId={item}
          selectedItemKind={itemKind}
          onSelectItem={(id, kind) => setItem(id, kind)}
          onSelectCategory={(id) => setCategory(id)}
        />
      ) : (
        <DiscoverGrid
          category={category}
          items={items}
          loading={loading}
          query={query}
          view={view(category)}
          selectedItemId={item}
          selectedItemKind={itemKind}
          onSelectItem={(id, kind) => setItem(id, kind)}
        />
      )}
    </FeaturePageShell>
  )
}
