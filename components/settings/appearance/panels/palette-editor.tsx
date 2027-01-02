"use client"

/**
 * Make a palette, or change one.
 *
 * A new one starts from two colours and how strongly each is used; the recipe
 * (`lib/themes/palette-recipe`) works out the rest for both modes, readable
 * contrast included. Every single colour can still be set by hand, and stays
 * set while the sliders move underneath it.
 *
 * The two pictures show light and dark together, so a change that only works in
 * one of them is seen at once, and real controls below show whether their labels
 * read. Nothing touches the app until it is saved.
 */
import { useId, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { CheckIcon, SearchIcon, TriangleAlertIcon } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Slider } from "@/components/ui/slider"
import { SegmentedControl } from "@/components/settings/common/segmented-control"
import { normalizeThemeColors } from "@/lib/appearance"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { auditTokens, autoFixViolations } from "@/lib/appearance/contrast-audit"
import { sameThemeChoice, type ThemeSlot } from "@/lib/appearance/theme-pointers"
import { RECIPE_LIMITS, oklchHex } from "@/lib/themes/palette-recipe"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_A11Y } from "@cognia/plugin-contract/types/appearance/index"
import type {
  CustomThemeRecipe,
  ThemeChoice,
  ThemeColors,
} from "@cognia/plugin-contract/types/plugin/plugin"
import { PaletteControls } from "../components/palette-controls"
import { PanelFrame } from "../components/panel-frame"
import { ThemeScene } from "../components/theme-scene"
import { DEFAULT_GROUP_OPEN, TOKEN_GROUPS, TokenGroup } from "../components/token-group"
import {
  paletteDraftColors,
  paletteDraftToTheme,
  regenerateFromColors,
  samePaletteDraft,
  type PaletteDraft,
} from "../palette-draft"
import { useLeavePanel, useUnsavedEdits } from "../unsaved-edits"

const MODES: readonly ThemeMode[] = ["light", "dark"]

export interface PaletteEditorProps {
  initial: PaletteDraft
  /** The mode on screen, which the per-colour list opens in. */
  mode: ThemeMode
  /** Where saving puts a palette that is not in use yet. */
  target: ThemeSlot
  choices: Record<ThemeMode, ThemeChoice>
  onClose: () => void
}

