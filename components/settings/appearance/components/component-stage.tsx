"use client"

/**
 * The ground the component pictures stand on: the page, or a wallpaper of the
 * preview's own, since the app may have none.
 */
import { useTranslations } from "next-intl"
import { PlayIcon } from "lucide-react"
import { SegmentedControl } from "@/components/settings/common/segmented-control"
import { Button } from "@/components/ui/button"
import { BUILTIN_GRADIENT_PRESETS } from "@/lib/appearance/presets"
import type { CSSProperties, ReactNode } from "react"

export type StageGround = "page" | "wallpaper"

const PICTURE = BUILTIN_GRADIENT_PRESETS.find(({ id }) => id.endsWith("gradient-ocean"))?.source

/** Spread on a box to make it a stage. `resolveWallpaperStageCss` styles what is in it. */
export function stageProps(ground: StageGround): {
  "data-component-stage": StageGround
  style?: CSSProperties
} {
  return {
    "data-component-stage": ground,
    style:
      ground === "wallpaper" && PICTURE?.kind === "gradient"
        ? { backgroundImage: PICTURE.css }
        : { backgroundColor: "var(--background)" },
  }
}

export function ComponentStage({
  ground,
  onGroundChange,
  onReplay,
  children,
}: {
  ground: StageGround
  onGroundChange: (ground: StageGround) => void
  /** Plays how the component opens again. Absent on what does not open. */
  onReplay?: () => void
  children: ReactNode
}) {
  const t = useTranslations("settings.appearance.componentCustomize.stage")
  return (
    <div className="overflow-hidden rounded-lg ring-1 ring-border">
      <div
        inert
        role="img"
        aria-label={t("label")}
        {...stageProps(ground)}
        className="relative h-44 @6xl/appearance-pane:h-52"
      >
        {children}
      </div>
      <div className="flex min-h-9 items-center justify-between gap-2 border-t bg-background px-1.5 py-1">
        <SegmentedControl<StageGround>
          variant="chips"
          aria-label={t("ground")}
          value={ground}
          onValueChange={onGroundChange}
          options={(["page", "wallpaper"] as const).map((value) => ({
            value,
            label: t(value),
          }))}
        />
        {onReplay ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="pointer-coarse:size-11"
            aria-label={t("replay")}
            title={t("replay")}
            onClick={onReplay}
          >
            <PlayIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
    </div>
  )
}
