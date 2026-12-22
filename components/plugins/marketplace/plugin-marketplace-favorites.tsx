"use client"

// Discover's favorites view. Mounted only while it is open, because that is
// when the registry and Open VSX are asked about the exact plugins in it.

import type { ReactNode } from "react"
import { CircleSlashIcon, CloudOffIcon, StarIcon, UnlinkIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  usePluginFavorites,
  type FavoritePlugin,
  type FavoriteWithoutEntry,
  type UsePluginFavoritesOptions,
} from "@/hooks/plugins/use-plugin-favorites"
import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"

import { PluginEmptyState } from "../_shared/plugin-empty-state"

interface Props extends UsePluginFavoritesOptions {
  /** The same card the grid draws, so a favorite installs and opens alike. */
  renderEntry: (entry: PluginMarketplaceEntry) => ReactNode
  onClearQuery: () => void
  onClose: () => void
}

export function PluginMarketplaceFavorites({
  renderEntry,
  onClearQuery,
  onClose,
  ...options
}: Props) {
  const t = useTranslations("plugins.marketplace")
  const items = usePluginFavorites(options)
  const hasAny = usePluginMarketplaceStore((state) => Object.keys(state.favorites).length > 0)
  const query = options.query.trim()

  if (items.length === 0) {
    return !hasAny ? (
      <PluginEmptyState
        icon={<StarIcon className="size-5" />}
        title={t("favorites.emptyTitle")}
        hint={t("favorites.emptyHint")}
        action={{ label: t("favorites.showAll"), onClick: onClose }}
        dataTestId="plugin-favorites-empty"
      />
    ) : query ? (
      <PluginEmptyState
        hint={t("emptySearch", { query })}
        action={{ label: t("clearSearch"), onClick: onClearQuery }}
        dataTestId="plugin-favorites-empty-search"
      />
    ) : (
      <PluginEmptyState
        hint={t("favorites.emptySource")}
        dataTestId="plugin-favorites-empty-source"
      />
    )
  }

  return (
    <div className="@container/plugin-grid" data-testid="plugin-favorites">
      <div className="grid gap-3 @lg/plugin-grid:grid-cols-2 @4xl/plugin-grid:grid-cols-3">
        {items.map(({ key, favorite, state }) =>
          state.kind === "available" ? (
            <div key={key} className="contents">
              {renderEntry(state.entry)}
            </div>
          ) : (
            <FavoriteStandIn key={key} id={key} favorite={favorite} kind={state.kind} />
          )
        )}
      </div>
    </div>
  )
}

const REASON_ICON = {
  unavailable: UnlinkIcon,
  unreachable: CloudOffIcon,
  unsupported: CircleSlashIcon,
} as const

/** A favorite with no live entry: what it was, why it is not here, and a way out. */
function FavoriteStandIn({
  id,
  favorite,
  kind,
}: {
  id: string
  favorite: FavoritePlugin["favorite"]
  kind: FavoriteWithoutEntry
}) {
  const t = useTranslations("plugins.marketplace.favorites")
  const removeFavorite = usePluginMarketplaceStore((state) => state.removeFavorite)
  const Icon = kind === "checking" ? null : REASON_ICON[kind]
  const source = favorite.source.startsWith("github:")
    ? favorite.source.slice("github:".length)
    : t(`source.${favorite.source}` as never)

  return (
    <Card
      className="flex flex-col gap-0 border-dashed py-0 shadow-none"
      data-testid="plugin-favorite-stand-in"
      data-state={kind}
    >
      <CardHeader className="gap-0.5 px-3 pt-3">
        <CardTitle className="truncate text-sm font-medium">{favorite.name}</CardTitle>
        <div className="truncate text-xs text-muted-foreground">{favorite.id}</div>
        <CardAction>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 text-primary pointer-coarse:size-10"
            aria-label={t("toggle", { name: favorite.name })}
            aria-pressed
            onClick={() => removeFavorite(id)}
          >
            <StarIcon className="size-3.5 fill-current" aria-hidden="true" />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex-1 px-3 py-2">
        {favorite.description && (
          <p className="line-clamp-2 text-xs text-muted-foreground">{favorite.description}</p>
        )}
      </CardContent>
      <CardFooter className="mt-auto flex-wrap gap-2 px-3 pb-3 text-xs text-muted-foreground">
        {Icon === null || kind === "checking" ? (
          <span role="status">{t("checking")}</span>
        ) : (
          <>
            <Badge variant="outline" className="gap-1 text-xs">
              <Icon className="size-3" aria-hidden="true" />
              {t(kind)}
            </Badge>
            <span>{t(`${kind}Hint`)}</span>
          </>
        )}
        <span className="truncate">{source}</span>
      </CardFooter>
    </Card>
  )
}