export function PaletteEditor({ initial, mode, target, choices, onClose }: PaletteEditorProps) {
  const t = useTranslations("settings.appearance.palettes.editor")
  const nameId = useId()
  const leave = useLeavePanel()
  const chooseTheme = useSettingsStore((s) => s.chooseTheme)
  const createCustomTheme = useSettingsStore((s) => s.createCustomTheme)
  const updateCustomTheme = useSettingsStore((s) => s.updateCustomTheme)
  const { wcagTarget, enforcement } = useSettingsStore((s) => s.settings?.a11y) ?? DEFAULT_A11Y

  const [baseline] = useState(initial)
  const [draft, setDraft] = useState(initial)
  const [warning, setWarning] = useState(false)
  useUnsavedEdits("palette", !samePaletteDraft(draft, baseline))

  const colors = useMemo(
    () => ({
      light: normalizeThemeColors(paletteDraftColors(draft, "light"), "light"),
      dark: normalizeThemeColors(paletteDraftColors(draft, "dark"), "dark"),
    }),
    [draft]
  )
  const audits = useMemo(
    () => ({
      light: auditTokens(colors.light, wcagTarget),
      dark: auditTokens(colors.dark, wcagTarget),
    }),
    [colors, wcagTarget]
  )
  const failures = audits.light.failureCount + audits.dark.failureCount

  const inUse = MODES.some((each) =>
    sameThemeChoice(choices[each], { kind: "custom", id: draft.id ?? "" })
  )
  const named = draft.name.trim().length > 0

  const save = (from: PaletteDraft) => {
    const theme = paletteDraftToTheme(from)
    if (from.id) updateCustomTheme(from.id, theme)
    const id = from.id ?? createCustomTheme(theme)
    if (!inUse) chooseTheme({ kind: "custom", id }, target)
    onClose()
  }

  /** The draft with every unreadable text colour moved to where it reads. */
  const withReadableText = (): PaletteDraft => {
    const changes = { light: { ...draft.changes.light }, dark: { ...draft.changes.dark } }
    let moved = 0
    for (const each of MODES) {
      const fix = autoFixViolations(colors[each], wcagTarget)
      for (const key of fix.movedKeys) changes[each][key] = fix.tokens[key]
      moved += fix.movedKeys.length
    }
    if (moved > 0) toast.success(t("contrast.fixed", { count: moved }))
    return { ...draft, changes }
  }
  const canFix = enforcement === "warn+fix"

  return (
    <PanelFrame
      title={t(initial.id ? "editTitle" : "newTitle")}
      back={{ label: t("back"), onSelect: () => leave(onClose) }}
      actions={
        <>
          <Button size="sm" variant="secondary" onClick={() => leave(onClose)}>
            {t("cancel")}
          </Button>
          <Button
            size="sm"
            disabled={!named}
            onClick={() => (failures > 0 ? setWarning(true) : save(draft))}
            data-testid="palette-save"
          >
            {t(inUse ? "save" : "saveAndUse")}
          </Button>
        </>
      }
    >
      <div className="grid items-start gap-x-8 gap-y-6 @3xl/appearance-pane:grid-cols-[minmax(220px,300px)_minmax(0,1fr)] @6xl/appearance-pane:grid-cols-[minmax(280px,380px)_minmax(300px,400px)_minmax(0,1fr)]">
        <div className="grid grid-cols-2 gap-3 @3xl/appearance-pane:sticky @3xl/appearance-pane:top-0 @3xl/appearance-pane:row-span-2 @3xl/appearance-pane:grid-cols-1 @6xl/appearance-pane:row-span-1">
          {MODES.map((each) => (
            <figure key={each}>
              <ThemeScene colors={colors[each]} className="rounded-lg ring-1 ring-border" />
              <figcaption className="mt-1.5 text-xs text-muted-foreground">
                {t(`modes.${each}`)}
              </figcaption>
            </figure>
          ))}
          <p
            className="col-span-full flex items-start gap-1.5 text-xs text-muted-foreground"
            data-testid="palette-contrast"
          >
            {wcagTarget === "off" ? (
              t("contrast.off")
            ) : failures === 0 ? (
              <>
                <CheckIcon className="mt-px size-3.5 shrink-0 text-success" aria-hidden />
                {t("contrast.pass", { count: audits.light.totalPairs })}
              </>
            ) : (
              <>
                <TriangleAlertIcon className="mt-px size-3.5 shrink-0 text-warning" aria-hidden />
                <span className="text-foreground">{t("contrast.fail", { count: failures })}</span>
                {canFix ? (
                  <Button
                    variant="link"
                    className="h-auto p-0 text-xs font-normal text-(--link)"
                    onClick={() => setDraft(withReadableText())}
                  >
                    {t("contrast.fix")}
                  </Button>
                ) : null}
              </>
            )}
          </p>
        </div>

        <div className="min-w-0 space-y-4 @6xl/appearance-pane:sticky @6xl/appearance-pane:top-0">
          <div className={ROW}>
            <Label htmlFor={nameId} className="text-[13px] font-normal">
              {t("name")}
            </Label>
            <Input
              id={nameId}
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              aria-invalid={!named}
              className="col-span-2 h-8"
            />
          </div>

          {draft.recipe ? (
            <RecipeSliders
              recipe={draft.recipe}
              primary={colors[mode].primary}
              surface={colors[mode].sidebarAccent}
              onChange={(recipe) => setDraft({ ...draft, recipe })}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <p className="text-xs text-muted-foreground">{t("copied")}</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setDraft(regenerateFromColors(draft))}
              >
                {t("regenerate")}
              </Button>
            </div>
          )}

          <section className="space-y-2.5 pt-2">
            <h3 className="text-sm font-semibold">{t("controls.title")}</h3>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(230px,1fr))] gap-3">
              {MODES.map((each) => (
                <PaletteControls key={each} colors={colors[each]} mode={each} />
              ))}
            </div>
          </section>
        </div>

        <TokenList draft={draft} onChange={setDraft} colors={colors} audits={audits} mode={mode} />
      </div>

      <AlertDialog open={warning} onOpenChange={setWarning}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("contrast.warnTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("contrast.warnBody", { count: failures })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="secondary" onClick={() => save(draft)}>
              {t("contrast.saveAnyway")}
            </AlertDialogAction>
            {canFix ? (
              <AlertDialogAction onClick={() => save(withReadableText())}>
                {t("contrast.fixAndSave")}
              </AlertDialogAction>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PanelFrame>
  )
}

const ROW = "grid grid-cols-[5rem_minmax(0,1fr)_2.5rem] items-center gap-3"

/** A track that shows what each position gives, in place of the filled range. */
const COLOR_TRACK =
  "[&_[data-slot=slider-range]]:bg-transparent [&_[data-slot=slider-track]]:h-3! [&_[data-slot=slider-track]]:bg-transparent [&_[data-slot=slider-track]]:bg-(image:--track) [&_[data-slot=slider-track]]:inset-ring [&_[data-slot=slider-track]]:inset-ring-black/10"

const hueTrack = (l: number, c: number) =>
  `linear-gradient(90deg, ${Array.from({ length: 13 }, (_, i) => oklchHex(l, c, i * 30)).join(", ")})`
const PRIMARY_HUES = hueTrack(0.6, 0.15)
const SURFACE_HUES = hueTrack(0.9, 0.05)

/** Which word describes a strength, from the slider's own range. */
function strengthOf(value: number, steps: readonly [number, number, number]) {
  const names = ["none", "soft", "medium", "strong"] as const
  return names[steps.filter((step) => value >= step).length]
}

function RecipeSliders({
  recipe,
  primary,
  surface,
  onChange,
}: {
  recipe: CustomThemeRecipe
  primary: string
  surface: string
  onChange: (recipe: CustomThemeRecipe) => void
}) {
  const t = useTranslations("settings.appearance.palettes.editor")
  const { primaryHue, primaryChroma, surfaceHue, tint } = recipe
  const swatch = (color: string) => (
    <span
      className="block h-5 w-full rounded-sm inset-ring inset-ring-black/10"
      style={{ background: color }}
    />
  )
  const rows = [
    { key: "primaryHue", step: 1, track: PRIMARY_HUES, readout: swatch(primary) },
    {
      key: "primaryChroma",
      step: 0.005,
      track: `linear-gradient(90deg, ${oklchHex(0.6, 0)}, ${oklchHex(0.58, 0.2, primaryHue)})`,
      readout: t(`primaryStrength.${strengthOf(primaryChroma, [0.03, 0.09, 0.15])}`),
    },
    { key: "surfaceHue", step: 1, track: SURFACE_HUES, readout: swatch(surface) },
    {
      key: "tint",
      step: 0.05,
      track: `linear-gradient(90deg, ${oklchHex(0.94, 0)}, ${oklchHex(0.9, 0.05, surfaceHue)})`,
      readout: t(`tintStrength.${strengthOf(tint, [0.15, 0.8, 1.6])}`),
    },
  ] as const
  return (
    <div className="space-y-3.5">
      {rows.map(({ key, step, track, readout }) => (
        <div key={key} className={ROW} data-testid={`palette-slider-${key}`}>
          <span className="text-[13px]">{t(`sliders.${key}`)}</span>
          <Slider
            aria-label={t(`sliders.${key}`)}
            min={0}
            max={RECIPE_LIMITS[key]}
            step={step}
            value={[recipe[key]]}
            onValueChange={([next]) => onChange({ ...recipe, [key]: next })}
            className={COLOR_TRACK}
            style={{ "--track": track } as React.CSSProperties}
          />
          <span className="text-xs text-muted-foreground">{readout}</span>
        </div>
      ))}
      <p className="text-xs text-muted-foreground">{t("slidersHint")}</p>
    </div>
  )
}

/** Every colour by hand, one mode at a time. */
function TokenList({
  draft,
  onChange,
  colors,
  audits,
  mode,
}: {
  draft: PaletteDraft
  onChange: (draft: PaletteDraft) => void
  colors: Record<ThemeMode, ReturnType<typeof normalizeThemeColors>>
  audits: Record<ThemeMode, ReturnType<typeof auditTokens>>
  mode: ThemeMode
}) {
  const t = useTranslations("settings.appearance.palettes.editor")
  const tGroup = useTranslations("settings.appearance.palettes.tokenGroups")
  const tToken = useTranslations("settings.appearance.palettes.tokens")
  const [side, setSide] = useState(mode)
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState(DEFAULT_GROUP_OPEN)

  const needle = query.trim().toLowerCase()
  const groups = TOKEN_GROUPS.map((group) => ({
    ...group,
    tokens: needle
      ? group.tokens.filter((key) => `${key} ${tToken(key)}`.toLowerCase().includes(needle))
      : group.tokens,
  })).filter((group) => group.tokens.length > 0)

  const setColor = (key: keyof ThemeColors, value: string | undefined) => {
    const changed = { ...draft.changes[side] }
    if (value === undefined) delete changed[key]
    else changed[key] = value
    onChange({ ...draft, changes: { ...draft.changes, [side]: changed } })
  }

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2 pb-2.5">
        <h3 className="mr-auto text-sm font-semibold">{t("tokensTitle")}</h3>
        <SegmentedControl<ThemeMode>
          variant="track"
          aria-label={t("tokensMode")}
          value={side}
          onValueChange={setSide}
          options={MODES.map((value) => ({ value, label: t(`modes.${value}`) }))}
        />
        <div className="relative w-full @sm/appearance-pane:w-36">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("tokensSearch")}
            aria-label={t("tokensSearch")}
            className="h-8 pl-8"
          />
        </div>
      </div>
      {groups.map((group) => (
        <TokenGroup
          key={group.key}
          groupKey={group.key}
          label={tGroup(group.key)}
          tokens={group.tokens}
          open={needle ? true : open[group.key]}
          onOpenChange={(next) => setOpen((current) => ({ ...current, [group.key]: next }))}
          changed={draft.changes[side]}
          colors={colors[side]}
          audit={audits[side]}
          tokenLabel={tToken}
          onChange={setColor}
        />
      ))}
      {groups.length === 0 ? (
        <p className="py-4 text-xs text-muted-foreground">
          {t("tokensNoMatch", { query: query.trim() })}
        </p>
      ) : null}
    </div>
  )
}
