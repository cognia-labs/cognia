"use client"

// Plugins suggested from how the installed ones are used, each with the fact
// it rests on. With no usage to go by there is no strip: the featured one
// below it is what a new user sees.

import { ChartNoAxesColumnIcon, XIcon } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { localizePluginText } from "@/hooks/plugins/use-localized-plugin-text"
import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import { usePluginRecommendations } from "@/hooks/plugins/use-plugin-recommendations"
import type { PluginRow } from "@/lib/db/plugin-types"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"

import { capabilityLabel } from "./plugin-capabilities"
import { PluginDiscoveryCard } from "./plugin-discovery-card"

interface Props {
  /** The registry entries the panel already holds. */
  entries: readonly PluginMarketplaceEntry[]
  /** Installed plugins; `undefined` while they are being read. */
  installed: readonly PluginRow[] | undefined
  installingId: string | null
  onView: (entry: PluginMarketplaceEntry) => void
  onInstall: (entry: PluginMarketplaceEntry) => void
}

export function PluginDiscoveryRecommendations({
  entries,
  installed,
  installingId,
  onView,
  onInstall,
}: Props) {
  const t = useTranslations("plugins.discovery")
  const tCapability = useTranslations("plugins.categorySidebar")
  const locale = useLocale()
  const { recommended, hiddenKeys } = usePluginRecommendations({ entries, installed })
  const dismiss = usePluginMarketplaceStore((state) => state.dismissRecommendation)
  const restore = usePluginMarketplaceStore((state) => state.restoreRecommendations)

  if (recommended.length === 0 && hiddenKeys.length === 0) return null

  const hide = (key: string, name: string) => {
    dismiss(key)
    toast.message(t("notInterestedDone", { name }), {
      action: { label: t("undo"), onClick: () => restore([key]) },
    })
  }

  return (
    <section
      className="flex flex-col gap-3"
      aria-label={t("recommendedTitle")}
      data-testid="plugin-recommendations"
    >
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1">
        <ChartNoAxesColumnIcon className="size-4" aria-hidden="true" />
        <h3 className="text-sm font-semibold">{t("recommendedTitle")}</h3>
        <p className="text-xs text-muted-foreground">{t("recommendedPrivacy")}</p>
        {hiddenKeys.length > 0 && (
          <div className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
            <span>{t("hiddenCount", { count: hiddenKeys.length })}</span>
            <Button type="button" size="sm" variant="ghost" onClick={() => restore(hiddenKeys)}>
              {t("showHidden")}
            </Button>
          </div>
        )}
      </div>
      {recommended.length > 0 && (
        <div className="@container">
          <div className="grid gap-3 @lg:grid-cols-2 @4xl:grid-cols-3">
            {recommended.map(({ entry, recommendation, usedPlugin }) => (
              <PluginDiscoveryCard
                key={recommendation.key}
                entry={entry}
                installed={false}
                installing={installingId === entry.id}
                installLabel={t("install")}
                installingLabel={t("installing")}
                onView={() => onView(entry)}
                onInstall={() => onInstall(entry)}
                reason={t("recommendedReason", {
                  capability: capabilityLabel(tCapability, recommendation.capability).label,
                  plugin: localizePluginText(usedPlugin, locale).name,
                  count: recommendation.usedRuns,
                })}
                actions={
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-7 text-muted-foreground pointer-coarse:size-10"
                    aria-label={t("notInterested", { name: entry.name })}
                    onClick={() => hide(recommendation.key, entry.name)}
                  >
                    <XIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                }
              />
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
