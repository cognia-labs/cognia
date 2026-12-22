"use client"

// Favorite toggle for a Discover card or detail. One name in both states; the
// pressed state says whether the plugin is a favorite.

import { StarIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { useIsPluginFavorite } from "@/hooks/plugins/use-plugin-favorites"
import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import { cn } from "@/lib/utils"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"

export function PluginFavoriteButton({
  entry,
  className,
}: {
  entry: PluginMarketplaceEntry
  className?: string
}) {
  const t = useTranslations("plugins.marketplace.favorites")
  const favorite = useIsPluginFavorite(entry)
  const toggleFavorite = usePluginMarketplaceStore((state) => state.toggleFavorite)
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className={cn(
        "size-7 text-muted-foreground pointer-coarse:size-10",
        favorite && "text-primary",
        className
      )}
      aria-label={t("toggle", { name: entry.name })}
      aria-pressed={favorite}
      onClick={() => toggleFavorite(entry)}
    >
      <StarIcon className={cn("size-3.5", favorite && "fill-current")} aria-hidden="true" />
    </Button>
  )
}
