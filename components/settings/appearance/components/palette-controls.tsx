/**
 * A palette on real controls, in a mode of its own whatever the app is in.
 *
 * `ThemeScene` shows how a palette feels; this shows whether a label reads on
 * its button and a link stands out in a sentence. Nothing here can be used.
 */
import type { CSSProperties } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { THEME_TOKEN_CATALOG } from "@/lib/appearance"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { cn } from "@/lib/utils"
import type { ResolvedThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"

const ROW = "flex flex-wrap items-center gap-2"

export function PaletteControls({
  colors,
  mode,
}: {
  colors: ResolvedThemeColors
  mode: ThemeMode
}) {
  const t = useTranslations("settings.appearance.palettes.editor")
  const style = {
    ...Object.fromEntries(THEME_TOKEN_CATALOG.map(({ key, cssVar }) => [cssVar, colors[key]])),
    background: colors.background,
    // A wallpaper sets this on the app, over the app's own palette.
    "--control-bg": "initial",
  } as CSSProperties
  return (
    <div
      inert
      role="img"
      aria-label={t("controls.label", { mode: t(`modes.${mode}`) })}
      data-testid={`palette-controls-${mode}`}
      // The class is what the rest of a mode hangs on: control fills, `dark:`.
      className={cn(
        mode,
        "min-w-0 space-y-3 rounded-lg p-4 text-[13px] text-foreground ring-1 ring-border"
      )}
      style={style}
    >
      <div className={ROW}>
        <Button size="sm">{t("controls.primary")}</Button>
        <Button size="sm" variant="secondary">
          {t("controls.secondary")}
        </Button>
        <Checkbox checked className="ml-1" />
        <Switch checked />
      </div>
      <Input readOnly value="" placeholder={t("controls.field")} className="h-8" />
      <p className="leading-relaxed">
        {t.rich("controls.sentence", {
          link: (chunks) => (
            <span className="text-(--link) underline decoration-current/40 underline-offset-3">
              {chunks}
            </span>
          ),
        })}{" "}
        <span className="text-muted-foreground">{t("controls.note")}</span>
      </p>
      <p className={cn(ROW, "gap-x-4 text-xs")}>
        {(["success", "warning", "destructive"] as const).map((tone) => (
          <span key={tone} className="inline-flex items-center gap-1.5">
            <i
              aria-hidden
              className="size-2 rounded-full"
              style={{ background: `var(--${tone})` }}
            />
            {t(`controls.${tone}`)}
          </span>
        ))}
      </p>
    </div>
  )
}
