"use client"

/**
 * One colour over whichever palette is on: the main button, links, focus and
 * the first chart series. Each swatch is painted the way the accent would come
 * out on this palette and mode, not as the raw hex.
 */
import { useEffect, useId, useRef } from "react"
import { useTranslations } from "next-intl"
import { PipetteIcon } from "lucide-react"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { useSettingDraft } from "@/hooks/settings/use-setting-draft"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { withAccentColor } from "@/lib/themes/palette-recipe"
import { cn } from "@/lib/utils"
import { useSettingsStore } from "@/stores/settings"
import type { ResolvedThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"

const ACCENT_HUES = {
  blue: "#2563eb",
  indigo: "#4f46e5",
  violet: "#8b3fe8",
  magenta: "#c0268a",
  red: "#dc2f4f",
  orange: "#dd5a14",
  yellow: "#dca017",
  green: "#2f9e44",
  teal: "#0f8f8a",
} as const
type AccentHue = keyof typeof ACCENT_HUES
const ACCENT_NAMES = Object.keys(ACCENT_HUES) as AccentHue[]

/** Radio values for the two choices that are not one of the hues. */
const FROM_PALETTE = "palette"
const CUSTOM = "custom"

const SWATCH = "grid size-5 place-items-center rounded-full inset-ring inset-ring-black/10"
const OPTION =
  "grid aspect-auto size-7.5 place-items-center rounded-full border-0 bg-transparent p-0 hover:bg-accent pointer-coarse:size-10"
const SELECTED_RING =
  "group-data-[state=checked]/hue:ring-2 group-data-[state=checked]/hue:ring-foreground group-data-[state=checked]/hue:ring-offset-2 group-data-[state=checked]/hue:ring-offset-background"

export interface AccentRowProps {
  /** The palette on screen without an accent colour on it. */
  plain: ResolvedThemeColors
  mode: ThemeMode
}

export function AccentRow({ plain, mode }: AccentRowProps) {
  const t = useTranslations("settings.appearance.accent")
  const headingId = useId()
  const accentColor = useSettingsStore((s) => s.accentColor)
  const setAccentColor = useSettingsStore((s) => s.setAccentColor)

  const named = ACCENT_NAMES.find((name) => ACCENT_HUES[name] === accentColor?.toLowerCase())
  const value = !accentColor ? FROM_PALETTE : (named ?? CUSTOM)

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2"
    >
      <div>
        <h3 id={headingId} className="text-sm font-semibold">
          {t("title")}
        </h3>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>
      <RadioGroup
        aria-labelledby={headingId}
        value={value}
        onValueChange={(next) => {
          if (next === FROM_PALETTE) void setAccentColor(null)
          else if (next in ACCENT_HUES) void setAccentColor(ACCENT_HUES[next as AccentHue])
        }}
        className="-mx-1.5 flex flex-wrap items-center gap-1"
      >
        <RadioGroupItem
          value={FROM_PALETTE}
          className={cn(
            OPTION,
            "mr-1 flex w-auto items-center gap-2 pr-3 pl-1.5 text-[13px] whitespace-nowrap text-foreground pointer-coarse:w-auto",
            "data-[state=checked]:bg-accent data-[state=checked]:font-medium"
          )}
        >
          <span className={SWATCH} style={{ background: plain.primary }} />
          {t("fromPalette")}
        </RadioGroupItem>
        {ACCENT_NAMES.map((name) => (
          <RadioGroupItem
            key={name}
            value={name}
            aria-label={t(`hues.${name}`)}
            title={t(`hues.${name}`)}
            className={cn("group/hue", OPTION)}
          >
            <span
              className={cn(SWATCH, SELECTED_RING)}
              style={{ background: withAccentColor(plain, ACCENT_HUES[name], mode).primary }}
            />
          </RadioGroupItem>
        ))}
        <CustomAccent
          color={value === CUSTOM ? accentColor : null}
          fallback={plain.primary}
          onChange={setAccentColor}
        />
      </RadioGroup>
    </section>
  )
}

/**
 * The pick-your-own swatch. A native colour picker fires `input` for every
 * colour the pointer crosses, so the pick is held here and saved once: on the
 * element's native `change`, which fires when the picker closes, or on blur.
 * `accentColor` is host-writable, and a save per `input` would queue a desktop
 * update for each. React's `onChange` cannot tell the two events apart, hence
 * the native listener.
 */
function CustomAccent({
  color,
  fallback,
  onChange,
}: {
  color: string | null
  fallback: string
  onChange: (color: string) => Promise<void>
}) {
  const t = useTranslations("settings.appearance.accent")
  const draft = useSettingDraft(color ?? "", onChange)
  const shown = draft.value || null
  const inputRef = useRef<HTMLInputElement>(null)
  const commitRef = useRef(draft.commit)
  useEffect(() => {
    commitRef.current = draft.commit
  })
  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    const commit = () => commitRef.current()
    input.addEventListener("change", commit)
    return () => input.removeEventListener("change", commit)
  }, [])

  return (
    <label
      className={cn(
        OPTION,
        "relative shrink-0 cursor-pointer has-[:focus-visible]:ring-2 ring-ring"
      )}
      title={shown ? t("customIs", { color: shown }) : t("custom")}
    >
      <span
        className={cn(
          SWATCH,
          shown
            ? "ring-2 ring-foreground ring-offset-2 ring-offset-background"
            : "bg-muted text-muted-foreground"
        )}
        style={shown ? { background: shown } : undefined}
      >
        {shown ? null : <PipetteIcon className="size-3" aria-hidden />}
      </span>
      <Input
        ref={inputRef}
        type="color"
        value={shown ?? (/^#[0-9a-f]{6}$/i.test(fallback) ? fallback : "#3b82f6")}
        onChange={(e) => draft.set(e.target.value)}
        onBlur={draft.commit}
        aria-label={shown ? t("customIs", { color: shown }) : t("custom")}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
      />
    </label>
  )
}
