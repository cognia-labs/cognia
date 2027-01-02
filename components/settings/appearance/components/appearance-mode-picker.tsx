"use client"

/**
 * Light, dark, with the system, or switching by itself: four pictures of the
 * app in the palettes that are on, so what each one leads to is visible before
 * picking it.
 *
 * Picking one of the first three turns automatic switching off. Changing the
 * mode anywhere else while it is on only pauses it (`lib/appearance/auto-mode`).
 *
 * The time and coordinate fields save once, on blur or Enter. `autoMode` is
 * host-writable and `/me/appearance` embeds this page on a paired phone, so a
 * save per change would queue a host update for every half-typed time.
 */
import { useId } from "react"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import { MapPinIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { SegmentedControl } from "@/components/settings/common/segmented-control"
import { useWallpaperThemeFit } from "@/hooks/appearance/use-wallpaper-theme-fit"
import { useSettingDraft } from "@/hooks/settings/use-setting-draft"
import { parseHmToMinutes } from "@/lib/appearance/auto-mode"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { findActiveWallpaper } from "@/lib/appearance/presets"
import { cn } from "@/lib/utils"
import { useSettingsStore } from "@/stores/settings"
import type { AppTheme } from "@cognia/agent-config-types"
import type {
  AutoModeSettings,
  AutoModeTrigger,
} from "@cognia/plugin-contract/types/appearance/index"
import type { ResolvedThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import { ThemeScene } from "./theme-scene"

type ModeChoice = AppTheme | "auto"
const MODE_CHOICES: readonly ModeChoice[] = ["light", "dark", "system", "auto"]

/** The triggers that are a choice here; the fourth, `system`, is its own picture. */
const AUTO_TRIGGERS = ["schedule", "sunset", "wallpaper"] as const satisfies AutoModeTrigger[]
type AutoTrigger = (typeof AUTO_TRIGGERS)[number]

const isAutoTrigger = (trigger: AutoModeTrigger): trigger is AutoTrigger => trigger !== "system"

export interface AppearanceModePickerProps {
  /** What light and dark mode look like with the palettes that are on. */
  painted: Record<ThemeMode, ResolvedThemeColors>
}

export function AppearanceModePicker({ painted }: AppearanceModePickerProps) {
  const t = useTranslations("settings.appearance.mode")
  const headingId = useId()
  const { setTheme } = useTheme()
  const theme = useSettingsStore((s) => s.settings?.theme ?? "system")
  const autoMode = useSettingsStore((s) => s.autoMode)
  const save = useSettingsStore((s) => s.save)

  const choice: ModeChoice = !autoMode.enabled
    ? theme
    : isAutoTrigger(autoMode.trigger)
      ? "auto"
      : "system"

  const choose = (next: ModeChoice) => {
    if (next === "auto") {
      const trigger = isAutoTrigger(autoMode.trigger) ? autoMode.trigger : "schedule"
      void save({ autoMode: { ...autoMode, enabled: true, trigger } })
      return
    }
    setTheme(next)
    void save({
      theme: next,
      ...(autoMode.enabled ? { autoMode: { ...autoMode, enabled: false } } : {}),
    })
  }

  return (
    <section aria-labelledby={headingId} className="space-y-2.5">
      <h3 id={headingId} className="text-sm font-semibold">
        {t("title")}
      </h3>
      <RadioGroup
        aria-labelledby={headingId}
        value={choice}
        onValueChange={(next) => choose(next as ModeChoice)}
        // A phone gets the four as one segmented bar; the pictures need a pane
        // wide enough to tell them apart.
        className={cn(
          "grid max-w-[840px] grid-cols-4 gap-0.5 rounded-lg bg-muted p-0.5",
          "@md/appearance-pane:gap-3.5 @md/appearance-pane:rounded-none @md/appearance-pane:bg-transparent @md/appearance-pane:p-0"
        )}
      >
        {MODE_CHOICES.map((mode) => (
          <label
            key={mode}
            data-testid={`appearance-mode-${mode}`}
            className={cn(
              "group/mode block cursor-pointer rounded-md text-center",
              "has-[[data-state=checked]]:bg-card has-[[data-state=checked]]:shadow-xs has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
              "@md/appearance-pane:bg-transparent! @md/appearance-pane:text-left @md/appearance-pane:shadow-none! @md/appearance-pane:ring-0!"
            )}
          >
            <span
              className={cn(
                "relative hidden overflow-hidden rounded-lg ring-1 ring-border transition-shadow @md/appearance-pane:block",
                "group-hover/mode:ring-ring group-has-[[data-state=checked]]/mode:ring-2 group-has-[[data-state=checked]]/mode:ring-primary",
                "ring-offset-background group-has-[[data-state=checked]]/mode:ring-offset-2"
              )}
            >
              <ThemeScene colors={painted[mode === "dark" ? "dark" : "light"]} />
              {mode === "system" || mode === "auto" ? (
                <ThemeScene
                  colors={painted.dark}
                  className={cn(
                    "absolute inset-0",
                    mode === "system"
                      ? "[clip-path:inset(0_0_0_50%)]"
                      : "[clip-path:polygon(64%_0,100%_0,100%_100%,36%_100%)]"
                  )}
                />
              ) : null}
            </span>
            <span className="flex h-8 items-center justify-center gap-2 text-[13px] pointer-coarse:h-10 @md/appearance-pane:mt-1.5 @md/appearance-pane:h-6! @md/appearance-pane:justify-start">
              <RadioGroupItem
                value={mode}
                className="sr-only @md/appearance-pane:not-sr-only @md/appearance-pane:size-3.5"
              />
              <span className="truncate text-muted-foreground group-has-[[data-state=checked]]/mode:font-medium group-has-[[data-state=checked]]/mode:text-foreground @md/appearance-pane:text-foreground">
                {t(`choices.${mode}`)}
              </span>
            </span>
          </label>
        ))}
      </RadioGroup>
      {choice === "auto" ? <AutoModeControls autoMode={autoMode} /> : null}
    </section>
  )
}

/** A complete "HH:MM", else `null`: a cleared or half-entered time field. */
const validTimeOfDay = (value: string): string | null =>
  parseHmToMinutes(value) === null ? null : value

/** A finite coordinate within ±`limit` degrees, canonicalised; else `null`. */
const validCoordinate = (limit: number) => (raw: string) => {
  const trimmed = raw.trim()
  if (trimmed === "") return null
  const n = Number(trimmed)
  return Number.isFinite(n) && Math.abs(n) <= limit ? String(n) : null
}

function AutoModeControls({ autoMode }: { autoMode: AutoModeSettings }) {
  const t = useTranslations("settings.appearance.mode")
  const save = useSettingsStore((s) => s.save)
  const write = (patch: Partial<AutoModeSettings>) => save({ autoMode: { ...autoMode, ...patch } })
  const trigger = isAutoTrigger(autoMode.trigger) ? autoMode.trigger : "schedule"

  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-2.5 text-[13px]"
      data-testid="auto-mode-controls"
    >
      <SegmentedControl<AutoTrigger>
        variant="track"
        aria-label={t("triggerLabel")}
        value={trigger}
        onValueChange={(next) => void write({ trigger: next })}
        options={AUTO_TRIGGERS.map((value) => ({ value, label: t(`triggers.${value}`) }))}
      />
      {trigger === "schedule" ? <ScheduleFields autoMode={autoMode} write={write} /> : null}
      {trigger === "sunset" ? <LocationFields autoMode={autoMode} write={write} /> : null}
      {trigger === "wallpaper" ? <WallpaperStatus /> : null}
      <p className="text-xs text-muted-foreground @4xl/appearance-pane:ml-auto">{t("paused")}</p>
    </div>
  )
}

interface AutoModeFieldProps {
  autoMode: AutoModeSettings
  write: (patch: Partial<AutoModeSettings>) => Promise<void>
}

function ScheduleFields({ autoMode, write }: AutoModeFieldProps) {
  const t = useTranslations("settings.appearance.mode")
  const id = useId()
  const schedule = autoMode.schedule ?? { lightAt: "07:00", darkAt: "19:00" }
  const lightAt = useSettingDraft(
    schedule.lightAt,
    (next) => write({ schedule: { ...schedule, lightAt: next } }),
    { normalize: validTimeOfDay }
  )
  const darkAt = useSettingDraft(
    schedule.darkAt,
    (next) => write({ schedule: { ...schedule, darkAt: next } }),
    { normalize: validTimeOfDay }
  )
  return (
    <>
      {(
        [
          ["light", lightAt],
          ["dark", darkAt],
        ] as const
      ).map(([mode, field]) => (
        <div key={mode} className="flex items-center gap-2">
          <Label htmlFor={`${id}-${mode}`} className="text-[13px] font-normal">
            {t(`from.${mode}`)}
          </Label>
          <Input
            id={`${id}-${mode}`}
            type="time"
            value={field.value}
            onChange={(e) => field.set(e.target.value)}
            onBlur={field.commit}
            onKeyDown={field.commitOnEnter}
            className="h-8 w-auto tabular-nums"
          />
        </div>
      ))}
    </>
  )
}

function LocationFields({ autoMode, write }: AutoModeFieldProps) {
  const t = useTranslations("settings.appearance.mode")
  const id = useId()
  const { location } = autoMode
  const at = (patch: { latitude?: number; longitude?: number }) =>
    write({
      location: {
        latitude: location?.latitude ?? 0,
        longitude: location?.longitude ?? 0,
        ...patch,
        source: "manual",
      },
    })
  const latitude = useSettingDraft(
    location ? String(location.latitude) : "",
    (next) => at({ latitude: Number(next) }),
    { normalize: validCoordinate(90) }
  )
  const longitude = useSettingDraft(
    location ? String(location.longitude) : "",
    (next) => at({ longitude: Number(next) }),
    { normalize: validCoordinate(180) }
  )
  const canLocate = typeof navigator !== "undefined" && !!navigator.geolocation

  const locate = () => {
    navigator.geolocation.getCurrentPosition(
      (position) =>
        void write({
          location: {
            latitude: Math.round(position.coords.latitude * 1e4) / 1e4,
            longitude: Math.round(position.coords.longitude * 1e4) / 1e4,
            source: "os",
          },
        }),
      () => {
        // Refused or unavailable: the coordinates on screen stay as they are.
      }
    )
  }

  return (
    <>
      {canLocate ? (
        <Button size="sm" variant="secondary" onClick={locate}>
          <MapPinIcon />
          {t("useLocation")}
        </Button>
      ) : null}
      {(
        [
          ["latitude", latitude],
          ["longitude", longitude],
        ] as const
      ).map(([axis, field]) => (
        <div key={axis} className="flex items-center gap-2">
          <Label htmlFor={`${id}-${axis}`} className="text-[13px] font-normal">
            {t(axis)}
          </Label>
          <Input
            id={`${id}-${axis}`}
            type="number"
            inputMode="decimal"
            value={field.value}
            onChange={(e) => field.set(e.target.value)}
            onBlur={field.commit}
            onKeyDown={field.commitOnEnter}
            className="h-8 w-24 tabular-nums"
          />
        </div>
      ))}
      <span className="text-xs text-muted-foreground">
        {location ? t("locationPrivate") : t("locationMissing")}
      </span>
    </>
  )
}

/** What the wallpaper asks for, or why it has no say yet. */
function WallpaperStatus() {
  const t = useTranslations("settings.appearance.mode.wallpaper")
  const background = useSettingsStore((s) => s.background)
  const wallpapers = useSettingsStore((s) => s.wallpapers)
  const wallpaper = findActiveWallpaper(background, wallpapers)
  const { fit } = useWallpaperThemeFit(wallpaper, background.blurPx)
  return (
    <span className="text-xs text-muted-foreground" data-testid="auto-wallpaper-status">
      {!wallpaper ? t("none") : !fit ? t("measuring") : t(`suits.${fit.recommended}`)}
    </span>
  )
}
