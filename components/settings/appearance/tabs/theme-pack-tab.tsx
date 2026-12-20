"use client"

// Theme-pack picker. Lists `manifest.themePacks` contributions registered by
// enabled plugins (ADR-0029/0030) and applies a one-click bundle (theme +
// fonts + wallpaper + density + radius + motion) via `applyThemePack`.

import { useEffect, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { ensureBootCapability } from "@/lib/boot/capabilities"
import { useSettingsStore } from "@/stores/settings"
import {
  listThemePacks,
  subscribeThemePackRegistry,
  themePackPreviewSrc,
  type RegisteredThemePack,
} from "@/lib/theme/theme-pack-registry"
import { BUILTIN_THEME_PACKS } from "@/lib/themes"
import {
  listPluginThemes,
  subscribeThemeRegistry,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { applyThemePack } from "@/lib/theme/theme-pack-applier"
import { SeasonalEffectsCard } from "../components/seasonal-effects-card"

// Stable empty fallbacks for the SSR / pre-hydration snapshot.
const EMPTY_PACKS: RegisteredThemePack[] = []
const EMPTY_THEMES: PluginTheme[] = []

export function ThemePackTab() {
  const t = useTranslations("settings.appearance.themePack")
  const { resolvedTheme } = useTheme()
  useEffect(() => {
    void ensureBootCapability("plugin-runtime").catch(() => undefined)
  }, [])
  const packs = useSyncExternalStore(subscribeThemePackRegistry, listThemePacks, () => EMPTY_PACKS)
  const pluginThemes = useSyncExternalStore(
    subscribeThemeRegistry,
    listPluginThemes,
    () => EMPTY_THEMES
  )
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)
  const setActiveWallpaper = useSettingsStore((s) => s.setActiveWallpaper)
  const setActiveCustomTheme = useSettingsStore((s) => s.setActiveCustomTheme)
  const createCustomTheme = useSettingsStore((s) => s.createCustomTheme)
  const activeThemePackId = settings?.activeThemePackId ?? null

  const onApply = (pack: RegisteredThemePack) => {
    const result = applyThemePack(pack, {
      settings: {
        typographyExt: settings?.typographyExt,
        radius: settings?.radius,
        motion: settings?.motion,
        density: settings?.density,
        customThemes: settings?.customThemes,
        background: settings?.background,
        componentStyles: settings?.componentStyles,
        cursor: settings?.cursor,
        seasonalEffects: settings?.seasonalEffects,
        messageDisplay: settings?.messageDisplay,
      },
      pluginThemes,
      save,
      setActiveWallpaper,
      setActiveCustomTheme,
      createCustomTheme,
    })

    if (result.applied.length === 0 && result.skipped.length > 0) {
      toast.warning(
        t("applySkippedAll", {
          name: pack.name,
          skipped: result.skipped.map((s) => s.field).join(", "),
        })
      )
    } else if (result.skipped.length > 0) {
      toast.info(
        t("applyPartial", {
          name: pack.name,
          applied: result.applied.length,
          skipped: result.skipped.map((s) => s.field).join(", "),
        })
      )
    } else {
      toast.success(t("applySuccess", { name: pack.name }))
    }
  }

  const renderPackGrid = (items: readonly RegisteredThemePack[]) => (
    <div
      className="grid gap-3"
      style={{ gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" }}
    >
      {items.map((pack) => {
        // Through the same boundary every other plugin binary goes through:
        // a manifest string is not a URL this page may fetch on sight
        // (`themePackPreviewSrc`). Resolved per variant so a pack whose one
        // rejected preview has a usable twin still shows the twin.
        const light = themePackPreviewSrc(pack.pluginId, pack.preview?.light)
        const dark = themePackPreviewSrc(pack.pluginId, pack.preview?.dark)
        const preview = resolvedTheme === "light" ? (light ?? dark) : (dark ?? light)
        const canonicalPackId = `${pack.pluginId}.${pack.id}`
        const isActive = activeThemePackId === canonicalPackId || activeThemePackId === pack.id

        return (
          <Card
            key={`${pack.pluginId}.${pack.id}`}
            className="flex min-w-0 flex-col overflow-hidden"
          >
            {preview && (
              <div className="relative aspect-[16/7] overflow-hidden border-b bg-muted">
                {/* eslint-disable-next-line @next/next/no-img-element -- plugin previews can be data URLs or runtime-resolved asset URLs in a static export */}
                <img
                  src={preview}
                  alt=""
                  aria-hidden
                  loading="lazy"
                  className="size-full object-cover transition-transform duration-300 hover:scale-[1.02] motion-reduce:transition-none"
                  data-testid={`theme-pack-preview-${pack.id}`}
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/20 to-transparent" />
              </div>
            )}
            <div className="flex flex-1 flex-col gap-2 p-3">
              <div className="space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-medium">{pack.name}</p>
                  {isActive && (
                    <Badge variant="secondary" className="text-[10px]">
                      {t("active")}
                    </Badge>
                  )}
                </div>
                {pack.pluginName && (
                  <p className="text-[10px] uppercase tracking-wide text-muted-foreground">
                    {pack.pluginName}
                  </p>
                )}
                {pack.description && (
                  <p className="text-xs text-muted-foreground">{pack.description}</p>
                )}
              </div>
              <Button
                size="sm"
                className="mt-auto self-start"
                onClick={() => onApply(pack)}
                aria-label={`${t("apply")}: ${pack.name}`}
              >
                {t("apply")}
              </Button>
            </div>
          </Card>
        )
      })}
    </div>
  )

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <Label className="text-sm">{t("title")}</Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      {BUILTIN_THEME_PACKS.length > 0 ? (
        <div className="space-y-2">
          <Label className="text-xs text-muted-foreground">{t("builtinSection")}</Label>
          {renderPackGrid(BUILTIN_THEME_PACKS)}
        </div>
      ) : null}

      <div className="space-y-2">
        <Label className="text-xs text-muted-foreground">{t("pluginSection")}</Label>
        {packs.length === 0 ? (
          <p className="text-xs italic text-muted-foreground">{t("empty")}</p>
        ) : (
          renderPackGrid(packs)
        )}
      </div>

      <SeasonalEffectsCard
        value={settings?.seasonalEffects}
        onChange={(seasonalEffects) => {
          void save({ seasonalEffects })
        }}
      />
    </div>
  )
}
